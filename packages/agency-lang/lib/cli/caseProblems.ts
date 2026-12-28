/**
 * The checks `agency test` makes on one case after its run: the expected
 * error, or the expected output. Each function prints what it found and
 * returns the failures for the `--json` report. No failures means that part
 * of the case passed.
 */
import { color } from "@/utils/termcolors.js";
import type { ExpectedResult, FullTestCase } from "../testFormat/schema.js";
import { exactVerdict } from "../testFormat/verdict.js";
import { describeStop, judgeExpectedError } from "./expectedError.js";
import type { NodeCallEnding } from "./nodeCall.js";
import { executeJudgeAsync } from "./util.js";

export type Logger = (msg: string, stream?: "stdout" | "stderr") => void;

export type Criteria = NonNullable<FullTestCase["evaluationCriteria"]>[number];

/** What a child process printed. */
export type ChildOutput = { stdout?: string; stderr?: string };

export function logChildOutput(child: ChildOutput, log: Logger): void {
  if (child.stdout) {
    log(child.stdout.trimEnd());
  }
  if (child.stderr) {
    log(child.stderr.trimEnd(), "stderr");
  }
}

export function errorProblems(expected: string, ending: NodeCallEnding, log: Logger): string[] {
  const verdict = judgeExpectedError(expected, ending);
  if (verdict.ok) {
    log(color.green("  ✓ Failed with the expected error"));
    return [];
  }
  log(color.red(`  ✗ ${verdict.reason}`));
  return [verdict.reason];
}

export async function outputProblems(
  expected: Extract<ExpectedResult, { kind: "output" }>,
  ending: NodeCallEnding,
  sourceFilePath: string,
  log: Logger,
): Promise<string[]> {
  if (ending.ended === "stopped") {
    // There is no output to compare. Say what stopped the call.
    const problem = describeStop(ending.by, ending.error);
    log(color.red(`  ✗ ${problem}`));
    return [problem];
  }
  const data = ending.result.data;
  const problems: string[] = [];
  for (const criterion of expected.criteria) {
    const problem =
      criterion.type === "exact"
        ? exactProblem(data, expected.output, log)
        : await judgeProblem(data, expected.output, criterion, sourceFilePath, log);
    if (problem !== null) {
      problems.push(problem);
    }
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
  // The same diff without terminal colors, for the `--json` report.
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
