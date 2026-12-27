import { parseAgency } from "@/parser.js";
import { GraphNodeDefinition } from "@/types.js";
import { getNodesOfType } from "@/utils/node.js";
import fs from "fs";
import os from "os";
import prompts from "prompts";
import {
  execFileAsync,
  executeJudgeAsync,
  executeNode,
  executeNodeAsync,
  InterruptHandler,
  jsonOrString,
  pickANode,
  promptForArgs,
  promptForTarget,
  type NodeRunError,
} from "./util.js";
import type { NodeCallReport } from "./nodeCall.js";
import { parseTarget } from "@/agentTarget.js";
import { findRecursively } from "@/utils/findRecursively.js";
import { color } from "@/utils/termcolors.js";
import { formatDiff } from "@/utils/diff.js";
import {
  findIncompatibleField,
  judgeCompileAttempt,
  type CompileAttempt,
} from "./expectedCompileError.js";
import { judgeExpectedError, reportOfExit } from "./expectedError.js";
import { safeDeleteFile } from "@/utils.js";
import { AgencyConfig } from "@/config/config.js";
import path from "path";
import { mergeFixture } from "./commands.js";
import { createBuildSession, type CompileFailures } from "@/compiler/buildSession.js";
import { precompileTestSources } from "./precompile.js";
import type { LLMMock, ScopedLLMMocks } from "../runtime/deterministicClient.js";
import type { FetchMock } from "../runtime/fetchMock.js";
import { resolveFetchMocks, writeFetchMocksTempFile } from "./fetchMockResolve.js";
import { checkCapabilityLog } from "./capabilityCheck.js";
import { CAPABILITY_LOG_SETTING, parseCapabilityLog } from "../runtime/capabilityLog.js";
import {
  caseArgs,
  caseArgsText,
  expectedResult,
  parseTestFileFull,
  resolveSourceFile,
  type ExpectedResult,
  type FullTestCase,
  type FullTestFile,
} from "../testFormat/schema.js";
import { exactVerdict } from "../testFormat/verdict.js";
import type { ResolvedRunPolicy } from "./runPolicy.js";
import { compileAgencyOnly, compileSandboxed } from "@/compiler/compileSandboxed.js";
import {
  buildTestReport,
  fileFailureReport,
  type TestCaseReport,
  type TestFileReport,
  type TestReport,
} from "./testReport.js";
import { humanOutput, type TestOutput } from "./testOutput.js";

// The schema (lib/testFormat/schema.ts) is the one owner of the .test.json
// format; these aliases only narrow the mock/handler payloads to the types
// their executors take. Mock internals are validated by their owners
// (deterministicClient, fetchMock) at use time.
type Criteria = NonNullable<FullTestCase["evaluationCriteria"]>[number];
type TestCase = Omit<FullTestCase, "llmMocks" | "fetchMocks" | "interruptHandlers"> & {
  llmMocks?: LLMMock[] | ScopedLLMMocks;
  fetchMocks?: FetchMock[];
  interruptHandlers?: InterruptHandler[];
};
type Tests = Omit<FullTestFile, "tests" | "fetchMocks"> & {
  tests?: TestCase[];
  fetchMocks?: FetchMock[];
};

/** Read + validate a .test.json through the shared parser. Throws with the
 *  filename and the offending field on a malformed file. */
export function loadTests(testFile: string): Tests {
  return parseTestFileFull(fs.readFileSync(testFile, "utf-8"), testFile) as Tests;
}

/** The declared sourceFile (resolved beside the json), else the sibling
 *  `<basename>.agency` — the same rule precompile groups by. */
export function resolveTestSourcePath(tests: Tests, testFile: string): string {
  return path.join(path.dirname(testFile), resolveSourceFile(tests.sourceFile, testFile));
}

// ── Test runner timeout limits ──
// Pattern mirrors LIMIT_CEILINGS in lib/runtime/ipc.ts: hardcoded ceilings
// clamp any user-supplied value so a stray `"timeoutMs": 9999999999` in a
// fixture cannot exceed our per-test or suite-wide caps.
const TIMEOUT_CEILINGS = {
  // A single test cannot consume more than 5 minutes — keeps a single
  // misconfigured test from monopolizing the suite budget. The default
  // (DEFAULT_PER_TEST_MS) sits well under this so most fixtures are
  // untouched.
  perTestMs: 5 * 60 * 1000, // 5 minutes
  // Suite-wide ceiling. Not currently user-configurable.
  suiteMs: 30 * 60 * 1000, // 30 minutes
} as const;

const DEFAULT_PER_TEST_MS = 2 * 60 * 1000; // 2 minutes

function resolveTimeoutMs(testCase: TestCase | undefined, fileDefaults: Tests): number {
  const requested = testCase?.timeoutMs ?? fileDefaults.defaultTimeoutMs ?? DEFAULT_PER_TEST_MS;
  // Clamp to >= 1ms: Node treats `timeout: 0` (and negative) as "no
  // timeout", which would defeat the entire defensive-timeout goal.
  // Clamp to <= ceiling so a stray huge value can't escape the cap.
  return Math.min(Math.max(1, requested), TIMEOUT_CEILINGS.perTestMs);
}

// Format a millisecond duration as the largest unit that yields an integer.
// 120000 → "2 minutes", 90000 → "90 seconds", 500 → "500 milliseconds".
function formatTimeout(ms: number): string {
  if (ms % 60000 === 0) {
    const m = ms / 60000;
    return `${m} minute${m === 1 ? "" : "s"}`;
  }
  if (ms % 1000 === 0) {
    const s = ms / 1000;
    return `${s} second${s === 1 ? "" : "s"}`;
  }
  return `${ms} millisecond${ms === 1 ? "" : "s"}`;
}

// Detect the rejection shape produced when execFile kills the child due to
// our `timeout` option. Promisified execFile attaches `killed` and `signal`
// to the error.
function isTimeoutError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const err = e as any;
  return err.killed === true && err.signal === "SIGKILL";
}

// Detect the rejection shape produced when execFile is killed via the
// AbortSignal (suite ceiling or SIGINT). Node sets `code === "ABORT_ERR"`
// or surfaces the abort via `signal`.
function isAbortError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const err = e as any;
  return err.name === "AbortError" || err.code === "ABORT_ERR";
}

// ── Suite-wide context ──
// Bundled per the RunSession pattern in lib/runtime/ipc.ts so helpers can
// be passed one object instead of N closure parameters.
type AbortReason = "sigint" | "ceiling";
export type SuiteContext = {
  aborted: boolean;
  abortReason: AbortReason | null;
  abortController: AbortController;
  // Files that started running and whose runTestFile() returned normally.
  completed: string[];
  // Files currently being processed by a worker.
  inFlight: Set<string>;
  // Files that exist in the input set but have not yet been picked up.
  // Mutated by workers as they pull items.
  pending: Set<string>;
  // Snapshot of `inFlight` taken at the moment of abort. Needed for the
  // summary because `runTestFile` removes itself from `inFlight` in its
  // `finally` — so by the time the summary prints (after the runner has
  // drained), `inFlight` is empty.
  inFlightAtAbort: string[];
};

export function createSuiteContext(allFiles: string[]): SuiteContext {
  return {
    aborted: false,
    abortReason: null,
    abortController: new AbortController(),
    completed: [],
    inFlight: new Set(),
    pending: new Set(allFiles),
    inFlightAtAbort: [],
  };
}

function triggerSuiteAbort(suite: SuiteContext, reason: AbortReason): void {
  if (suite.aborted) return;
  suite.aborted = true;
  suite.abortReason = reason;
  // Snapshot in-flight files NOW, before workers' `finally` blocks drain.
  suite.inFlightAtAbort = [...suite.inFlight];
  suite.abortController.abort();
}

function readFile(filename: string): string {
  console.log("Trying to read file", filename, "...");
  const data = fs.readFileSync(filename);
  const contents = data.toString("utf8");
  return contents;
}

function writeTestCase(
  agencyFilename: string,
  nodeName: string,
  args: Record<string, unknown>,
  expectedOutput: string,
  evaluationCriteria: Criteria[],
  interruptHandlers?: InterruptHandler[],
) {
  const testFilePath = agencyFilename.replace(".agency", ".test.json");
  let tests: Tests;
  if (fs.existsSync(testFilePath)) {
    tests = loadTests(testFilePath);
  } else {
    tests = { tests: [] };
  }
  const testCase: TestCase = {
    nodeName,
    ...(Object.keys(args).length > 0 ? { args } : {}),
    expectedOutput,
    evaluationCriteria,
  };
  if (interruptHandlers && interruptHandlers.length > 0) {
    testCase.interruptHandlers = interruptHandlers;
  }
  (tests.tests ??= []).push(testCase);
  fs.writeFileSync(testFilePath, JSON.stringify(tests, null, 2));
  return testFilePath;
}

const onCancel = () => {
  process.exit(0);
};

function exitIfSignal(e: unknown): void {
  if (
    e instanceof Error &&
    "signal" in e &&
    ((e as any).signal === "SIGINT" || (e as any).signal === "SIGTERM")
  ) {
    process.exit(1);
  }
}

// eslint-disable-next-line max-lines-per-function -- legacy CLI entrypoint slated for incremental refactor
export async function fixtures(config: AgencyConfig, target?: string) {
  const resolved = target ? parseTarget(target) : await promptForTarget();
  const { filename } = resolved;
  let { nodeName } = resolved;

  const contents = readFile(filename);
  const parsed = parseAgency(contents);
  if (!parsed.success) {
    console.error("Could not parse agency code in file", filename, "error:", parsed.message);
    return;
  }
  const agencyProgram = parsed.result;
  const body = agencyProgram.nodes;
  const nodes = getNodesOfType(body, "graphNode") as GraphNodeDefinition[];

  if (nodes.length === 0) {
    console.log(
      "No graph nodes found in the program. At least one graph node is required as an entrypoint.",
    );
    return;
  }

  if (!nodeName) {
    nodeName = await pickANode(nodes);
  }

  // Find the selected node and prompt for args
  const selectedNode = nodes.find((n) => n.nodeName === nodeName)!;
  const args = await promptForArgs(selectedNode);

  console.log("Running program from entrypoint", nodeName);
  let json = executeNode({
    config,
    agencyFile: filename,
    nodeName,
    args,
    allowTestImports: true,
  });

  // Handle interrupt discovery
  const interruptHandlers: InterruptHandler[] = [];

  while (json.data && typeof json.data === "object" && json.data.type === "interrupt") {
    console.log(`\n⚠️  Interrupt detected: "${json.data.data}"`);

    const actionResponse = await prompts(
      {
        type: "select",
        name: "action",
        message: "How should the test handle this interrupt?",
        choices: [
          { title: "Approve", value: "approve" },
          { title: "Reject", value: "reject" },
          { title: "Resolve (provide value)", value: "resolve" },
        ],
      },
      { onCancel },
    );

    if (!actionResponse.action) {
      console.log("Interrupt handling cancelled.");
      return;
    }

    const handler: InterruptHandler = {
      action: actionResponse.action,
      expectedMessage: json.data.data, // Capture the actual message
    };

    if (actionResponse.action === "resolve") {
      const resolveResponse = await prompts(
        {
          type: "text",
          name: "value",
          message: "Enter the resolved value (JSON or plain string):",
        },
        { onCancel },
      );
      if (resolveResponse.value === undefined) {
        console.log("Interrupt handling cancelled.");
        return;
      }
      handler.resolvedValue = jsonOrString(resolveResponse.value);
    }

    interruptHandlers.push(handler);

    // Continue execution with this handler to see if there are more interrupts
    json = executeNode({
      config,
      agencyFile: filename,
      nodeName,
      args,
      allowTestImports: true,
      interruptHandlers,
    });
  }

  console.log("\nFinal Output:");
  console.log(JSON.stringify(json.data, null, 2));

  const correctResponse = await prompts(
    {
      type: "confirm",
      name: "correct",
      message: "Does this output look correct?",
      initial: true,
    },
    { onCancel },
  );

  let expectedOutput: string;
  if (correctResponse.correct) {
    expectedOutput = JSON.stringify(json.data);
  } else {
    const expectedResponse = await prompts(
      {
        type: "text",
        name: "expected",
        message: "What should the correct output look like?",
      },
      { onCancel },
    );
    expectedOutput = expectedResponse.expected;
  }

  const criteriaResponse = await prompts(
    {
      type: "select",
      name: "criteria",
      message: "Select evaluation criteria:",
      choices: [
        { title: "Exact match", value: "exact" },
        { title: "LLM Judge", value: "llmJudge" },
      ],
    },
    { onCancel },
  );

  let criteria: Criteria[];
  if (criteriaResponse.criteria === "exact") {
    criteria = [{ type: "exact" }];
  } else {
    const judgeResponse = await prompts(
      [
        {
          type: "text",
          name: "judgePrompt",
          message: "Enter the judge prompt (what should the LLM evaluate?):",
        },
        {
          type: "number",
          name: "desiredAccuracy",
          message: "Desired accuracy (0-100):",
          initial: 80,
        },
      ],
      { onCancel },
    );
    criteria = [
      {
        type: "llmJudge",
        judgePrompt: judgeResponse.judgePrompt,
        desiredAccuracy: judgeResponse.desiredAccuracy,
      },
    ];
  }

  const testFilePath = writeTestCase(
    filename,
    nodeName,
    args,
    expectedOutput,
    criteria,
    interruptHandlers.length > 0 ? interruptHandlers : undefined,
  );
  console.log(`Test case saved to ${testFilePath}`);
}

/** What the `agency test` command line asked for beyond the file list. */
export type TestRunOptions = {
  policy?: ResolvedRunPolicy;
  budget?: { maxCost?: string; maxTime?: string };
  /** Compile each tested file through the closure validator. */
  agencyOnly?: boolean;
  /** The folder the command's config was loaded from. */
  configDir?: string;
  /** Fail a case that asked the host for a capability no running
   *  function's tag names. See lib/cli/capabilityCheck.ts. */
  checkCapabilities?: boolean;
  output: TestOutput;
};

type Logger = (msg: string, stream?: "stdout" | "stderr") => void;

function createBufferedLogger(output: TestOutput): { log: Logger; flush: () => void } {
  const lines: { msg: string; stream: "stdout" | "stderr" }[] = [];
  return {
    log: (msg: string, stream: "stdout" | "stderr" = "stdout") => lines.push({ msg, stream }),
    flush: () => {
      for (const line of lines) output.line(line.msg, line.stream);
    },
  };
}

function sanitizeParallel(parallel: number): number {
  return Number.isFinite(parallel) && Number.isInteger(parallel) && parallel > 0 ? parallel : 1;
}

// One slice of the test suite, as passed via `--shard i/N`. `index` is
// 1-based (shard 1 of N), matching how CI matrices number their entries.
export type Shard = { index: number; total: number };

// Parse a "2/4" shard spec. Exits on anything malformed or out of range so a
// typo in CI fails loudly instead of silently running the wrong slice.
export function parseShardSpec(spec: string): Shard {
  const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
  if (!match) {
    console.error(color.red(`Invalid --shard value "${spec}". Expected "i/N" (e.g. "2/4").`));
    process.exit(1);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    console.error(color.red(`Invalid --shard value "${spec}". Require 1 <= i <= N and N >= 1.`));
    process.exit(1);
  }
  return { index, total };
}

// Keep only this shard's items. Sorting first makes the split identical on
// every machine (directory-walk order is not guaranteed stable). The modulo
// assignment is exhaustive and disjoint — every item has exactly one residue
// mod N, so it lands in exactly one shard. No item is ever dropped or run
// twice, even when the count does not divide evenly (13 items / 4 shards
// splits 4,3,3,3). The union of all N shards equals the input set.
export function partitionByShard<T>(items: T[], shard: Shard, key: (item: T) => string): T[] {
  const sorted = [...items].sort((left, right) => {
    const leftKey = key(left);
    const rightKey = key(right);
    if (leftKey < rightKey) return -1;
    if (leftKey > rightKey) return 1;
    return 0;
  });
  return sorted.filter((_item, position) => position % shard.total === shard.index - 1);
}

// Returns `(R | undefined)[]` (not `R[]`) because workers can exit
// early when `shouldAbort()` becomes true, leaving holes in the result
// array. Callers must handle `undefined` entries (typically: skip them
// during result aggregation).
async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
  onError: (item: T, error: unknown) => R,
  shouldAbort?: () => boolean,
): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      // Safe: nextIndex++ is synchronous and JS is single-threaded,
      // so no two workers can read the same value before the increment.
      const index = nextIndex++;
      // Suite abort: stop pulling new items. Items already in flight
      // continue to settle (via their own AbortSignal-killed children),
      // but no new files start.
      if (shouldAbort && shouldAbort()) return;
      try {
        results[index] = await fn(items[index]);
      } catch (e) {
        results[index] = onError(items[index], e);
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// Outcome of a single test attempt. "aborted" means the suite-wide
// AbortSignal fired (ceiling or SIGINT) — distinct from a per-test
// timeout, because the runner shouldn't keep retrying or print a per-test
// failure message in that case.
/** One attempt's result. `feedback` is the failure text the human output
 *  prints, kept so the report can carry it. */
type CaseOutcome = {
  status: "passed" | "failed" | "aborted";
  feedback?: string;
};

async function runSingleTest(
  config: AgencyConfig,
  sourceFilePath: string,
  testCase: TestCase,
  fetchMocks: FetchMock[] | undefined,
  timeoutMs: number,
  signal: AbortSignal,
  log: Logger,
  options: TestRunOptions,
): Promise<CaseOutcome> {
  const relativeSourceFilePath = sourceFilePath;
  const capabilityLog = options.checkCapabilities ? newCapabilityLogFile() : null;
  try {
    return await runCaseOnce(capabilityLog);
  } finally {
    if (capabilityLog) {
      removeCapabilityLog(capabilityLog);
    }
  }

  async function runCaseOnce(capabilityLog: string | null): Promise<CaseOutcome> {
    const expected = expectedResult(testCase);
    let report: NodeCallReport;
    try {
      const run = await executeNodeAsync({
        ...(capabilityLog ? { env: { [CAPABILITY_LOG_SETTING]: capabilityLog } } : {}),
        config,
        agencyFile: relativeSourceFilePath,
        nodeName: testCase.nodeName,
        args: caseArgs(testCase),
        allowTestImports: true,
        sandboxAgentHome: true,
        // The precompile pass in test() already compiled this source (with
        // allowTestImports enforcement); reuse the sibling .js instead of
        // recompiling for every test case.
        preferCompiled: true,
        interruptHandlers: testCase.interruptHandlers,
        timeoutMs,
        signal,
        llmMocks: testCase.llmMocks,
        fakeClock: testCase.fakeClock,
        useTestLLMProvider: testCase.useTestLLMProvider,
        argv: testCase.argv,
        fetchMocks,
        rootCarriers: {
          agencyOnly: options.agencyOnly,
          policy: options.policy,
          budget: options.budget,
        },
      });
      logChildOutput(run, log);
      report = { ended: run.paused ? "paused" : "returned", result: { data: run.data } };
    } catch (e) {
      if (isAbortError(e)) {
        // Don't print a failure — the suite-abort summary will explain.
        return { status: "aborted" };
      }
      if (isTimeoutError(e)) {
        const feedback = `Test exceeded ${formatTimeout(timeoutMs)} timeout`;
        log(color.red(`  ✗ ${feedback}`));
        return { status: "failed", feedback };
      }
      exitIfSignal(e);
      const exited = expected.kind === "error" ? reportOfExit(e as NodeRunError) : null;
      if (exited === null) {
        const feedback = `Test execution error: ${e}`;
        log(color.red(`  ✗ ${feedback}`));
        return { status: "failed", feedback };
      }
      logChildOutput(e as NodeRunError, log);
      report = exited;
    }

    const problems = [
      ...(capabilityLog ? capabilityProblems(capabilityLog, log) : []),
      ...(expected.kind === "error"
        ? errorProblems(expected.error, report, log)
        : await outputProblems(expected, report, relativeSourceFilePath, log)),
    ];
    return problems.length === 0
      ? { status: "passed" }
      : { status: "failed", feedback: problems.join("\n") };
  }
}

function logChildOutput(child: { stdout?: string; stderr?: string }, log: Logger): void {
  if (child.stdout) log(child.stdout.trimEnd());
  if (child.stderr) log(child.stderr.trimEnd(), "stderr");
}

// Each of the next three prints what it found, and returns the failures for
// the report. No failures means that part of the case passed.

function capabilityProblems(capabilityLog: string, log: Logger): string[] {
  const { uncovered, outside } = checkCapabilityLog(
    parseCapabilityLog(readCapabilityLog(capabilityLog)),
  );
  for (const note of outside) {
    log(color.yellow(`  ⚠ ${note}`));
  }
  if (uncovered.length === 0) {
    log(color.green("  ✓ Capability tags cover every host use"));
  }
  for (const problem of uncovered) {
    log(color.red(`  ✗ ${problem}`));
  }
  return uncovered;
}

function errorProblems(expected: string, report: NodeCallReport, log: Logger): string[] {
  const verdict = judgeExpectedError(expected, report);
  if (verdict.ok) {
    log(color.green("  ✓ Failed with the expected error"));
    return [];
  }
  log(color.red(`  ✗ ${verdict.reason}`));
  return [verdict.reason];
}

async function outputProblems(
  expected: Extract<ExpectedResult, { kind: "output" }>,
  report: NodeCallReport,
  sourceFilePath: string,
  log: Logger,
): Promise<string[]> {
  const data = report.ended === "stopped" ? undefined : report.result.data;
  const problems: string[] = [];
  for (const criterion of expected.criteria) {
    const problem =
      criterion.type === "exact"
        ? exactProblem(data, expected.output, log)
        : await judgeProblem(data, expected.output, criterion, sourceFilePath, log);
    if (problem !== null) problems.push(problem);
  }
  return problems;
}

function exactProblem(data: any, expectedOutput: string, log: Logger): string | null {
  const verdict = exactVerdict(data, expectedOutput, { rawStringFallback: true, colorize: true });
  if (verdict.pass) {
    log(color.green("  ✓ Exact match passed"));
    return null;
  }
  log(color.red("  ✗ Exact match failed"));
  log(verdict.feedback);
  // The same diff without terminal colors, for the report.
  const plain = exactVerdict(data, expectedOutput, { rawStringFallback: true });
  return plain.pass ? "Exact match failed" : plain.feedback;
}

async function judgeProblem(
  data: any,
  expectedOutput: string,
  criterion: Extract<Criteria, { type: "llmJudge" }>,
  sourceFilePath: string,
  log: Logger,
): Promise<string | null> {
  const actual = JSON.stringify(data) || "undefined";
  try {
    const judgeResult = await executeJudgeAsync(sourceFilePath.replace(/\.agency$/, ""), {
      actualOutput: actual,
      expectedOutput,
      judgePrompt: criterion.judgePrompt,
    });
    logChildOutput(judgeResult, log);
    const score = `(score: ${judgeResult.score}/${criterion.desiredAccuracy})`;
    if (judgeResult.score >= criterion.desiredAccuracy) {
      log(color.green(`  ✓ LLM Judge passed ${score}`));
      log(`    Reasoning: ${judgeResult.reasoning}`);
      return null;
    }
    log(color.red(`  ✗ LLM Judge failed ${score}`));
    log(`    Reasoning: ${judgeResult.reasoning}`);
    log(`    Actual Output:\n${actual}`);
    return `LLM Judge failed ${score}: ${judgeResult.reasoning}`;
  } catch (e) {
    log(color.red(`  ✗ LLM Judge error: ${e}`));
    return `LLM Judge error: ${e}`;
  }
}

function newCapabilityLogFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-capability-log-"));
  return path.join(dir, "log.txt");
}

/** The log's text, or nothing when the subprocess never wrote one. */
function readCapabilityLog(file: string): string {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return "";
  }
}

/** Remove the log and its directory, whichever way the case ended. */
function removeCapabilityLog(file: string): void {
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}

function collectTestFiles(inputPath: string): string[] {
  const fileStats = fs.statSync(inputPath);
  if (!fileStats.isDirectory()) {
    if (inputPath.endsWith(".agency")) {
      const testFile = inputPath.replace(/\.agency$/, ".test.json");
      if (!fs.existsSync(testFile)) {
        console.error(`Error: No test file found for '${inputPath}' (expected '${testFile}')`);
        process.exit(1);
      }
      return [testFile];
    }
    return [inputPath];
  }
  const files: string[] = [];
  for (const { path: filePath } of findRecursively(inputPath, ".test.json")) {
    files.push(filePath);
  }
  return files;
}

// Run a single test through its retry loop. Returns the final outcome.
// "aborted" short-circuits the retry loop — no point retrying when the
// suite is shutting down.
async function runTestWithRetries(
  config: AgencyConfig,
  sourceFilePath: string,
  testCase: TestCase,
  fetchMocks: FetchMock[] | undefined,
  timeoutMs: number,
  signal: AbortSignal,
  log: Logger,
  options: TestRunOptions,
): Promise<CaseOutcome & { attempts: number }> {
  const maxAttempts = (testCase.retry ?? 0) + 1;
  let outcome: CaseOutcome = { status: "failed" };
  let attempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    if (attempt > 1) {
      log(color.yellow(`  Retry ${attempt - 1}/${testCase.retry}...`));
    }
    try {
      outcome = await runSingleTest(
        config,
        sourceFilePath,
        testCase,
        fetchMocks,
        timeoutMs,
        signal,
        log,
        options,
      );
      if (outcome.status === "passed" || outcome.status === "aborted") break;
    } catch (e) {
      exitIfSignal(e);
      log(color.red(`  ✗ Test error: ${e}`));
      outcome = { status: "failed", feedback: `Test error: ${e}` };
    }
  }
  return { ...outcome, attempts };
}

/**
 * Compile `sourcePath` in a child `agency compile` process and report what
 * happened. Never throws for a compile failure — a failed compile is the
 * expected outcome here, so it comes back as data.
 */
async function compileInSubprocess(
  sourcePath: string,
  timeoutMs: number,
  signal: AbortSignal,
  refuseSplices: boolean = false,
): Promise<CompileAttempt> {
  // The CLI entry this runner is itself executing, so the child is
  // guaranteed to be the same build as the parent.
  const cliEntry = process.argv[1];
  const options = {
    cwd: path.dirname(sourcePath),
    maxBuffer: 10 * 1024 * 1024,
    timeout: timeoutMs,
    // isTimeoutError only recognizes a timeout kill by SIGKILL.
    killSignal: "SIGKILL" as const,
    signal,
    env: { ...process.env, AGENCY_ALLOW_TEST_IMPORTS: "1" },
  };
  try {
    // The child is a fresh process and re-derives its own config, so a
    // refusal the user asked for has to be forwarded explicitly or the
    // generator runs over there instead.
    const compileArgs = refuseSplices
      ? [cliEntry, "compile", "--refuse-splices", sourcePath]
      : [cliEntry, "compile", sourcePath];
    const { stdout, stderr } = await execFileAsync(process.execPath, compileArgs, options);
    return { exitCode: 0, output: `${stderr}${stdout}` };
  } catch (e) {
    // Abort before timeout, mirroring the per-case path (runSingleTest):
    // both kills use SIGKILL here, and the abort shape is the more
    // specific claim.
    if (isAbortError(e)) {
      return { exitCode: null, output: "", killedBy: "abort" };
    }
    if (isTimeoutError(e)) {
      return { exitCode: null, output: "", killedBy: "timeout" };
    }
    const err = e as { code?: unknown; stdout?: string; stderr?: string };
    // An error with no captured streams never ran a compile — a missing
    // CLI entry, a bad cwd. Reporting it as a compile attempt would let a
    // broken harness masquerade as a failing fixture.
    if (err.stdout === undefined && err.stderr === undefined) {
      throw e;
    }
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      output: `${err.stderr ?? ""}${err.stdout ?? ""}`,
    };
  }
}

/** Compile a file nobody trusts, and report what happened. A plain `agency compile` would read the
 *  `agency.json` beside it, run its splice generators, and write a `.js` for
 *  each imported file that another test could load. This does none of those. */
function compileUntrusted(sourcePath: string): CompileAttempt {
  const compiled = compileSandboxed({
    entry: { file: path.basename(sourcePath) },
    dir: path.dirname(sourcePath),
    enforceJsGlobals: true,
  });
  return compiled.success
    ? { exitCode: 0, output: "" }
    : { exitCode: 1, output: compiled.errors.join("\n") };
}

/** Compile in a child process, and leave no `.js` for the file behind. */
async function compileAndDiscard(
  sourcePath: string,
  timeoutMs: number,
  signal: AbortSignal,
  refuseSplices: boolean,
): Promise<CompileAttempt> {
  const siblingJs = sourcePath.replace(/\.agency$/, ".js");
  // Any .js here is from an earlier run, and these sources exist to be
  // broken — preferCompiled (lib/cli/util.ts) would happily execute one.
  // safeDeleteFile no-ops quietly when there is nothing to delete.
  safeDeleteFile(siblingJs, false);
  const attempt = await compileInSubprocess(sourcePath, timeoutMs, signal, refuseSplices);
  safeDeleteFile(siblingJs, false);
  return attempt;
}

/**
 * Run a `.test.json` whose `expectedCompileError` is set. The file counts
 * as exactly one test so suite totals and sharding stay honest.
 */
async function runExpectedCompileError(
  tests: Tests,
  testFile: string,
  suite: SuiteContext,
  log: (msg: string) => void,
  compileMode: { agencyOnly: boolean; refuseSplices: boolean },
): Promise<TestFileReport> {
  const expected = tests.expectedCompileError;
  // Absolute, because the child runs with cwd set to the fixture's
  // directory — a runner-relative path would no longer resolve there.
  const sourcePath = path.resolve(resolveTestSourcePath(tests, testFile));

  log(color.cyan(`Expecting compile to fail with: ${expected}`));
  if (tests.description) {
    log(color.cyan("Description:", tests.description) + "\n");
  }

  // The compile is the one "case" of this file, so the report lists it as
  // one: a consumer counting cases sees one failed or one passed.
  const report = (status: "passed" | "failed", feedback?: string): TestFileReport => ({
    file: testFile,
    sourceFile: resolveTestSourcePath(tests, testFile),
    status: "ran",
    cases: [
      {
        node: "expectedCompileError",
        status,
        ...(feedback === undefined ? {} : { feedback }),
        durationMs: 0,
      },
    ],
  });
  const fail = (reason: string): TestFileReport => {
    log(color.red(`  ✗ ${reason}`));
    return report("failed", reason);
  };

  // The precompile pass excludes these files on field PRESENCE, so a
  // wrongly-typed value lands here rather than exiting the suite there —
  // this is where it gets its clear per-fixture failure.
  if (typeof expected !== "string") {
    suite.completed.push(testFile);
    return fail(`'expectedCompileError' must be a string, got: ${JSON.stringify(expected)}`);
  }

  const incompatible = findIncompatibleField(tests);
  if (incompatible) {
    // Returned normally, so the file belongs in `completed` (the
    // suite-abort summary's definition, SuiteContext) even though it
    // never compiled anything.
    suite.completed.push(testFile);
    return fail(
      `'${incompatible}' cannot be combined with 'expectedCompileError': ` +
        `nothing runs in this mode, only the compile.`,
    );
  }

  const attempt = compileMode.agencyOnly
    ? compileUntrusted(sourcePath)
    : await compileAndDiscard(
        sourcePath,
        resolveTimeoutMs(undefined, tests),
        suite.abortController.signal,
        compileMode.refuseSplices,
      );

  // Matches the per-case path: a file that ran to a verdict is completed,
  // pass or fail. Only an abort leaves it off the list.
  if (attempt.killedBy !== "abort") suite.completed.push(testFile);

  const verdict = judgeCompileAttempt(expected, attempt);
  if (!verdict.ok) return fail(verdict.reason);

  log(color.green(`  ✓ Compile failed as expected`));
  return report("passed");
}

/** True when a `skipUnlessPlatform` value is set and does not match the
 *  running OS. */
export function skippedForPlatform(wanted: string | undefined): boolean {
  return wanted !== undefined && wanted !== process.platform;
}

async function runTestFile(
  config: AgencyConfig,
  testFile: string,
  suite: SuiteContext,
  options: TestRunOptions,
  /** The sources the shared compile could not compile. */
  compileFailures: CompileFailures,
): Promise<TestFileReport> {
  const logger = createBufferedLogger(options.output);
  const log = logger.log;

  suite.inFlight.add(testFile);
  suite.pending.delete(testFile);

  try {
    log(color.yellow(`Running tests for ${testFile}...`));

    const tests: Tests = loadTests(testFile);

    const cases = Array.isArray(tests.tests) ? tests.tests : [];
    const total = cases.length;
    const sourceFile = resolveTestSourcePath(tests, testFile);

    // File-level skip: if the .test.json has `"skip": true` at the top
    // level, skip every test in the file. This makes top-level skip work
    // the way authors typically expect (skip the whole file). The same
    // `skip` field can also be set per test case for finer-grained control.
    const platformSkip = skippedForPlatform(tests.skipUnlessPlatform);
    if (tests.skip || (tests.skipOnCI && process.env.CI) || platformSkip) {
      let skipKind: string;
      if (tests.skip) {
        skipKind = "";
      } else if (platformSkip) {
        skipKind = `: needs ${tests.skipUnlessPlatform}`;
      } else {
        skipKind = " on CI";
      }
      const reasonStr = tests.skipReason ? ` (${tests.skipReason})` : "";
      log(color.yellow(`  ⊘ Skipped${skipKind} ${total} test(s) in ${testFile}${reasonStr}`));
      return {
        file: testFile,
        sourceFile,
        status: "skipped",
        cases: cases.map((c) => ({ node: c.nodeName, status: "skipped", durationMs: 0 })),
      };
    }

    // Merge the config files beside the .test.json over the project config,
    // so fixtures can opt into config-driven features.
    // The same anchor precompile groups by (lib/cli/precompile.ts), so a
    // declared sourceFile elsewhere never runs JS compiled under one config
    // against another.
    const merged = mergeFixture(config, undefined, path.dirname(testFile));
    if (!merged.ok) {
      log(color.red(`  ✗ ${merged.error}`));
      suite.completed.push(testFile);
      return fileFailureReport({
        file: testFile,
        sourceFile,
        status: "error",
        error: merged.error,
        caseNodes: cases.map((c) => c.nodeName),
      });
    }
    config = merged.config;

    // After the skip check — a skipped file is skipped no matter what
    // else it declares — and before any per-case machinery, because a
    // file in this mode has no cases: the compile is the test.
    if (tests.expectedCompileError !== undefined) {
      return await runExpectedCompileError(tests, testFile, suite, log, {
        agencyOnly: options.agencyOnly ?? false,
        refuseSplices: config.refuseSplices === true,
      });
    }

    // Neither cases nor a compile expectation: the file is malformed.
    // Before `tests` became optional this crashed the runner with a
    // TypeError; passing silently as "0/0" would be quieter than either.
    // (An explicit empty `tests: []` keeps its longstanding 0/0 pass.)
    if (!Array.isArray(tests.tests)) {
      const error = `${testFile} has no 'tests' array and no 'expectedCompileError'`;
      log(color.red(`  ✗ ${error}`));
      suite.completed.push(testFile);
      return fileFailureReport({
        file: testFile,
        sourceFile,
        status: "error",
        error,
        caseNodes: [],
      });
    }

    // A failed compile is this file's failure; the suite continues. The
    // cases run the compiled sibling .js (preferCompiled), and one from an
    // earlier compile may still be there, so no case may start.
    const compileErrors = options.agencyOnly
      ? agencyOnlyErrors(sourceFile)
      : (compileFailures[path.resolve(sourceFile)] ?? []);
    if (compileErrors.length > 0) {
      const what = options.agencyOnly ? "agency-only compile refused" : "did not compile";
      log(color.red(`  ✗ ${testFile}: ${what}`));
      for (const error of compileErrors) log(color.red(`    ${error}`));
      suite.completed.push(testFile);
      return fileFailureReport({
        file: testFile,
        sourceFile,
        status: "compile-failed",
        error: compileErrors.join("\n"),
        caseNodes: cases.map((c) => c.nodeName),
      });
    }

    const { aborted, caseReports } = await runCases({
      config,
      tests,
      cases,
      testFile,
      suite,
      log,
      options,
    });
    const passed = caseReports.filter((c) => c.status === "passed").length;
    const skipped = caseReports.filter((c) => c.status === "skipped").length;
    const ran = total - skipped;
    const skipMsg = skipped > 0 ? ` (${skipped} skipped)` : "";
    if (!aborted) {
      log(`\n${passed}/${ran} tests passed${skipMsg}`);
      suite.completed.push(testFile);
    } else {
      log(color.yellow(`\n  ⚠️  ${testFile} aborted (${passed}/${ran} tests passed before abort)`));
    }
    return { file: testFile, sourceFile, status: aborted ? "aborted" : "ran", cases: caseReports };
  } finally {
    suite.inFlight.delete(testFile);
    logger.flush();
  }
}

function agencyOnlyErrors(sourceFile: string): string[] {
  const compiled = compileAgencyOnly(sourceFile);
  return compiled.ok ? [] : compiled.errors;
}

/** Run a file's cases in order. On a suite abort the remaining cases are
 *  reported `aborted`, so every declared case has an entry. */
async function runCases(args: {
  config: AgencyConfig;
  tests: Tests;
  cases: TestCase[];
  testFile: string;
  suite: SuiteContext;
  log: Logger;
  options: TestRunOptions;
}): Promise<{ aborted: boolean; caseReports: TestCaseReport[] }> {
  const { config, tests, cases, testFile, suite, log, options } = args;
  const total = cases.length;
  let aborted = false;
  const caseReports: TestCaseReport[] = [];
  const describeCase = (c: TestCase): Pick<TestCaseReport, "node" | "description" | "input"> => ({
    node: c.nodeName,
    ...(c.description === undefined ? {} : { description: c.description }),
    ...(caseArgsText(c) === "" ? {} : { input: caseArgsText(c) }),
  });

  let i = 0;
  for (; i < total; i++) {
    // Bail between test cases if the suite is aborting. The currently
    // in-flight execFile (if any) is killed via its AbortSignal.
    if (suite.aborted) {
      aborted = true;
      break;
    }

    const testCase = cases[i];
    const interruptInfo = testCase.interruptHandlers
      ? ` interrupts=${testCase.interruptHandlers.length}`
      : "";
    const testNum = color.cyan(`Test ${i + 1}/${total}:`);
    log(
      `\n${testNum} node=${testCase.nodeName} input=${caseArgsText(testCase) || "(none)"}${interruptInfo}`,
    );
    if (testCase.description) {
      log(color.cyan("Description:", testCase.description) + "\n");
    }

    if (testCase.skip) {
      log(color.yellow(`  ⊘ Skipped`));
      caseReports.push({ ...describeCase(testCase), status: "skipped", durationMs: 0 });
      continue;
    }

    if (testCase.skipOnCI && process.env.CI) {
      log(color.yellow(`  ⊘ Skipped on CI`));
      caseReports.push({ ...describeCase(testCase), status: "skipped", durationMs: 0 });
      continue;
    }

    if (skippedForPlatform(testCase.skipUnlessPlatform)) {
      log(color.yellow(`  ⊘ Skipped: needs ${testCase.skipUnlessPlatform}`));
      caseReports.push({ ...describeCase(testCase), status: "skipped", durationMs: 0 });
      continue;
    }

    // Under deterministic LLM mode, llmJudge tests cannot run because
    // the judge itself is an LLM call without a mock. Skip these so CI
    // gets a clear `skipped` rather than a confusing "no mock provided"
    // failure.
    if (
      (process.env.AGENCY_USE_TEST_LLM_PROVIDER || testCase.useTestLLMProvider) &&
      testCase.evaluationCriteria?.some((c) => c.type === "llmJudge")
    ) {
      log(color.yellow(`  ⊘ Skipped (LLM-as-judge requires real client)`));
      caseReports.push({ ...describeCase(testCase), status: "skipped", durationMs: 0 });
      continue;
    }

    // Preserve "not declared" (undefined -> no shim) vs "declared, possibly
    // empty" ([] -> shim installed, every fetch throws). Only resolve when at
    // least one level declares fetchMocks.
    const fetchMocksDeclared = tests.fetchMocks !== undefined || testCase.fetchMocks !== undefined;
    const fetchMocks = fetchMocksDeclared
      ? resolveFetchMocks(tests.fetchMocks, testCase.fetchMocks, path.dirname(testFile))
      : undefined;
    const timeoutMs = resolveTimeoutMs(testCase, tests);
    const startTime = performance.now();
    const outcome = await runTestWithRetries(
      config,
      resolveTestSourcePath(tests, testFile),
      testCase,
      fetchMocks,
      timeoutMs,
      suite.abortController.signal,
      log,
      options,
    );
    const durationMs = performance.now() - startTime;

    if (outcome.status === "aborted") {
      caseReports.push({ ...describeCase(testCase), status: "aborted", durationMs });
      aborted = true;
      i++;
      break;
    }
    caseReports.push({
      ...describeCase(testCase),
      status: outcome.status,
      ...(outcome.feedback === undefined ? {} : { feedback: outcome.feedback }),
      durationMs,
      attempts: outcome.attempts,
    });
  }
  for (const testCase of cases.slice(i)) {
    caseReports.push({ ...describeCase(testCase), status: "aborted", durationMs: 0 });
  }
  return { aborted, caseReports };
}

// Print the suite-abort summary after the runner has drained.
// Three categories: completed, in-flight when abort fired, never started.
export function printSuiteAbortSummary(suite: SuiteContext, output: TestOutput): void {
  const header =
    suite.abortReason === "sigint"
      ? "⚠️  Interrupted by user"
      : `⚠️  Suite-wide timeout of ${formatTimeout(TIMEOUT_CEILINGS.suiteMs)} exceeded`;
  output.line(color.yellow(`\n${header}. Aborting.\n`));

  if (suite.completed.length > 0) {
    output.line("Completed test files:");
    for (const f of suite.completed) output.line(`  ✓ ${f}`);
  }
  if (suite.inFlightAtAbort.length > 0) {
    output.line("\nTest files in flight when aborted:");
    for (const f of suite.inFlightAtAbort) output.line(color.yellow(`  - ${f}`));
  }
  if (suite.pending.size > 0) {
    output.line("\nTest files that did not start:");
    for (const f of suite.pending) output.line(color.yellow(`  - ${f}`));
  }
}

export async function test(
  config: AgencyConfig,
  inputPaths: string[],
  parallel: number = 1,
  shard: Shard | undefined,
  options: TestRunOptions,
): Promise<TestReport> {
  const output = options.output;
  const collected: string[] = [];
  for (const inputPath of inputPaths) {
    collected.push(...collectTestFiles(inputPath));
  }
  // Slice to this shard before compiling, so each shard only compiles and
  // runs its own files — that is what makes sharding cut wall-clock rather
  // than just splitting the run phase.
  const testFiles = shard ? partitionByShard(collected, shard, (f) => f) : collected;
  if (shard) {
    output.line(
      color.cyan(
        `Shard ${shard.index}/${shard.total}: running ${testFiles.length} of ${collected.length} test file(s).`,
      ),
    );
  }

  // Compile every unique source exactly once, up front (grouped by merged
  // config). Test cases then run with `preferCompiled: true` and reuse the
  // sibling `.js` instead of recompiling per case. runTestFile reports a
  // file that failed here. --agency-only compiles each file itself, through
  // the validator.
  const compileFailures = options.agencyOnly
    ? {}
    : precompileTestSources(config, testFiles, {
        quiet: output.kind === "json",
        configDir: options.configDir,
      });

  const suite = createSuiteContext(testFiles);

  // Suite-wide ceiling. When fired, flips the abort flag, which causes:
  //   - workers to stop pulling new files (runWithConcurrency check)
  //   - in-flight execFile children to be SIGKILL'd (AbortSignal)
  //   - runTestFile loops to break between cases
  const ceilingTimer = setTimeout(() => {
    triggerSuiteAbort(suite, "ceiling");
  }, TIMEOUT_CEILINGS.suiteMs);
  // Don't keep the process alive just for this timer.
  ceilingTimer.unref?.();

  // Graceful Ctrl+C: first SIGINT triggers the same drain-and-summarize
  // flow as the ceiling. A SECOND SIGINT falls through to Node's default
  // handler (immediate exit) — critical safety valve so the user can
  // always escape if our drain logic itself hangs.
  const sigintHandler = () => {
    triggerSuiteAbort(suite, "sigint");
  };
  process.once("SIGINT", sigintHandler);

  const defaultSource = (testFile: string) => testFile.replace(/\.test\.json$/, ".agency");
  let results: (TestFileReport | undefined)[] = [];
  try {
    results = await runWithConcurrency(
      testFiles,
      sanitizeParallel(parallel),
      (testFile) => runTestFile(config, testFile, suite, options, compileFailures),
      (testFile, error) => {
        const message = `Test file error: ${testFile}: ${error}`;
        output.line(color.red(`  ✗ ${message}`), "stderr");
        return fileFailureReport({
          file: testFile,
          sourceFile: defaultSource(testFile),
          status: "error",
          error: message,
          caseNodes: [],
        });
      },
      () => suite.aborted,
    );
  } finally {
    clearTimeout(ceilingTimer);
    process.removeListener("SIGINT", sigintHandler);
  }

  // A file the abort kept from starting is still in the report.
  const files = testFiles.map(
    (testFile, i) =>
      results[i] ?? {
        file: testFile,
        sourceFile: defaultSource(testFile),
        status: "aborted" as const,
        cases: [],
      },
  );
  if (suite.aborted) printSuiteAbortSummary(suite, output);
  return buildTestReport(files);
}

function findTsTestDirs(_inputPath: string): string[] {
  const stats = fs.statSync(_inputPath);
  let inputPath = _inputPath;
  if (!stats.isDirectory()) {
    if (inputPath.endsWith("test.js")) {
      inputPath = path.dirname(inputPath);
    } else {
      console.error(`Error: ${inputPath} is not a directory or a test.js file`);
      process.exit(1);
    }
  }

  // Check if inputPath itself is a test dir (contains test.js)
  if (fs.existsSync(path.join(inputPath, "test.js"))) {
    return [inputPath];
  }

  // Otherwise find subdirectories containing test.js
  const dirs: string[] = [];
  for (const entry of fs.readdirSync(inputPath)) {
    const fullPath = path.join(inputPath, entry);
    if (fs.statSync(fullPath).isDirectory()) {
      dirs.push(...findTsTestDirs(fullPath));
    }
  }
  return dirs;
}

function findAgencyFile(dir: string): string | null {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".agency"));
  return files.length > 0 ? files[0] : null;
}

async function runTsTestDir(
  config: AgencyConfig,
  dir: string,
  configDir?: string,
): Promise<{ success: boolean; dir: string }> {
  const logger = createBufferedLogger(humanOutput());
  const log = logger.log;

  try {
    const dirName = path.basename(dir);

    if (fs.existsSync(path.join(dir, "skip"))) {
      log(color.yellow(`\nSkipping JS test: ${dirName}`));
      return { success: true, dir };
    }

    log(color.yellow(`\nRunning JS test: ${dirName}`));

    const agencyFile = findAgencyFile(dir);
    if (!agencyFile) {
      log(color.red(`  ✗ No .agency file found in ${dir}`));
      return { success: false, dir };
    }

    const agencyPath = path.join(dir, agencyFile);
    const merged = mergeFixture(config, configDir, dir);
    if (!merged.ok) {
      log(color.red(`  ✗ ${merged.error}`));
      return { success: false, dir };
    }
    const compiled = createBuildSession().compile(merged.config, {
      entries: [agencyPath],
      allowTestImports: true,
      configDir: merged.configDir,
    });
    if (!compiled.ok) {
      log(color.red(`  ✗ Compilation failed: ${compiled.errors.join("\n")}`));
      return { success: false, dir };
    }

    // Remove stale result file from previous runs
    const resultFile = path.join(dir, "__result.json");
    try {
      fs.unlinkSync(resultFile);
    } catch {}

    // Under deterministic mode, look for an optional llmMocks.json next
    // to fixture.json. Pass its contents to the subprocess via the
    // AGENCY_LLM_MOCKS env var; the imports template auto-activates the
    // DeterministicClient. When the file is absent under deterministic
    // mode we still set the env var to "[]" so any llm() call fails
    // cleanly instead of falling through to the real OpenAI client.
    //
    // Activate the deterministic client whenever EITHER:
    //   - the suite-wide AGENCY_USE_TEST_LLM_PROVIDER env var is set
    //     (typical for PR CI), OR
    //   - a `useTestLLMProvider` marker file sits next to test.js
    //     (mirrors the per-test flag in .test.json — lets a single
    //     agency-js test pin itself to the deterministic provider even
    //     on push-to-main CI where the env var is unset).
    const mocksFile = path.join(dir, "llmMocks.json");
    const useDeterministic =
      !!process.env.AGENCY_USE_TEST_LLM_PROVIDER ||
      fs.existsSync(path.join(dir, "useTestLLMProvider"));
    // The child registers for attach, which writes under the Agency home;
    // every test child gets a throwaway one, deterministic or not, so a
    // case killed by its timeout never leaves a record in the real home.
    const agencyHome = fs.mkdtempSync(path.join(os.tmpdir(), "agency-home-"));
    let mocksEnv: Record<string, string> = { AGENCY_HOME: agencyHome };
    let agentHomeCleanup = (): void => {
      fs.rmSync(agencyHome, { recursive: true, force: true });
    };
    if (useDeterministic) {
      const mocks = fs.existsSync(mocksFile) ? fs.readFileSync(mocksFile, "utf-8") : "[]";
      mocksEnv = { ...mocksEnv, AGENCY_LLM_MOCKS: mocks };
      // Same agent-home sandbox as executeNodeAsync (issue #469).
      const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), "agency-agent-home-"));
      mocksEnv.AGENCY_AGENT_HOME = agentHome;
      agentHomeCleanup = () => {
        fs.rmSync(agencyHome, { recursive: true, force: true });
        fs.rmSync(agentHome, { recursive: true, force: true });
      };
    }

    // Fetch mocks activate independently of the LLM deterministic flag: the
    // mere presence of fetchMocks.json turns the fetch shim on (an empty array
    // means "no fetch may be made"). returnFile paths resolve relative to the
    // test directory. Resolved mocks go through a temp FILE (not an env value)
    // so a large returnFile body can't exceed the exec ARG_MAX limit.
    let fetchMocksCleanup: (() => void) | undefined;
    const fetchMocksFile = path.join(dir, "fetchMocks.json");
    if (fs.existsSync(fetchMocksFile)) {
      const raw = JSON.parse(fs.readFileSync(fetchMocksFile, "utf-8")) as FetchMock[];
      const resolved = resolveFetchMocks(undefined, raw, dir);
      const { file, cleanup } = writeFetchMocksTempFile(resolved);
      mocksEnv.AGENCY_FETCH_MOCKS_FILE = file;
      fetchMocksCleanup = cleanup;
    }

    const testFile = "test.js";
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [testFile], {
        cwd: dir,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, ...mocksEnv },
      });
      if (stdout) log(stdout.trimEnd());
      if (stderr) log(stderr.trimEnd(), "stderr");
    } catch (e) {
      exitIfSignal(e);
      log(color.red(`  ✗ Test script execution failed: ${e}`));
      return { success: false, dir };
    } finally {
      fetchMocksCleanup?.();
      agentHomeCleanup();
    }

    if (!fs.existsSync(resultFile)) {
      log(color.red(`  ✗ Test script did not produce __result.json`));
      return { success: false, dir };
    }

    const result = fs.readFileSync(resultFile, "utf-8");
    const fixtureFile = path.join(dir, "fixture.json");

    if (!fs.existsSync(fixtureFile)) {
      log(color.yellow(`  No fixture.json found. Result:`));
      log(result);
      log(color.red(`  ✗ No fixture to compare against`));
      return { success: false, dir };
    }

    const expected = fs.readFileSync(fixtureFile, "utf-8");
    const resultParsed = JSON.parse(result);
    const expectedParsed = JSON.parse(expected);

    if (JSON.stringify(resultParsed) === JSON.stringify(expectedParsed)) {
      log(color.green(`  ✓ Fixture match passed`));
      return { success: true, dir };
    } else {
      log(color.red(`  ✗ Fixture match failed`));
      log(
        formatDiff(JSON.stringify(expectedParsed, null, 2), JSON.stringify(resultParsed, null, 2)),
      );
      return { success: false, dir };
    }
  } finally {
    logger.flush();
  }
}

export async function testTs(
  config: AgencyConfig,
  inputPaths: string[],
  parallel: number = 1,
  shard?: Shard,
  /** The folder `config` was loaded from. */
  configDir?: string,
) {
  const collectedDirs: string[] = [];
  for (const inputPath of inputPaths) {
    const testDirs = findTsTestDirs(inputPath);
    if (testDirs.length === 0) {
      console.log(color.yellow(`No TypeScript test directories found in ${inputPath}`));
    } else {
      collectedDirs.push(...testDirs);
    }
  }
  const allDirs = shard ? partitionByShard(collectedDirs, shard, (d) => d) : collectedDirs;
  if (shard) {
    console.log(
      color.cyan(
        `Shard ${shard.index}/${shard.total}: running ${allDirs.length} of ${collectedDirs.length} JS test dir(s).`,
      ),
    );
  }

  // testTs doesn't pass `shouldAbort`, so no entries can be undefined,
  // but `runWithConcurrency`'s type allows for it — drop them defensively.
  const rawResults = await runWithConcurrency(
    allDirs,
    sanitizeParallel(parallel),
    (dir) => runTsTestDir(config, dir, configDir),
    (dir, error) => {
      console.error(color.red(`  ✗ JS test error: ${dir}: ${error}`));
      return { success: false, dir };
    },
  );
  const results = rawResults.filter((r): r is { success: boolean; dir: string } => r !== undefined);

  const successes = results.filter((r) => r.success);
  const failures = results.filter((r) => !r.success);

  if (failures.length > 0) {
    console.log("");
    for (const { dir } of failures) {
      console.log(color.red(` FAIL  ${dir}`));
    }
  }
  console.log(`\n${successes.length}/${results.length} TS tests passed`);
  if (failures.length > 0) {
    process.exit(1);
  }
}
