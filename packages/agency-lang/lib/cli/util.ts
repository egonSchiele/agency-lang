import { declaredName } from "../types/hole.js";
import prompts from "prompts";

const onCancel = () => {
  process.exit(0);
};
import fs, { readFileSync } from "fs";
import os from "os";
import path from "path";
import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import { fileURLToPath, pathToFileURL } from "url";

export const execFileAsync = promisify(execFile);
import { AgencyProgram, GraphNodeDefinition, ImportStatement, VariableType } from "@/types.js";
import { getPackageRoot, resolveAgencyImportPath, isNonTemplatedStdlib } from "../importPaths.js";
import { getImports } from "@/analysis/imports.js";
import renderEvaluate from "@/templates/cli/evaluate.js";
import { compile } from "@/compiler/defaultSession.js";
import { RunStrategy } from "../importStrategy.js";
import { AgencyConfig } from "@/config/config.js";
import { parseAgency } from "@/parser.js";
import type { LLMMock, ScopedLLMMocks } from "../runtime/deterministicClient.js";
import type { FetchMock } from "../runtime/fetchMock.js";
import { writeFetchMocksTempFile } from "./fetchMockResolve.js";
import { withRootCarriers, type RootCarriers } from "./childEnv.js";
import { compiledOutputNodeArgs, compileToRun } from "./commands.js";
// The synchronous file operations of nodeHost, not host.files: the CLI has
// no run to take a host from.
import { resolveUnder, root, writeText } from "@/host/node/nodeFiles.js";
import type { InterruptHandler, NodeCall, NodeCallEnding } from "./nodeCall.js";
import type { NodeArgs } from "../runtime/nodeArgs.js";

export type { InterruptHandler, NodeArgs };
export async function promptForTarget(): Promise<{
  filename: string;
  nodeName: string;
}> {
  let filename: string = "";
  const nodeName: string = "";
  // Find all .agency files in the current directory
  const agencyFiles = fs
    .readdirSync(process.cwd())
    .filter((file) => file.endsWith(".agency"))
    .map((file) => ({
      title: file,
      value: file,
    }));

  const choices = [{ title: "📝 Enter custom filename...", value: "__custom__" }, ...agencyFiles];

  const response = await prompts(
    {
      type: "select",
      name: "filename",
      message: "Select an Agency file to read:",
      choices: choices,
    },
    { onCancel },
  );

  filename = response.filename;

  // If user chose custom option, prompt for filename
  if (filename === "__custom__") {
    const customResponse = await prompts(
      {
        type: "text",
        name: "filename",
        message: "Enter the filename to read:",
      },
      { onCancel },
    );
    filename = customResponse.filename;
  }

  return { filename, nodeName };
}

export async function pickANode(nodes: GraphNodeDefinition[]): Promise<string> {
  if (nodes.length === 0) {
    console.log("No nodes found in the file.");
    process.exit(0);
  }
  if (nodes.length === 1) {
    return declaredName(nodes[0].nodeName);
  }
  const response = await prompts(
    {
      type: "select",
      name: "node",
      message: "Pick a node:",
      choices: nodes.map((node) => ({
        title: declaredName(node.nodeName),
        value: declaredName(node.nodeName),
      })),
    },
    { onCancel },
  );
  return response.node;
}

/** Asks for each of the node's arguments. A parameter left out keeps its
 *  default, so declining gives no arguments at all. */
export async function promptForArgs(
  selectedNode: GraphNodeDefinition,
): Promise<Record<string, unknown>> {
  if (selectedNode.parameters.length === 0) {
    return {};
  }
  const paramNames = selectedNode.parameters.map((p) => p.name).join(", ");
  const confirmArgs = await prompts(
    {
      type: "confirm",
      name: "provideArgs",
      message: `This node has parameters (${paramNames}). Provide arguments?`,
      initial: true,
    },
    { onCancel },
  );
  if (!confirmArgs.provideArgs) {
    return {};
  }

  const args: Record<string, unknown> = {};
  for (const param of selectedNode.parameters) {
    const typeLabel = param.typeHint ? ` (${formatTypeHint(param.typeHint)})` : "";
    const argResponse = await prompts(
      {
        type: "text",
        name: "value",
        message: `Value for ${param.name}${typeLabel} (JSON or plain string):`,
      },
      { onCancel },
    );
    args[param.name] = jsonOrString(argResponse.value);
  }
  return args;
}

/** What a person typed at a prompt: a JSON value, or the text as it is. */
export function jsonOrString(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON, so it is a plain string.
    return text;
  }
}

/**
 * Resolve the compiled .js file for an .agency file from a distDir.
 * Throws if the compiled file doesn't exist.
 */
export function resolveCompiledFile(distDir: string, agencyFile: string): string {
  const basename = path.basename(agencyFile, ".agency") + ".js";
  const compiledPath = path.resolve(distDir, basename);
  if (!fs.existsSync(compiledPath)) {
    throw new Error(
      `Compiled file not found: ${compiledPath}\n` +
        `Make sure you have compiled your Agency files and that distDir is correct.`,
    );
  }
  return compiledPath;
}

/** `runNodeCall`'s file, in the package's build. Under vitest too, so a test
 *  that runs a node needs a build first. */
const NODE_CALL_IN_BUILD = path.join("dist", "lib", "cli", "nodeCall.js");

/** The script a child process runs to call one node. It holds two import
 *  addresses and one JSON string, each written by `JSON.stringify`. The
 *  addresses are file URLs, because Node reads a relative import as a URL
 *  too, and `?`, `#` and `%` in a file name would change which file it
 *  loads. */
export function nodeCallScript(compiledPath: string, call: NodeCall): string {
  const programUrl = pathToFileURL(fs.realpathSync(compiledPath)).href;
  const runnerUrl = pathToFileURL(path.join(getPackageRoot(), NODE_CALL_IN_BUILD)).href;
  return renderEvaluate({
    programUrl: JSON.stringify(programUrl),
    runnerUrl: JSON.stringify(runnerUrl),
    callJson: JSON.stringify(JSON.stringify(call)),
  });
}

type ExecuteNodeArgs = {
  config: AgencyConfig;
  agencyFile: string;
  nodeName: string;
  args: NodeArgs;
  interruptHandlers?: InterruptHandler[];
  // Per-call timeout (ms). When exceeded, execFile sends `killSignal` to
  // the child (we use SIGKILL — these are spinning subprocesses we want
  // dead, not given a chance to handle SIGTERM).
  timeoutMs?: number;
  // Suite-wide AbortSignal. When aborted (suite ceiling hit, or SIGINT
  // from user), the in-flight child is killed via execFile's signal
  // handling. Used by the test runner; safe to omit elsewhere.
  signal?: AbortSignal;
  // Optional ordered list of LLM mocks for the deterministic LLM client.
  // Passed to the subprocess as a JSON string in AGENCY_LLM_MOCKS env var
  // when AGENCY_USE_TEST_LLM_PROVIDER is set OR when useTestLLMProvider
  // is true. The compiled module's imports template auto-activates
  // DeterministicClient when this env var is present.
  llmMocks?: LLMMock[] | ScopedLLMMocks;
  // Run with a throwaway AGENCY_AGENT_HOME, deleted afterwards. The test
  // runner sets this for every case. An eval or the optimizer leaves it
  // off and keeps the agent home it was given.
  sandboxAgentHome?: boolean;
  // Force the deterministic LLM provider for this run even when the
  // suite-level AGENCY_USE_TEST_LLM_PROVIDER env var is unset. Use for
  // tests whose assertions depend on the deterministic client's fixed
  // per-call cost / token output. Setting this is equivalent to running
  // with AGENCY_USE_TEST_LLM_PROVIDER=1 for the spawned subprocess only.
  useTestLLMProvider?: boolean;
  // Install a deterministic fake clock in the spawned subprocess (sets
  // AGENCY_FAKE_CLOCK=1). Guard fixtures use it with the `_advanceTime` seam.
  fakeClock?: boolean;
  // Extra command-line arguments forwarded to the spawned subprocess.
  // These land in `process.argv.slice(2)` of the running agent —
  // primarily for testing std::args and other argv-reading code.
  argv?: string[];
  // Optional writable directory for transient evaluate/result files. Useful
  // for bundled agents that may live in a read-only package install.
  scratchDir?: string;
  // Optional stdout/stderr buffer limit for callers that expose resource
  // controls. Defaults to the historical executeNodeAsync limit.
  maxBufferBytes?: number;
  // Suppress compile progress lines. Internal agent invocations (judge,
  // mutator) set this so their ephemeral compiles don't clutter user logs.
  quietCompile?: boolean;
  // Reuse a precompiled `.js` sibling when present instead of recompiling.
  // See RunAgencyNodeArgs.preferCompiled.
  preferCompiled?: boolean;
  // Fetch mocks for the deterministic fetch shim, already returnFile-inlined by
  // the caller (lib/cli/fetchMockResolve.ts). When defined (even as an empty
  // array — "no fetch may be made") the shim is installed via a temp file whose
  // path is passed in AGENCY_FETCH_MOCKS_FILE, independent of the LLM
  // deterministic flag. `undefined` means "no fetchMocks declared" — no shim.
  fetchMocks?: FetchMock[];
  // Test-harness only: honor `import test { … }` when compiling the agent.
  // Set solely by the test runner (lib/cli/test.ts); every other caller
  // omits it, so it defaults to deny.
  allowTestImports?: boolean;
  /** Extra env merged over process.env for the spawned subprocess. */
  env?: Record<string, string>;
  /** See RunAgencyNodeArgs.rootCarriers. */
  rootCarriers?: RootCarriers;
};

export type RunAgencyNodeArgs = {
  config: AgencyConfig;
  agencyFile: string;
  nodeName: string;
  args: NodeArgs;
  interruptHandlers?: InterruptHandler[];
  timeoutMs?: number;
  signal?: AbortSignal;
  argv?: string[];
  scratchDir?: string;
  maxBufferBytes?: number;
  quietCompile?: boolean;
  /** Extra env merged over process.env for the spawned subprocess. */
  env?: Record<string, string>;
  /** Root policy and budget for the child; see `withRootCarriers`.
   *  `agencyOnly` also changes how the child is started and what it runs:
   *  the config's `distDir` is ignored, since JavaScript it names was never
   *  checked, and a scripted `approve` or `resolve` answer is used up and
   *  rejects, since whoever wrote the test file could be the code under
   *  test. */
  rootCarriers?: RootCarriers;
  /**
   * Reuse a precompiled `.js` sitting next to the `.agency` source instead of
   * recompiling, when one exists. Bundled agents (judges, proposers) ship such
   * a sibling in `dist`, so repeated invocations (e.g. per optimize iteration)
   * skip the redundant compile. No-op when running from uncompiled source.
   */
  preferCompiled?: boolean;
  /** Test-harness only: honor `import test { … }` when compiling. Inert on
   *  the distDir/preferCompiled branches (nothing is compiled there). */
  allowTestImports?: boolean;
  /** The folder `config` was loaded from, for the compile. */
  configDir?: string;
};

/** A node call that ran to its end. */
export type NodeRun = {
  data: any;
  /** True when the node stopped at an interrupt that nobody answered. `data`
   *  then holds the interrupts. */
  paused?: boolean;
  stdout: string;
  stderr: string;
  costUsd?: number;
};

/** What `runAgencyNode` throws when the child process exits with an error.
 *  `ending` is what the child wrote about it, if it got that far. */
export type NodeRunError = Error & {
  code?: unknown;
  stdout?: string;
  stderr?: string;
  ending?: NodeCallEnding;
};

/**
 * General-purpose runner: compile/resolve the agent, render the evaluate
 * script, spawn `node`, and parse the results. No test-LLM coupling — callers
 * pass any extra `env` (e.g. the deterministic-LLM mocks computed by
 * `executeNodeAsync`).
 */
export async function runAgencyNode({
  config,
  agencyFile,
  nodeName,
  args,
  interruptHandlers,
  timeoutMs,
  signal,
  argv,
  scratchDir,
  maxBufferBytes,
  quietCompile,
  env,
  rootCarriers,
  preferCompiled,
  allowTestImports,
  configDir,
}: RunAgencyNodeArgs): Promise<NodeRun> {
  // Set once the script is written, so a refused name is never deleted.
  let writtenFiles: string[] = [];
  try {
    const agencyOnly = rootCarriers?.agencyOnly ?? false;
    const distDir = agencyOnly ? undefined : config.distDir;
    const siblingJs = agencyFile.replace(/\.agency$/, ".js");
    let compiledPath: string;

    if (distDir) {
      compiledPath = resolveCompiledFile(distDir, agencyFile);
    } else if (preferCompiled && agencyFile.endsWith(".agency") && fs.existsSync(siblingJs)) {
      // A precompiled sibling exists (bundled agents in dist) — reuse it
      // instead of recompiling the same unchanging source every call.
      compiledPath = siblingJs;
    } else {
      const compiled = compileToRun(config, agencyFile, {
        agencyOnly,
        quiet: quietCompile,
        allowTestImports,
        configDir,
      });
      if (!compiled.ok) {
        throw new Error(compiled.errors.join("\n"));
      }
      compiledPath = compiled.scriptPath;
    }

    const baseName = agencyFile.replace(/\.agency$/, "");
    const evaluateBase = scratchDir ? path.join(scratchDir, path.basename(baseName)) : baseName;
    // Absolute, so that Node cannot read a name starting with `-` as a flag.
    const evaluateFile = path.resolve(`${evaluateBase}.evaluate.js`);
    const resultsFile = path.resolve(`${evaluateBase}.evaluate.json`);
    const evaluateScript = nodeCallScript(compiledPath, {
      nodeName,
      args,
      interruptHandlers,
      ignoreScriptedApprovals: agencyOnly,
      resultsFile,
    });
    writeEvaluateScript(evaluateFile, resultsFile, evaluateScript);
    writtenFiles = [evaluateFile, resultsFile];
    // SIGKILL (not SIGTERM) for both the `timeout` AND `signal` paths:
    // these can be spinning subprocesses (`while(true)`) where SIGTERM
    // might be ignored. SIGKILL is uncatchable. Setting `killSignal`
    // covers both the per-call `timeout` option and the AbortSignal
    // (suite-ceiling/SIGINT) path, which otherwise default to SIGTERM.
    const wantsKill = timeoutMs !== undefined || signal !== undefined;
    // Forward `argv` so the spawned subprocess sees them as
    // `process.argv.slice(2)`. Used by std::args smoke tests and any
    // other code that reads command-line flags.
    // An ordinary run resolves `agency-lang` as Node does. Under
    // `--agency-only` it must not find a copy beside the program.
    const nodeFlags = agencyOnly ? compiledOutputNodeArgs(true) : [];
    const nodeArgs = [...nodeFlags, evaluateFile, ...(argv ?? [])];
    const child = execFileAsync(process.execPath, nodeArgs, {
      maxBuffer: maxBufferBytes ?? 10 * 1024 * 1024,
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(wantsKill ? { killSignal: "SIGKILL" as const } : {}),
      env: withRootCarriers({ ...process.env, ...env }, rootCarriers ?? {}),
    });
    const { stdout, stderr } = await child.catch((error: NodeRunError) => {
      // Read now, because the file is deleted below.
      error.ending = readEndingIfAny(resultsFile);
      throw error;
    });
    const { result, paused } = readNodeResult(resultsFile);
    // The subprocess reports its own LLM spend in the results file
    // (`usage.cost.totalCost`); surface it so callers can account for it.
    const costUsd = result.usage?.cost?.totalCost;
    return {
      data: result.data,
      paused,
      stdout,
      stderr,
      ...(typeof costUsd === "number" ? { costUsd } : {}),
    };
  } finally {
    writtenFiles.forEach(safeUnlink);
  }
}

/**
 * Test/eval wrapper over {@link runAgencyNode}: activates the deterministic LLM
 * client by setting AGENCY_LLM_MOCKS whenever the suite-wide
 * AGENCY_USE_TEST_LLM_PROVIDER env var is set OR the per-call
 * `useTestLLMProvider` flag is true, then delegates. Existing callers keep
 * their behavior. Setting the env var to "[]" when no mocks are provided still
 * activates the deterministic client so any llm() call fails cleanly instead of
 * falling through to the real OpenAI client.
 */
export async function executeNodeAsync({
  llmMocks,
  useTestLLMProvider,
  fetchMocks,
  fakeClock,
  sandboxAgentHome,
  env: callerEnv,
  ...rest
}: ExecuteNodeArgs): Promise<NodeRun> {
  const useDeterministic = !!process.env.AGENCY_USE_TEST_LLM_PROVIDER || !!useTestLLMProvider;
  // The caller's entries (policy, budget) come first; the mock entries this
  // wrapper owns are added on top.
  const env: Record<string, string> = {
    ...(callerEnv ?? {}),
    ...(useDeterministic ? { AGENCY_LLM_MOCKS: JSON.stringify(llmMocks ?? []) } : {}),
  };

  // Independent of deterministic mode: a fixture opts into the fake clock, and
  // the subprocess installs it when constructing the RuntimeContext.
  if (fakeClock) {
    env.AGENCY_FAKE_CLOCK = "1";
  }

  // Sandbox the agent home: the agent config derives every
  // ~/.agency-agent path from AGENCY_AGENT_HOME when set, so tests can
  // never delete/corrupt the developer's real settings or race each other
  // on the shared file (issue #469). The test runner asks for this on
  // every case, because a test needs no LLM call to write settings.json.
  // Deterministic mode always gets one.
  let agentHomeCleanup: (() => void) | undefined;
  if (sandboxAgentHome || useDeterministic) {
    const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), "agency-agent-home-"));
    env.AGENCY_AGENT_HOME = agentHome;
    // The child registers for attach, which writes under the Agency home;
    // a test's record goes in the same throwaway directory.
    env.AGENCY_HOME = agentHome;
    agentHomeCleanup = () => {
      fs.rmSync(agentHome, { recursive: true, force: true });
    };
  }

  // Activate the fetch shim whenever fetchMocks is *defined* — an empty array
  // means "this test may make no fetch calls" and must still install the shim
  // (so any fetch throws), matching the llmMocks precedent. `undefined` means
  // no fetchMocks were declared, so the shim stays off.
  let fetchMocksCleanup: (() => void) | undefined;
  if (fetchMocks) {
    const { file, cleanup } = writeFetchMocksTempFile(fetchMocks);
    env.AGENCY_FETCH_MOCKS_FILE = file;
    fetchMocksCleanup = cleanup;
  }

  try {
    return await runAgencyNode({ ...rest, env });
  } finally {
    fetchMocksCleanup?.();
    agentHomeCleanup?.();
  }
}

/** Write the script that runs a compiled program, and check the name of the
 *  file it will put the result in. Both can sit beside a program nobody
 *  trusts, whose folder may hold a symlink with either name, so a symlink is
 *  refused. The two files are in one folder. A result left by an earlier run
 *  is deleted, so it cannot be read as this one's. */
function writeEvaluateScript(scriptFile: string, resultsFile: string, script: string): void {
  const folder = root(path.dirname(scriptFile));
  resolveUnder(folder, path.basename(resultsFile));
  safeUnlink(resultsFile);
  writeText(folder, path.basename(scriptFile), script);
}

/** The result of a call whose process exited normally. */
function readNodeResult(resultsFile: string): { result: any; paused: boolean } {
  const ending: NodeCallEnding = JSON.parse(readFileSync(resultsFile, "utf-8"));
  if (ending.ended === "stopped") {
    throw new Error(ending.error);
  }
  return { result: ending.result, paused: ending.ended === "paused" };
}

/** How a call ended whose process exited with an error. The process may have
 *  stopped before it wrote that, or while it was writing. */
function readEndingIfAny(resultsFile: string): NodeCallEnding | undefined {
  try {
    return JSON.parse(readFileSync(resultsFile, "utf-8"));
  } catch {
    return undefined;
  }
}

export function safeUnlink(filePath: string) {
  try {
    if (fs.existsSync(filePath) && !fs.lstatSync(filePath).isDirectory()) {
      fs.unlinkSync(filePath);
    }
  } catch (err) {
    console.warn(`Warning: Failed to delete file ${filePath}:`, err);
  }
}

export function executeNode(args: ExecuteNodeArgs): {
  data: any;
  [key: string]: any;
} {
  const distDir = args.config.distDir;
  let compiledPath: string;

  if (distDir) {
    compiledPath = resolveCompiledFile(distDir, args.agencyFile);
  } else {
    compiledPath = compile(args.config, args.agencyFile, undefined, {
      importStrategy: new RunStrategy(),
      allowTestImports: args.allowTestImports,
    })!;
  }

  const evaluateFile = path.resolve("__evaluate.js");
  const resultsFile = path.resolve("__evaluate.json");
  const evaluateScript = nodeCallScript(compiledPath, {
    nodeName: args.nodeName,
    args: args.args,
    interruptHandlers: args.interruptHandlers,
    ignoreScriptedApprovals: false,
    resultsFile,
  });
  fs.writeFileSync(evaluateFile, evaluateScript);
  execFileSync(process.execPath, [evaluateFile], { stdio: "inherit" });
  return readNodeResult(resultsFile).result;
}

// Re-exported for backward compatibility. The implementation lives in
// lib/utils/formatType.ts to avoid pulling in `prompts` (and its CJS
// readline dependency) when only the typechecker/LSP/codegen need it.
export { formatTypeHint, formatTypeHintTs, TS_PRIMITIVE_ALIASES } from "../utils/formatType.js";
import { formatTypeHint } from "../utils/formatType.js";

type ExecuteJudgeArgs = {
  actualOutput: string;
  expectedOutput: string;
  judgePrompt: string;
  interruptHandlers?: InterruptHandler[];
};

export async function executeJudgeAsync(
  agencyFileBaseName: string,
  { actualOutput, expectedOutput, judgePrompt, interruptHandlers }: ExecuteJudgeArgs,
): Promise<{
  score: number;
  reasoning: string;
  stdout: string;
  stderr: string;
}> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const judgeAgencyFile = path.resolve(currentDir, "../agents/eval/judge.agency");
  // quiet: under `agency test --json`, stdout holds one JSON document.
  compile({}, judgeAgencyFile, undefined, { quiet: true });
  // Absolute, as in runAgencyNode: both names come from the tested file's.
  const evaluateFile = path.resolve(`${agencyFileBaseName}.judge_evaluate.js`);
  const resultsFile = path.resolve(`${agencyFileBaseName}.judge_evaluate.json`);
  const evaluateScript = nodeCallScript(judgeAgencyFile.replace(/\.agency$/, ".js"), {
    nodeName: "judge",
    args: { actualOutput, expectedOutput, judgePrompt },
    interruptHandlers,
    ignoreScriptedApprovals: false,
    resultsFile,
  });

  writeEvaluateScript(evaluateFile, resultsFile, evaluateScript);
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [evaluateFile], {
      maxBuffer: 10 * 1024 * 1024,
    });
    const { score, reasoning } = readNodeResult(resultsFile).result.data;
    return { score, reasoning, stdout, stderr };
  } finally {
    safeUnlink(evaluateFile);
    safeUnlink(resultsFile);
  }
}

export function getImportsRecursively(filename: string, visited = new Set<string>()): string[] {
  if (visited.has(filename)) {
    return [];
  }
  visited.add(filename);
  const contents = fs.readFileSync(filename, "utf-8");
  const parsed = parseAgency(contents, { verbose: false }, !isNonTemplatedStdlib(filename));
  if (!parsed.success) {
    console.error(`Error parsing ${filename}:`, parsed);
    return [];
  }
  const program = parsed.result;
  const imports = getImports(program);
  for (const imp of imports) {
    const importedFile = resolveAgencyImportPath(imp, filename);
    if (fs.existsSync(importedFile)) {
      imports.push(...getImportsRecursively(importedFile, visited));
    } else {
      console.warn(`Warning: Imported file ${importedFile} not found.`);
    }
  }
  return imports;
}

// Returns EVERY import in the program, regardless of whether it points to
