import * as fs from "fs";

import type { AgencyConfig } from "@/config/config.js";
import {
  batchStatisticsByBatchTolerant,
  type BatchStatistics,
  type IncompleteBatch,
} from "@/eval/batchStatistics.js";
import { gradeSuite } from "@/eval/grading/gradeSuite.js";
import type { EvalRunGrading, SuiteTestResult, Test } from "@/eval/runTypes.js";
import { findRunDirectories, uniqueRunDirectories } from "@/runDirectory/findRuns.js";
import { summarizeRunDirectory, testIdOf } from "@/runDirectory/list.js";
import {
  ranWithoutAgentStatelog,
  readAnnotations,
  type Annotation,
} from "@/runDirectory/annotations.js";
import { readRunDirectory, runDirPaths } from "@/runDirectory/runDir.js";

import {
  AgentStatelogNeeded,
  gradersNeedingAgentStatelog,
  refuseGradersNeedingAgentStatelog,
  type TestGradersNeed,
} from "@/eval/grading/agentStatelog.js";
import { makeGraderModuleCache, type GraderSource } from "@/eval/grading/gradeRun.js";

import { mapInParallel } from "@/utils/parallelMap.js";

import { formatUsd } from "@/eval/grading/gradeBreakdown.js";

import { formatGradeResult } from "./formatGrade.js";
import { loadSuite } from "./run.js";

export type EvalGradeOptions = {
  /** Grade with each test's CURRENT graders from this suite (a file, a
   *  directory, or a git source), matched to runs by test id, instead of the
   *  copy each run directory stored. Improve a grader, re-score old runs. */
  suite?: string;
  /** Judge every trace against this goal with the bundled goal judge (a test's
   *  own recorded goal still wins). Not combined with `suite`: the suite's
   *  graders bring their own criteria, and `--goal` names the criterion. */
  goal?: string;
  /** Also write the grading summary here, as JSON. */
  out?: string;
  /** Grade up to this many run directories at once (default 1). Judge calls
   *  are LLM calls, so a big group grades much faster in parallel. */
  parallel?: number;
  /** Called once per graded run directory, in completion order — the CLI's
   *  progress line. Omitted (tests, programmatic use) = silent. */
  progress?: (message: string) => void;
  config?: AgencyConfig;
};

/** The per-batch trial statistics over the graded directories, read back
 *  after grading so the effective scores are the ones just written. A
 *  directory that is not a run (no trace, no run row) contributes nothing;
 *  batches of one trial are left out, the run blocks already say it all. */
function trialBatches(runDirs: readonly string[]): {
  batches: BatchStatistics[];
  incompleteBatches: IncompleteBatch[];
} {
  const summaries = runDirs.flatMap((dir) => {
    const summary = summarizeRunDirectory(
      readRunDirectory(dir, { reportWarning: (message) => console.warn(message) }),
    );
    return summary === null ? [] : [summary];
  });
  const { batches, incomplete } = batchStatisticsByBatchTolerant(summaries);
  return { batches: batches.filter((batch) => batch.trials > 1), incompleteBatches: incomplete };
}

/** A run directory this pass recorded no grades for, and why. */
export type RunNotGraded = { dir: string; reason: string };

type GradedRun = { dir: string; grading: EvalRunGrading; judgeCostUsd: number };

/** One graded run directory and the mean over them all. */
export type EvalGradeResult = {
  runs: { dir: string; grading: EvalRunGrading }[];
  /** The runs this pass could not grade: a grader read a field that is
   *  unknown for a run made with `--no-agent-statelog`. They are in none of
   *  the numbers below. */
  notGraded: RunNotGraded[];
  /** Mean objective over the runs graded; 0 when none was. */
  mean: number;
  /** Total LLM spend of this pass's judge calls, in USD. */
  judgeCostUsd: number;
  /** Every run passed its gates. */
  gatesPassed: boolean;
  /** Trial statistics for each selected batch that ran more than one trial,
   *  in the order the batches were met. Unrelated batches never merge. */
  batches: BatchStatistics[];
  /** Batches with no statistics — an uneven trial grid, say — and why. Their
   *  runs are still graded above; only the batch-level numbers are missing. */
  incompleteBatches: IncompleteBatch[];
};

/** The command's own preconditions, checked before anything loads: the two
 *  ways of saying "judge against this" are exclusive, and the targets must
 *  hold run directories (a bare statelog copied into a folder is the common
 *  miss). Returns canonical run directories to grade, duplicates removed by
 *  physical identity: `eval grade runs/suite runs/suite/a` grades `a` once. */
export function validateGradeTarget(targets: string[], opts: EvalGradeOptions): string[] {
  if (opts.suite !== undefined && opts.goal !== undefined) {
    throw new Error(
      "Provide only one of --suite or --goal: the suite's graders carry their own criteria " +
        "(give LlmJudge a goal in a test's graders.ts instead).",
    );
  }
  return uniqueRunDirectories(findRunDirectories(targets));
}

/** Where `eval grade` takes each run's graders from: the suite named by
 *  `--suite`, else the copy the run directory stored. */
export function graderSourceFor(opts: EvalGradeOptions, config: AgencyConfig): GraderSource {
  if (opts.suite === undefined) {
    return { kind: "snapshot" };
  }
  const loaded = loadSuite({
    selection: "suite",
    source: opts.suite,
    cacheRoot: config.eval?.sourceCacheRoot,
  });
  return { kind: "suite", tests: loaded.tests };
}

/**
 * Score run directories, or every run directory in groups. Never re-executes
 * the agent. Each run gets its own grading pass, appended to ITS
 * `annotations.jsonl` — a re-grade sits beside the earlier ones, never over
 * them.
 */
export async function evalGrade(
  targets: string[],
  opts: EvalGradeOptions,
): Promise<EvalGradeResult> {
  const config = opts.config ?? {};
  const runDirs = gradableRunDirs(validateGradeTarget(targets, opts));
  const graders = graderSourceFor(opts, config);
  if (graders.kind === "suite") {
    await refuseUnknownUsage(runDirs, graders.tests, config);
  }

  // Each directory is one gradeSuite call (its own grading pass id and its
  // own judge-cost meter); mapInParallel keeps the report in walk order.
  let doneCount = 0;
  const gradeOne = async (dir: string): Promise<GradedRun | RunNotGraded> => {
    const startedAt = Date.now();
    try {
      const { grading, judgeCostUsd } = await gradeSuite(dir, graders, config, {
        defaultGoal: opts.goal,
      });
      doneCount += 1;
      opts.progress?.(
        `graded ${doneCount}/${runDirs.length} ${dir} — objective ${grading.objective.toFixed(3)}` +
          ` (${formatUsd(judgeCostUsd)}, ${Math.round((Date.now() - startedAt) / 1000)}s)`,
      );
      return { dir, grading, judgeCostUsd };
    } catch (error) {
      // A grader read what this one run cannot have. Nothing was recorded for
      // it, and the other runs are still graded, as `eval run --grade` does.
      if (!(error instanceof AgentStatelogNeeded)) {
        throw error;
      }
      doneCount += 1;
      opts.progress?.(`not graded ${doneCount}/${runDirs.length} ${dir}`);
      return { dir, reason: error.message };
    }
  };
  const outcomes = await mapInParallel(runDirs, opts.parallel ?? 1, gradeOne);
  const result = gradeResultOf(
    outcomes.flatMap((outcome) => ("grading" in outcome ? [outcome] : [])),
    outcomes.flatMap((outcome) => ("reason" in outcome ? [outcome] : [])),
  );

  if (opts.out !== undefined) {
    fs.writeFileSync(opts.out, JSON.stringify(result, null, 2));
  }
  return result;
}

/** Before any run is graded: refuse when the suite now gives a run made with
 *  `--no-agent-statelog` a grader that needs what that run cannot have.
 *  `eval run` made the same check on the graders each run stored. */
async function refuseUnknownUsage(
  runDirs: string[],
  tests: Test[],
  config: AgencyConfig,
): Promise<void> {
  const testIds = runDirs.flatMap(testIdsWithUnknownUsage);
  const load = makeGraderModuleCache(config);
  const needs: TestGradersNeed[] = [];
  for (const test of tests) {
    if (test.id === undefined || test.graders === undefined || !testIds.includes(test.id)) {
      continue;
    }
    const graders = gradersNeedingAgentStatelog(await load(test.graders));
    needs.push({ testId: test.id, graders });
  }
  refuseGradersNeedingAgentStatelog(
    needs,
    "Nothing was graded. Remove these graders from the suite, or leave these runs out.",
  );
}

/** The test a run directory records, when its usage is unknown. */
function testIdsWithUnknownUsage(dir: string): string[] {
  return readAnnotations(runDirPaths(dir).annotations, () => {}).flatMap((row) => {
    if (row.kind !== "run" || !ranWithoutAgentStatelog(row)) {
      return [];
    }
    const testId = testIdOf(row);
    return testId === null ? [] : [testId];
  });
}

/** The run directories `eval grade` will grade: all but those made with
 *  `--no-workdir-snapshot`, each of which is named on stderr. An error when
 *  that leaves nothing. */
function gradableRunDirs(runDirs: string[]): string[] {
  const kept: string[] = [];
  for (const dir of runDirs) {
    // Only the annotations: reading the whole run directory parses its
    // statelog, which can be hundreds of megabytes, and grading reads it
    // again anyway.
    const rows = readAnnotations(runDirPaths(dir).annotations, () => {});
    if (!madeWithoutWorkdir(rows)) {
      kept.push(dir);
      continue;
    }
    // Not every such run was graded: one that was interrupted, or whose
    // grading failed, has no grades, and can no longer get any.
    const standing = rows.some((row) => row.kind === "score")
      ? "the grades from `eval run --grade` stand"
      : "it was never graded, and cannot be now";
    console.warn(
      `grading: skipping ${dir}: it was run with --no-workdir-snapshot, so its workdir is gone; ${standing}`,
    );
  }
  if (kept.length === 0) {
    throw new Error(
      "Nothing to grade: every run here was made with --no-workdir-snapshot and cannot be graded again.",
    );
  }
  return kept;
}

/** True for the annotations of a run made with `eval run
 *  --no-workdir-snapshot`. Its workdir was graded where the agent left it and
 *  then removed. Grading it again would fail every grader that reads the
 *  workdir and record those failures as the run's newest grades, over the
 *  real ones. */
function madeWithoutWorkdir(rows: Annotation[]): boolean {
  return rows.some((row) => row.kind === "run" && row.flags.workdirSnapshot === false);
}

/** The report for a set of graded run directories. Shared by `eval grade`
 *  and `eval run --grade`, so the two print the same thing. */
export function gradeResultOf(
  graded: GradedRun[],
  notGraded: RunNotGraded[] = [],
): EvalGradeResult {
  const runs: EvalGradeResult["runs"] = graded.map(({ dir, grading }) => ({ dir, grading }));
  return {
    runs,
    notGraded,
    mean:
      runs.length === 0
        ? 0
        : runs.reduce((sum, run) => sum + run.grading.objective, 0) / runs.length,
    judgeCostUsd: graded.reduce((sum, entry) => sum + entry.judgeCostUsd, 0),
    gatesPassed: runs.every((run) => run.grading.gatesPassed),
    ...trialBatches(runs.map((run) => run.dir)),
  };
}

/** The failed tests whose error `eval run` lists after the suite. Under
 *  `--grade` the report below gives a failed run's error as the reason it
 *  was not graded, so that test is left out here and its error is printed
 *  once. */
export function errorsNotInGradeReport(tests: SuiteTestResult[]): SuiteTestResult[] {
  return tests.filter((test) => test.status === "error" && !gradeReportHasError(test));
}

function gradeReportHasError(test: SuiteTestResult): boolean {
  const error = test.errorMessage;
  if (test.grading === undefined || error === undefined) {
    return false;
  }
  return test.grading.perInput.some((input) => input.ungradedReason?.includes(error) === true);
}

/** The lines `eval run --grade` prints after the suite: the same report
 *  `eval grade` prints, for the tests that were graded. Empty when none was. */
export function inPlaceGradeReport(tests: SuiteTestResult[]): string[] {
  const graded = tests.flatMap((test) =>
    test.grading === undefined
      ? []
      : [{ dir: test.runDir, grading: test.grading, judgeCostUsd: test.judgeCostUsd ?? 0 }],
  );
  if (graded.length === 0) {
    return [];
  }
  // One invocation may hold only part of a batch (`--trial-number`), so a
  // "batch has no statistics" line here would be noise, not news.
  return formatGradeResult({ ...gradeResultOf(graded), incompleteBatches: [] });
}

/** What `agency eval grade` exits with: 1 when a run could not be graded, 2
 *  when every run was graded and one failed a gate, else 0. */
export function gradeExitCode(result: EvalGradeResult): number {
  if (result.notGraded.length > 0) {
    return 1;
  }
  return result.gatesPassed ? 0 : 2;
}

/**
 * The `agency eval grade` action: progress lines on stderr, the report on
 * stdout. Returns the exit code, which the caller sets.
 */
export async function runGradeCommand(paths: string[], opts: EvalGradeOptions): Promise<number> {
  const result = await evalGrade(paths, {
    ...opts,
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  for (const line of formatGradeResult(result)) console.log(line);
  return gradeExitCode(result);
}
