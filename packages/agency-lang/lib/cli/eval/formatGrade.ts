import type { BatchStatistics, TestStatistics } from "@/eval/batchStatistics.js";
import { formatScore, formatUsd } from "@/eval/grading/gradeBreakdown.js";
import { ttyColor } from "@/utils/termcolors.js";

import type { EvalGradeResult } from "./grade.js";

const GRADER_COLUMN_WIDTH = 12;

type GradedRun = EvalGradeResult["runs"][number];
type GradedInput = GradedRun["grading"]["perInput"][number];
type Grade = GradedInput["grades"][number];

/**
 * `eval grade` output: one block per run, the test id and its score on the
 * first line, then one line per grader with that grader's score, then the
 * mean over the group. The score is the weighted mean of the graders' scores,
 * zeroed when a must-pass grader fails or the run did not finish. A batch
 * that ran several trials adds a block of per-test `mean ± SE` lines and its
 * accuracy; several such batches are each headed by their batch id.
 */
export function formatGradeResult(result: EvalGradeResult): string[] {
  return [
    ...result.runs.flatMap(formatRun),
    ...formatGroupSummary(result),
    ...result.batches.flatMap((batch) => formatBatch(batch, result.batches.length > 1)),
    ...result.incompleteBatches.map(
      (entry) =>
        `${ttyColor.bold(`batch ${entry.batch ?? "(none)"}`)} has no statistics: ${entry.reason}`,
    ),
    ...formatNotGraded(result.notGraded),
  ];
}

/** The runs that got no grades, last, so the reason for a failing exit code
 *  is the end of the report. */
function formatNotGraded(notGraded: EvalGradeResult["notGraded"]): string[] {
  if (notGraded.length === 0) {
    return [];
  }
  return [
    ttyColor.red(`not graded: ${notGraded.length} ${plural(notGraded.length, "run")}`),
    ...notGraded.flatMap((run) => [`  ${run.dir}`, `      ${run.reason}`]),
  ];
}

function formatBatch(batch: BatchStatistics, headed: boolean): string[] {
  const heading = headed ? [ttyColor.bold(`batch ${batch.batch ?? "(none)"}`)] : [];
  const accuracy = batch.accuracy === null ? "no scores" : formatScore(batch.accuracy);
  return [
    ...heading,
    ...batch.tests.map(formatTestStatistics),
    `accuracy ${withStandardError(accuracy, batch.standardError)} over ` +
      `${batch.tests.length} ${plural(batch.tests.length, "test")} × ${batch.trials} trials, ` +
      (batch.usageUnknown === true ? "cost unknown" : `$${batch.totalCostUsd.toFixed(2)}`),
  ];
}

function formatTestStatistics(test: TestStatistics): string {
  const mean = test.mean === null ? "no scores" : formatScore(test.mean);
  const cost = test.usageUnknown === true ? "cost unknown" : `$${test.meanCostUsd.toFixed(2)} each`;
  return (
    `${ttyColor.green(test.testId)}  score ${withStandardError(mean, test.standardError)} ` +
    `(${test.trials} trials, ${cost})`
  );
}

function withStandardError(value: string, standardError: number | null): string {
  return standardError === null ? value : `${value} ± ${formatScore(standardError)}`;
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

function formatRun(run: GradedRun): string[] {
  return run.grading.perInput.flatMap(formatInput);
}

function formatInput(input: GradedInput): string[] {
  return [
    `${ttyColor.green(input.inputId)}  score ${formatScore(input.objective)}`,
    ...(input.description === undefined ? [] : [`  ${ttyColor.dim(input.description)}`]),
    ...input.grades.flatMap(formatGrade),
    ...formatUngradedReason(input.ungradedReason),
  ];
}

function formatGrade(grade: Grade): string[] {
  const line = `  ${grade.grader.padEnd(GRADER_COLUMN_WIDTH)} ${formatGradeValue(grade)}`;
  const feedback =
    grade.feedback === undefined || grade.feedback === "" ? [] : [`      ${grade.feedback}`];
  const points = (grade.points ?? []).map(
    (point) => `      ${point.pass ? ttyColor.green("✓") : ttyColor.red("✗")} ${point.point}`,
  );
  return [line, ...feedback, ...points];
}

function formatGradeValue(grade: Grade): string {
  if (grade.kind === "scalar") {
    return grade.value.toFixed(3);
  }
  return grade.pass ? "pass" : "fail";
}

function formatUngradedReason(reason: string | undefined): string[] {
  if (reason === undefined) {
    return [];
  }
  return [`  ${ttyColor.red(`not graded — ${reason}`)}`];
}

function formatGroupSummary(result: EvalGradeResult): string[] {
  // Judge calls cost money; deterministic graders are free and get no line.
  const cost = result.judgeCostUsd > 0 ? [`grading cost: ${formatUsd(result.judgeCostUsd)}`] : [];
  if (result.runs.length > 1) {
    return [`mean ${formatScore(result.mean)} over ${result.runs.length} runs`, ...cost];
  }
  return cost;
}
