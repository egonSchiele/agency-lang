import * as fs from "fs";
import * as path from "path";

import { nanoid } from "nanoid";

import { assertTargetMatchesInputs, resolveEvalTarget, type EvalTarget } from "@/agentTarget.js";
import { ttyColor } from "@/utils/termcolors.js";

import { makeStatelogCostTailer } from "./costTail.js";
import { formatElapsed, startStatusBoard } from "./statusBoard.js";
import type { AgencyConfig } from "@/config/config.js";
import {
  batchCostCapFromConfig,
  makeBatchBudget,
  runCostUsd,
  type BatchBudget,
} from "./batchBudget.js";
import type { SuiteRunResult, SuiteTestResult, Test } from "@/eval/runTypes.js";
import type { RunOutcome, SuiteIdentity } from "@/runDirectory/annotations.js";
import { recordedClosureHashes } from "@/runDirectory/attachCode.js";
import { isRunDirectory } from "@/runDirectory/findRuns.js";
import { computeCodeIdentity } from "@/runDirectory/codeIdentity.js";
import { recordCompletedRun } from "@/runDirectory/mutations.js";
import { harnessVersion } from "@/eval/harnessVersion.js";
import { graderSourceForPath } from "@/eval/grading/graderSources.js";
import { refuseGradersNeedingAgentStatelog } from "@/eval/grading/agentStatelog.js";
import { gradersIdentityOf, type GradersSnapshot } from "@/eval/grading/gradingModule.js";
import { snapshotHarness, type HarnessSnapshot } from "@/eval/grading/harnessSnapshot.js";
import {
  snapshotGraderFiles,
  type GraderFilesSnapshot,
} from "@/eval/grading/graderFilesSnapshot.js";
import { readTraces } from "@/runDirectory/traces.js";
import { safeDeleteDirectoryWithin } from "@/utils.js";

import { GradingInterrupted } from "@/eval/grading/gradeRun.js";
import { gradeSuite } from "@/eval/grading/gradeSuite.js";

import { agentRunPaths } from "./extract.js";
import { terminatingSignalSeen } from "./childSupervisor.js";
import { inputsReadAsOptions } from "./commandLine.js";
import { runAgent, SETUP_TIMEOUT_SEC, type AgentRun, type RunAgentOptions } from "./runAgent.js";
import { seedFromAgentFile } from "./seed.js";
import { limitsFromConfig, type EvalInputRunner } from "./subprocess.js";

/** Per-run knobs forwarded verbatim to every runAgent call in the suite.
 *  Pick, not re-declaration: the compiler keeps this in sync with
 *  RunAgentOptions. NOTE the omission semantics shift at suite level: with
 *  `seed` omitted, runSuite computes ONE closure walk for the whole suite and
 *  passes it to every run — never one walk per input (RunAgentOptions.seed's
 *  own doc describes the single-run case). */
export type PerRunOptions = Pick<RunAgentOptions, "seed" | "overlayFiles" | "pipeOutput">;

/** Options for running a LOADED suite: parsed Test[], resolved values.
 *  The raw-flags side lives in the evalRun command (EvalRunCliOptions). */
export type RunSuiteOptions = {
  /** The agent. A string is file-target convenience (path, path:node, or a
   *  directory meaning main.agency) and is resolved here; a resolved
   *  EvalTarget passes through with no re-validation — it already passed
   *  resolveEvalTarget, including the {input}-placeholder check. */
  agent: string | EvalTarget;
  inputs: Test[];
  /** The group directory; each test's run directory is written at
   *  `<out>/<testId>/`. Default: `<eval.runsDir or runs>/<timestamp>-<random suffix>`. */
  out?: string;
  /** Default true. */
  config?: AgencyConfig;
  /** Worker-pool size for input scheduling; 1 (default) = sequential with
   *  piped agent output, >1 = parallel with a status board instead. */
  parallel?: number;
  /** Default true: suite-level progress on stderr (the run-dir line, the
   *  per-input heartbeat and status lines, the parallel status board). The
   *  optimizer turns it off — its reporter owns the narrative, and
   *  `optimize --silent` must print nothing at all. */
  progress?: boolean;
  /** Where the suite came from, recorded on every test's `run` annotation. */
  suite?: SuiteIdentity;
  /** Run every test this many times, each as its own run directory at
   *  `<out>/<testId>/<trial>/`; 1 (the default) keeps `<out>/<testId>/`.
   *  A finite positive integer. */
  trials?: number;
  perRun?: PerRunOptions;
  /** `eval run --grade`: grade each test as soon as its agent finishes, with
   *  the graders its run directory stored, in the workdir the agent worked
   *  in. The grades are written to the run directory as `eval grade` writes
   *  them. For runs whose workdir cannot wait to be graded later: one in a
   *  container that is about to be deleted, or one too large to copy. */
  gradeInPlace?: boolean;
  /** `eval run --batch`: record the runs under this batch id instead of a
   *  new one, so runs from several invocations show as one batch. */
  batch?: string;
  /** `eval run --trial-number`: run each test once and record it as this
   *  trial, written flat at `<out>/<testId>/`. For a tool that runs the
   *  trials of one batch as separate invocations. Not with `trials`. */
  trialNumber?: number;
  /** Default true. False (`eval run --no-workdir-snapshot`) stores no copy
   *  of the workdir in the run directory, for a workdir too large to copy.
   *  Such a run cannot have its workdir graded later. */
  workdirSnapshot?: boolean;
};

const MS_PER_SECOND = 1000;

/** One unit of work: a test and which repetition of it this is (1-based). */
type RunJob = { test: Test; trial: number };

/** Test seam, same pattern as RunAgentDeps. */
export type RunSuiteDeps = { runner?: EvalInputRunner };

/**
 * Run an agent against a loaded suite and write one run directory per test
 * at `<out>/<testId>/`: the test's trace in `statelog.jsonl`, its workdir
 * under `workdir/`, the agent's code under `code/`, and one `run` annotation
 * saying which test it was and how it ended. A test whose directory already
 * exists is an error result; the others still run. Executes only — grading is
 * a separate pass over the finished directories (docs/dev/evals/eval-grading.md).
 */
export async function runSuite(
  opts: RunSuiteOptions,
  deps: RunSuiteDeps = {},
): Promise<SuiteRunResult> {
  const trials = trialCount(opts.trials);
  const firstTrial = trialNumberOf(opts.trialNumber, trials);
  const target: EvalTarget =
    typeof opts.agent === "string" ? resolveEvalTarget({ agent: opts.agent }) : opts.agent;
  // Before any workdir is seeded or agent compiled: an agent whose shape
  // does not match the tests' inputs is a configuration error, not a
  // per-test run failure.
  assertTargetMatchesInputs(target, opts.inputs);

  const groupDir = path.resolve(
    opts.out ?? path.join(opts.config?.eval?.runsDir ?? "runs", defaultGroupName()),
  );
  const config = opts.config ?? {};
  const perRun = opts.perRun ?? {};
  // One id per suite invocation, carried by every run row it writes. Here,
  // before any directory or listener exists, since a bad one throws.
  const batch = batchIdOf(opts.batch, groupDir);

  // Each test's graders, bundled now and stored in its run directory, so the
  // run grades later by the graders it ran with, wherever the directory goes.
  // A broken grading module fails here, before any agent runs.
  const snapshotsByTest: Record<string, TestSnapshots> = await snapshotGraders(opts.inputs);
  const usageUnknown = target.kind === "commandWithoutStatelog";
  if (usageUnknown) {
    refuseUngradableTests(snapshotsByTest);
  }
  warnAboutOptionInputs(target, opts.inputs);

  // One closure walk per suite; never per test. Command targets have no
  // closure and nothing to compile. Before any directory is created: a
  // missing agent is a setup failure, not a run.
  const defaultSeed =
    target.kind === "file" ? (perRun.seed ?? seedFromAgentFile(target.agentFile)) : undefined;

  // Each test runs in its own staging directory inside the group and its run
  // directory is assembled there too, then renamed into place: a child appears
  // whole or not at all, and the rename never crosses filesystems.
  const stagingRoot = path.join(groupDir, ".staging");
  fs.mkdirSync(stagingRoot, { recursive: true });

  // Up front, not just at the end: a long run's evidence (statelogs, the
  // live `eval logs -f` view) lives here while it is still running.
  const progress = opts.progress ?? true;
  if (progress) console.error(`run dir: ${groupDir}`);
  if (progress && usageUnknown) {
    console.error(unknownUsageNotice(config));
  }

  // Ctrl-C mid-suite must still produce a run directory the toolchain can
  // read: the in-flight test finishes as an error result (the runner kills
  // its child), is folded in, and the loop stops. `once`, so a second
  // Ctrl-C gets default handling — immediate death.
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    console.warn(
      "\neval run interrupted — folding the in-flight test into the run directory; " +
        "press Ctrl-C again to force quit",
    );
  };
  process.once("SIGINT", onSigint);

  const budget = makeBatchBudget(batchCostCapFromConfig(config));
  // Ctrl-C is not the only way to be told to stop: `docker stop`, `timeout`
  // and a closed terminal send SIGTERM or SIGHUP. While an agent or a command
  // runs, the child supervisor receives all three and remembers; the SIGINT
  // listener above covers the moments when nothing is running. After either,
  // no test is graded and no further test starts.
  const stopping = () => interrupted || terminatingSignalSeen();
  const shouldStop = () => stopping() || budget.exhausted();

  const parallel = Math.max(1, Math.floor(opts.parallel ?? 1));
  const flags = runFlags(target, parallel, trials, opts.workdirSnapshot);
  const harness = { kind: "harness" as const, id: `agency-eval@${harnessVersion()}` };

  // One test, executed, folded into the run directory, and its staging
  // removed — shared by both scheduling modes. Prepare failures become error
  // results, not throws. `onStarted` fires before the agent starts, so the
  // pool can begin tailing the statelog while the run is live.
  const executeTest = async (
    job: RunJob,
    pipeOutput: boolean,
    onStarted?: (statelogPath: string) => void,
  ): Promise<SuiteTestResult> => {
    const { test, trial } = job;
    const testId = test.id ?? "";
    const traceId = nanoid();
    const testDir = path.join(groupDir, testId);
    const runDir = runDirFor(testDir, trial, trials);
    const problem = runDirProblem(testId, groupDir, testDir, runDir, trials);
    if (problem !== undefined) {
      return { testId, trial, traceId, runDir, status: "error", errorMessage: problem };
    }
    // Staged under the job's label, so a test's trials never share a path.
    const stagingDir = path.join(stagingRoot, jobLabel(job, trials));
    onStarted?.(agentRunPaths(stagingDir).statelogPath);
    // A fold that refuses the agent's output (say, a statelog holding two
    // traces) keeps the staging directory, so what the agent wrote can be
    // examined; deleting it would destroy the only evidence.
    let keepStaging = false;
    try {
      const run = await runAgent(
        target,
        test.input,
        {
          runDir: stagingDir,
          traceId,
          config,
          seedFiles: test.files,
          overlayFiles: perRun.overlayFiles,
          seed: defaultSeed,
          pipeOutput,
          timeoutSec: test.timeoutSec,
          setup: setupOf(test),
        },
        { runner: deps.runner },
      );
      if (budget.add(runCostUsd(run.statelogPath)) && progress) {
        console.warn(budget.exceededMessage());
      }
      const fold = {
        test,
        traceId,
        run,
        harness,
        suite: opts.suite,
        snapshots: snapshotsByTest[testId] ?? {},
        flags,
        batch,
        trial,
        storeWorkdir: opts.workdirSnapshot ?? true,
      };
      // Kept unless the agent's own run is placed: a throw from here must not
      // delete what the agent wrote.
      keepStaging = true;
      const recorded = placeOrRecordRefusal(stagingDir, runDir, fold);
      keepStaging = recorded !== run;
      const result: SuiteTestResult = {
        testId,
        trial,
        traceId,
        runDir,
        status: recorded.status,
        errorMessage: recorded.status === "error" ? recorded.errorMessage : undefined,
      };
      // Before the `finally` below removes the staging workdir. Not after
      // an interrupt: a build grader can run for most of an hour, and
      // whoever interrupted is waiting.
      const graded =
        opts.gradeInPlace === true && !stopping()
          ? await gradeInPlace(runDir, recorded, config)
          : undefined;
      return graded === undefined ? result : { ...result, ...graded };
    } finally {
      if (!keepStaging) {
        const deleted = safeDeleteDirectoryWithin(stagingRoot, stagingDir);
        if (!deleted.success && fs.existsSync(stagingDir)) {
          console.warn(`[runSuite] could not remove staging ${stagingDir}: ${deleted.message}`);
        }
        if (trials > 1) removeIfEmpty(path.dirname(stagingDir));
      }
    }
  };

  const jobs = scheduleJobs(opts.inputs, trials, firstTrial);
  let results: SuiteTestResult[] = [];
  try {
    if (parallel === 1) {
      results = await runSequential({
        jobs,
        trials,
        progress,
        pipeOutput: perRun.pipeOutput ?? true,
        shouldStop,
        executeTest,
      });
    } else {
      if (progress) printLiveStatelogPaths(jobs, trials, stagingRoot, groupDir);
      results = await runPool({
        jobs,
        trials,
        parallel,
        progress,
        shouldStop,
        executeTest,
      });
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    removeIfEmpty(stagingRoot);
  }

  return suiteResult({ runDir: groupDir, agentLabel: target.label, results, budget, usageUnknown });
}

/** The options every `run` row of this suite records. `agent` is the target's
 *  label (an agent file path or the command line), so a listing can say which
 *  agent a directory's runs came from. */
function runFlags(
  target: EvalTarget,
  parallel: number,
  trials: number,
  workdirSnapshot: boolean | undefined,
): Record<string, string | number | boolean> {
  return {
    parallel,
    agent: target.label,
    trials,
    // Recorded so `eval grade` can tell this run from one that merely has
    // no workdir, and leave its grades alone.
    ...(workdirSnapshot === false ? { workdirSnapshot: false } : {}),
    // Read back through `ranWithoutAgentStatelog`.
    ...(target.kind === "commandWithoutStatelog" ? { agentStatelog: false } : {}),
  };
}

/** Refuse the suite when a test's graders need the agent's own statelog, which
 *  this run will not have. */
function refuseUngradableTests(snapshotsByTest: Record<string, TestSnapshots>): void {
  refuseGradersNeedingAgentStatelog(
    Object.entries(snapshotsByTest).map(([testId, snapshots]) => ({
      testId,
      graders: snapshots.module?.needAgentStatelog ?? [],
    })),
    "Nothing was run. Remove these graders, or pick other tests with --test or --tags.",
  );
}

/** Said once, before the first test: which limits can still stop a run. */
function unknownUsageNotice(config: AgencyConfig): string {
  const seconds = limitsFromConfig(config).wallClock / MS_PER_SECOND;
  return (
    "--no-agent-statelog: LLM calls and cost are unknown, so eval.limits.maxCostUsd and " +
    `maxBatchCostUsd cannot stop these runs. Only the time limit applies: ${seconds}s, ` +
    "or a test's own timeoutSec."
  );
}

/** A suite may come from someone else, and its inputs must not turn on the
 *  agent's options unnoticed. A warning, because only the command knows how
 *  it reads its arguments. */
function warnAboutOptionInputs(target: EvalTarget, tests: Test[]): void {
  if (target.kind === "file") {
    return;
  }
  const testIds = inputsReadAsOptions(target.tokens, tests);
  if (testIds.length > 0) {
    console.warn(
      `These tests have an input that starts with "-", which the command may read as an option: ` +
        `${testIds.join(", ")}. If the command supports it, write -- before {input}.`,
    );
  }
}

/** Grade a finished run in the workdir its agent used, with the graders its
 *  run directory stored. A run whose agent never started is graded as
 *  `eval grade` grades it: 0, with no graders run. A grading failure is
 *  reported and the run is kept, ungraded. */
async function gradeInPlace(
  runDir: string,
  run: AgentRun,
  config: AgencyConfig,
): Promise<Pick<SuiteTestResult, "grading" | "judgeCostUsd"> | undefined> {
  try {
    const graded = await gradeSuite(runDir, { kind: "snapshot" }, config, {
      workdirOverride: run.workdir,
    });
    return { grading: graded.grading, judgeCostUsd: graded.judgeCostUsd };
  } catch (err) {
    // Interrupted while grading: nothing was recorded, and that is not news.
    if (err instanceof GradingInterrupted) {
      return undefined;
    }
    console.warn(
      `[runSuite] could not grade ${runDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

function suiteResult(args: {
  runDir: string;
  agentLabel: string;
  results: SuiteTestResult[];
  budget: BatchBudget;
  usageUnknown: boolean;
}): SuiteRunResult {
  const { results } = args;
  return {
    runDir: args.runDir,
    agentLabel: args.agentLabel,
    tests: results,
    okCount: results.filter((result) => result.status === "success").length,
    errorCount: results.filter((result) => result.status === "error").length,
    costUsd: args.budget.spentUsd(),
    ...(args.usageUnknown ? { usageUnknown: true } : {}),
    batchCostCapExceeded: args.budget.exhausted(),
  };
}

/** A test's setup command, as runAgent takes it. */
function setupOf(test: Test): RunAgentOptions["setup"] {
  return test.setup === undefined
    ? undefined
    : { command: test.setup, testDir: test.dir, timeoutSec: SETUP_TIMEOUT_SEC };
}

/** A fold that refused the agent's output (say, a statelog holding two
 *  traces). */
class FoldRefused extends Error {}

type Fold = Omit<Parameters<typeof foldIntoRunDirectory>[0], "runDir">;

/** Place the run's directory and return the run it records. When the fold
 *  refuses what the agent wrote, that is an error run with no statelog, so
 *  the test is recorded and the suite goes on. The caller keeps the staging
 *  directory, which holds what the agent wrote. */
function placeOrRecordRefusal(stagingDir: string, runDir: string, fold: Fold): AgentRun {
  try {
    placeRunDirectory(stagingDir, runDir, fold);
    return fold.run;
  } catch (err) {
    if (!(err instanceof FoldRefused)) {
      throw err;
    }
    const refused: AgentRun = {
      ...fold.run,
      status: "error",
      errorMessage: err.message,
      statelogPath: null,
    };
    placeRunDirectory(stagingDir, runDir, { ...fold, run: refused });
    return refused;
  }
}

/** The trace ids a statelog holds, or none when it cannot be read: the
 *  refusal is reported either way, without the hint. */
function traceIdsIn(statelogPath: string | null): string[] {
  if (statelogPath === null) {
    return [];
  }
  try {
    return readTraces(statelogPath).traces.map((trace) => trace.traceId);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    console.warn(`[runSuite] could not read ${statelogPath}: ${why}`);
    return [];
  }
}

/** What to add to a refusal when the statelog holds no trace under the id
 *  the harness set, or "" when it holds one. */
function foreignTraceHint(fold: Fold): string {
  const ids = traceIdsIn(fold.run.statelogPath);
  if (ids.length === 0 || ids.includes(fold.traceId)) {
    return "";
  }
  return (
    ` The harness set trace id ${fold.traceId}, and the statelog holds ${ids.join(", ")}. ` +
    "The usual cause is an agent that passes its own trace id instead of inheriting AGENCY_TRACE_ID."
  );
}

/** Assemble a finished run's directory beside its staging directory, then
 *  rename it into place, so a run directory appears whole or not at all. */
function placeRunDirectory(stagingDir: string, runDir: string, fold: Fold): void {
  const assembled = `${stagingDir}.rundir`;
  fs.rmSync(assembled, { recursive: true, force: true });
  try {
    foldIntoRunDirectory({ ...fold, runDir: assembled });
  } catch (err) {
    throw new FoldRefused(
      `${err instanceof Error ? err.message : String(err)}${foreignTraceHint(fold)} The agent's files are kept at ${stagingDir} for diagnosis.`,
    );
  }
  // With trials, the test's directory is the parent of its runs.
  fs.mkdirSync(path.dirname(runDir), { recursive: true });
  fs.renameSync(assembled, runDir);
}

/** The batch id every run row of this invocation carries. A new one is the
 *  group's name, the readable part, and a suffix that keeps two groups that
 *  share a name (`team-a/nightly`, `team-b/nightly`) from merging once
 *  their rows sit side by side in a grade or on statelog. */
function batchIdOf(given: string | undefined, groupDir: string): string {
  if (given === undefined) {
    return `${path.basename(groupDir)}-${nanoid(8)}`;
  }
  if (given === "") {
    throw new Error("batch must not be empty");
  }
  return given;
}

/** The number the first (and, with `trialNumber`, only) trial is recorded
 *  under: 1 unless the caller named one. */
function trialNumberOf(given: number | undefined, trials: number): number {
  if (given === undefined) {
    return 1;
  }
  if (!Number.isInteger(given) || given < 1) {
    throw new Error("trial number must be a positive integer");
  }
  if (trials > 1) {
    throw new Error("--trial-number runs one trial; it cannot be combined with --trials");
  }
  return given;
}

/** The trial count a caller asked for: 1 when unspecified, else a finite
 *  positive integer. The CLI parses its flag, but `runSuite` is an API. */
function trialCount(value: number | undefined): number {
  const count = value ?? 1;
  if (!Number.isFinite(count) || !Number.isInteger(count) || count < 1) {
    throw new Error("trials must be a positive integer");
  }
  return count;
}

/** Trial-major order (`a/1, b/1, a/2, b/2`): an interrupted suite leaves
 *  whole trials behind rather than one test's every repetition. */
function scheduleJobs(tests: Test[], trials: number, firstTrial: number): RunJob[] {
  const jobs: RunJob[] = [];
  for (let trial = firstTrial; trial < firstTrial + trials; trial += 1) {
    for (const test of tests) {
      jobs.push({ test, trial });
    }
  }
  return jobs;
}

/** What progress output and the status board call a job: the test id, with
 *  its trial index when the suite runs more than one. */
function jobLabel(job: RunJob, trials: number): string {
  const testId = job.test.id ?? "";
  return trials === 1 ? testId : `${testId}/${job.trial}`;
}

/** One trial keeps the flat `<group>/<testId>/`; more nest `<trial>/` under it. */
function runDirFor(testDir: string, trial: number, trials: number): string {
  return trials === 1 ? testDir : path.join(testDir, String(trial));
}

/** A test's snapshot plus where its module came from: its own spec, or the
 *  `eval.graders` config fallback. The origin is recorded on the run row so
 *  grading can honor `--goal`, which sets configured modules aside but never
 *  a test's own. */
type TestGraders = GradersSnapshot & { origin: "test" | "config" };

/** What a run directory keeps for grading later: the grading module, the
 *  harness pairs, and the grader-only files. */
type TestSnapshots = {
  module?: TestGraders;
  harness?: HarnessSnapshot;
  graderFiles?: GraderFilesSnapshot;
};

/** Each test's own grading module, bundled once per distinct module, plus
 *  its discovered harness pairs, preflighted and read now. Tests with
 *  neither get nothing: the bundled goal judge needs none. A broken module
 *  or harness fails here, before any agent runs. */
async function snapshotGraders(tests: Test[]): Promise<Record<string, TestSnapshots>> {
  const byModule: Record<string, Promise<GradersSnapshot>> = Object.create(null);
  const byTest: Record<string, TestSnapshots> = Object.create(null);
  for (const test of tests) {
    if (test.id === undefined) continue;
    const snapshots: TestSnapshots = {};
    const modulePath = test.graders;
    if (modulePath !== undefined) {
      byModule[modulePath] ??= graderSourceForPath(modulePath).snapshot(modulePath);
      snapshots.module = { ...(await byModule[modulePath]), origin: "test" };
    }
    if (test.agencyTests !== undefined && test.agencyTests.length > 0) {
      snapshots.harness = snapshotHarness(
        test.agencyTests,
        test.harnessMaxCost,
        test.harnessMustPass,
      );
    }
    if (test.graderFiles !== undefined) {
      snapshots.graderFiles = snapshotGraderFiles(test.graderFiles);
    }
    byTest[test.id] = snapshots;
  }
  return byTest;
}

/** Assemble one finished run's directory: its trace, its workdir, the agent's
 *  code, and the `run` row. A run that never wrote a statelog still gets its
 *  `run` row (keyed by the trace id the harness minted) and an empty
 *  `statelog.jsonl`, so a failure is recorded rather than lost and the
 *  directory is still a run directory; it gets no workdir, because a workdir
 *  needs a trace to hang off. */
function foldIntoRunDirectory(args: {
  runDir: string;
  test: Test;
  traceId: string;
  run: AgentRun;
  harness: { kind: "harness"; id: string };
  suite: SuiteIdentity | undefined;
  snapshots: TestSnapshots;
  flags: Record<string, string | number | boolean>;
  batch: string;
  trial: number;
  /** False leaves the workdir out of the run directory. */
  storeWorkdir: boolean;
}): void {
  const { run } = args;
  const graders = args.snapshots.module;
  const harness = args.snapshots.harness;
  const graderFiles = args.snapshots.graderFiles;
  fs.mkdirSync(args.runDir, { recursive: true });
  const staged = run.statelogPath === null ? [] : readTraces(run.statelogPath).traces;
  if (staged.length === 0) fs.writeFileSync(path.join(args.runDir, "statelog.jsonl"), "");
  const trace = staged.find((entry) => entry.traceId === args.traceId);
  const traceRecorded = trace !== undefined;
  // Attach the seeded code only when the trace itself recorded that closure
  // (a child running an older runtime records none); the code tree must
  // never contradict the trace.
  const codeEntry =
    trace !== undefined &&
    run.seededAgentEntry !== null &&
    recordedClosureHashes([trace]).includes(computeCodeIdentity(run.seededAgentEntry).closureHash)
      ? run.seededAgentEntry
      : undefined;
  recordCompletedRun({
    dir: args.runDir,
    stagedStatelogFile: run.statelogPath === null ? undefined : run.statelogPath,
    codeEntry,
    workdir:
      args.storeWorkdir && traceRecorded && fs.existsSync(run.workdir)
        ? { sourceDir: run.workdir }
        : undefined,
    gradersFiles: [
      ...(graders?.files ?? []),
      ...(harness?.files ?? []),
      ...(graderFiles?.files ?? []),
    ],
    run: {
      traceId: args.traceId,
      annotator: args.harness,
      payload: {
        kind: "run",
        // JSON round trip: the loader leaves optional fields as `undefined`,
        // which is not a JSON value; on disk they are simply absent.
        test: JSON.parse(JSON.stringify(args.test)),
        suite: args.suite ?? null,
        ...(graders === undefined ? {} : { graders: gradersIdentityOf(graders) }),
        ...(harness === undefined ? {} : { harness: harness.records }),
        ...(graderFiles === undefined ? {} : { graderFiles: graderFiles.dirName }),
        ended: endedFrom(run),
        flags: args.flags,
        batch: args.batch,
        trial: args.trial,
        ...(run.status === "error" ? { error: run.errorMessage } : {}),
      },
    },
  });
}

/** How the harness saw the run end. Only the harness knows it killed a run
 *  at the wall clock or the cost cap; the runner's message says which. A
 *  failed setup is void: the agent never started, so the run says nothing
 *  about it. */
function endedFrom(run: AgentRun): RunOutcome {
  if (run.status === "success") return "ok";
  if (run.setupFailed) {
    return "void";
  }
  const message = run.errorMessage;
  if (/wall clock/i.test(message)) return "timeout";
  if (/cost cap/i.test(message)) return "cost-cap";
  if (/SIGINT|interrupted/i.test(message)) return "killed";
  return "error";
}

/**
 * Parallel scheduling: a pool of workers pulls inputs in order. Agent output
 * is never piped (n interleaved streams are noise — `eval logs <dir> -f` is
 * the drill-down); a status board shows each test's state, elapsed time, and
 * cost so far (tailed from its live statelog every second). An errored test
 * never stops the others (it is a `run` row that grades 0); an interrupt or
 * an exhausted batch budget stops SCHEDULING and in-flight runs settle
 * normally (on interrupt their forwarded SIGINT kills their trees and they
 * come back as error results). Results keep input order.
 */
async function runPool(args: {
  jobs: RunJob[];
  trials: number;
  parallel: number;
  progress: boolean;
  shouldStop: () => boolean;
  executeTest: (
    job: RunJob,
    pipeOutput: boolean,
    onStarted?: (statelogPath: string) => void,
  ) => Promise<SuiteTestResult>;
}): Promise<SuiteTestResult[]> {
  const board = args.progress
    ? startStatusBoard(args.jobs.map((job) => jobLabel(job, args.trials)))
    : { update: () => {}, stop: () => {} };
  const slots: (SuiteTestResult | undefined)[] = new Array(args.jobs.length);
  const costTails: (() => number)[] = [];
  let nextIndex = 0;

  const costPoll = setInterval(() => {
    for (const poll of costTails) poll();
  }, 1_000);

  const worker = async (): Promise<void> => {
    for (;;) {
      if (args.shouldStop()) return;
      const index = nextIndex++;
      if (index >= args.jobs.length) return;
      const job = args.jobs[index];
      const id = jobLabel(job, args.trials);
      board.update(id, { status: "running", startedAt: Date.now() });

      const outcome = await args.executeTest(job, false, (statelogPath) => {
        // Tail this run's statelog for the board's cost column, from run
        // start; the tail stays registered afterwards so the final cost
        // sticks.
        const tailer = makeStatelogCostTailer(statelogPath);
        costTails.push(() => {
          const total = tailer.poll();
          board.update(id, { costUsd: total });
          return total;
        });
      });
      slots[index] = outcome;
      board.update(id, {
        status: outcome.status === "error" ? "error" : "done",
        endedAt: Date.now(),
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: args.parallel }, () => worker()));
  } finally {
    for (const poll of costTails) poll();
    clearInterval(costPoll);
    board.stop();
  }
  return slots.filter((entry): entry is SuiteTestResult => entry !== undefined);
}

/**
 * Sequential scheduling: one test at a time with piped agent output, a
 * heartbeat on stderr so an agent quietly inside one long LLM call does not
 * read as a hang, and the live statelog path announced as each test starts.
 */
async function runSequential(args: {
  jobs: RunJob[];
  trials: number;
  progress: boolean;
  pipeOutput: boolean;
  shouldStop: () => boolean;
  executeTest: (
    job: RunJob,
    pipeOutput: boolean,
    onStarted?: (statelogPath: string) => void,
  ) => Promise<SuiteTestResult>;
}): Promise<SuiteTestResult[]> {
  const results: SuiteTestResult[] = [];
  for (const job of args.jobs) {
    const startedAt = Date.now();
    const label = ttyColor.green(jobLabel(job, args.trials));
    const ticker = args.progress
      ? setInterval(() => {
          console.error(`[${label}] running… ${formatElapsed(Date.now() - startedAt)}`);
        }, 15_000)
      : undefined;
    let outcome: SuiteTestResult;
    try {
      outcome = await args.executeTest(
        job,
        args.pipeOutput,
        liveStatelogAnnouncer(args.progress, label),
      );
    } finally {
      if (ticker !== undefined) clearInterval(ticker);
    }
    if (args.progress) {
      const status = outcome.status === "error" ? ttyColor.red("error") : outcome.status;
      console.error(`[${label}] ${status} in ${formatElapsed(Date.now() - startedAt)}`);
    }
    results.push(outcome);
    if (args.shouldStop()) break;
  }
  return results;
}

/** The only address a watcher can follow while a run is still in staging,
 *  announced the moment the test starts (sequential mode). */
function liveStatelogAnnouncer(
  progress: boolean,
  label: string,
): ((statelogPath: string) => void) | undefined {
  if (!progress) return undefined;
  return (statelogPath) => console.error(`[${label}] live statelog: ${statelogPath}`);
}

/** Before the status board takes the screen: each test’s live statelog
 *  address, so a watcher can follow a run while it is still in staging. The
 *  paths are deterministic, so they can all be printed up front. */
function printLiveStatelogPaths(
  jobs: RunJob[],
  trials: number,
  stagingRoot: string,
  groupDir: string,
): void {
  for (const job of jobs) {
    const testId = job.test.id ?? "";
    // An invalid id never stages (executeTest errors first), so a path
    // built from it would point somewhere no run will ever live.
    if (testIdProblem(testId, groupDir, path.join(groupDir, testId)) !== undefined) continue;
    const label = jobLabel(job, trials);
    const statelogPath = agentRunPaths(path.join(stagingRoot, label)).statelogPath;
    console.error(`[${ttyColor.green(label)}] live statelog: ${statelogPath}`);
  }
}

/** Why a job cannot be written where it would go: a bad test id, a flat run
 *  from an earlier single-trial suite where `<trial>/` directories would now
 *  be hidden (discovery takes the parent as the run), or a run directory that
 *  already exists (someone's data; resume is deliberately not here). */
function runDirProblem(
  testId: string,
  groupDir: string,
  testDir: string,
  runDir: string,
  trials: number,
): string | undefined {
  const idProblem = testIdProblem(testId, groupDir, testDir);
  if (idProblem !== undefined) {
    return idProblem;
  }
  if (trials > 1 && isRunDirectory(testDir)) {
    return `${testDir} is already a run directory (a single-trial run); use another --out`;
  }
  if (fs.existsSync(runDir)) {
    return `run directory already exists: ${runDir}`;
  }
  return undefined;
}

/** A test id is a directory name under the group: it must be non-empty and
 *  resolve to a direct child (no separators, no `..`, not `.staging`). Suite
 *  loaders already restrict ids, but `runSuite` is also called directly. */
function testIdProblem(testId: string, groupDir: string, testDir: string): string | undefined {
  if (testId === "") return "test has no id; a run directory needs a name";
  if (path.dirname(path.resolve(testDir)) !== groupDir || path.basename(testDir) !== testId) {
    return `test id "${testId}" is not a valid directory name under ${groupDir}`;
  }
  if (testId === ".staging") return `test id ".staging" is reserved`;
  return undefined;
}

/** Default group directory name: local-time timestamp then a short random
 *  suffix, so runs/ lists in creation order. An explicit --out is resolved to
 *  an absolute path and used as the group directory. */
function defaultGroupName(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${nanoid(6)}`;
}

/** The staging root is shared by concurrent suites writing one group; only
 *  the last one out removes it. */
function removeIfEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // not empty, or already gone — either is fine
  }
}
