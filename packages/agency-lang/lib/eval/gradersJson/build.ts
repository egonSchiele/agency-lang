import { outputTail, runShell } from "@/eval/shellCommand.js";
import type { EvalRecord } from "@/eval/types.js";

import type { BaseGrader } from "../grading/baseGrader.js";
import { grader } from "../grading/functionGrader.js";
import { binary, scalar } from "../grading/grade.js";
import { formatUsd } from "../grading/gradeBreakdown.js";
import { ChecklistJudge } from "../grading/graders/checklistJudge.js";
import { LlmJudge } from "../grading/graders/llmJudge.js";
import type { Grade, GraderOptions } from "../grading/types.js";
import type {
  ChecklistSpec,
  CommandSpec,
  CountSpec,
  GoalSpec,
  GraderSpec,
  GradersJson,
  NumberSpec,
} from "./schema.js";

/** Turn the graders of a `graders.json` into `BaseGrader`s, in file order. */
export function buildGraders(specs: GradersJson): BaseGrader[] {
  return specs.map((spec) => BUILDERS[spec.kind](spec as never));
}

const BUILDERS: {
  [K in GraderSpec["kind"]]: (spec: Extract<GraderSpec, { kind: K }>) => BaseGrader;
} = {
  goal: goalGrader,
  checklist: checklistGrader,
  number: numberGrader,
  count: countGrader,
  command: commandGrader,
};

/** The three fields every kind shares, read in one place. */
function optionsOf(spec: GraderSpec): GraderOptions {
  const options: GraderOptions = { name: spec.name };
  if (spec.weight !== undefined) {
    options.weight = spec.weight;
  }
  if (spec.mustPass !== undefined) {
    options.mustPass = spec.mustPass;
  }
  return options;
}

// --- goal and checklist -----------------------------------------------------

/** The bundled goal judge over the test's output. `passingScore` is the
 *  threshold; the parser requires it on a must-pass goal grader. */
function goalGrader(spec: GoalSpec): BaseGrader {
  const options = optionsOf(spec);
  if (spec.passingScore !== undefined) {
    options.threshold = spec.passingScore;
  }
  return new LlmJudge({ ...options, goal: spec.goal });
}

function checklistGrader(spec: ChecklistSpec): BaseGrader {
  const options = optionsOf(spec);
  return new ChecklistJudge({ ...options, points: spec.points, context: spec.context });
}

// --- number -----------------------------------------------------------------

const MS_PER_SECOND = 1000;
const TOKENS_PER_THOUSAND = 1000;

type Measure = {
  read: (record: EvalRecord) => number;
  describe: (value: number) => string;
  /** False for a measure the harness can take itself. */
  needsAgentStatelog: boolean;
};

/** What each measure reads from the record and how its value is shown. */
const MEASURES: Record<NumberSpec["measure"], Measure> = {
  llmCalls: {
    read: (record) => record.metrics.llmCalls,
    describe: (value) => `${value} LLM calls`,
    needsAgentStatelog: true,
  },
  costUsd: {
    read: (record) => record.metrics.costUsdTotal,
    describe: formatUsd,
    needsAgentStatelog: true,
  },
  agentSeconds: {
    // Time a person spent at a prompt is not the agent's time.
    read: (record) => (record.durationMs - (record.metrics.promptWaitMs ?? 0)) / MS_PER_SECOND,
    describe: (value) => `${Math.round(value)}s`,
    needsAgentStatelog: false,
  },
  tokensIn: {
    read: (record) => record.metrics.tokensInTotal,
    describe: (value) => `${thousands(value)} tokens in`,
    needsAgentStatelog: true,
  },
  tokensOut: {
    read: (record) => record.metrics.tokensOutTotal,
    describe: (value) => `${thousands(value)} tokens out`,
    needsAgentStatelog: true,
  },
};

function thousands(value: number): string {
  return `${Math.round(value / TOKENS_PER_THOUSAND)}k`;
}

/** With `max`, pass or fail. With `full` and `zero`, 1 at `full`, 0 at
 *  `zero`, a straight line between, clamped outside. */
function numberGrader(spec: NumberSpec): BaseGrader {
  const measure = MEASURES[spec.measure];
  return grader(
    ({ record }) => {
      const value = measure.read(record);
      const description = measure.describe(value);
      if (spec.max !== undefined) {
        return binary(value <= spec.max, description);
      }
      const full = spec.full ?? 0;
      const zero = spec.zero ?? 0;
      return scalar(clamp((zero - value) / (zero - full)), description);
    },
    { ...optionsOf(spec), needsAgentStatelog: measure.needsAgentStatelog },
  );
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

// --- count ------------------------------------------------------------------

/** The fields a narrowing can read, built from whichever record row it was. */
type CountRow = { tool?: string; args?: string; message?: string };

/** Which record rows each count selects. */
const COUNTS: Record<CountSpec["count"], (record: EvalRecord) => CountRow[]> = {
  toolCalls: (record) =>
    record.events.flatMap((event) =>
      event.kind === "tool_start" ? [{ tool: event.tool, args: event.argsPreview }] : [],
    ),
  errors: (record) => record.errors.map((error) => ({ message: error.message })),
  llmCalls: (record) => record.events.flatMap((event) => (event.kind === "llm" ? [{}] : [])),
};

/** One end of the range a count must fall in. */
type CountBound = { label: string; holds: boolean };

/** The bounds a spec sets, each with whether `count` is inside it. */
function countBounds(spec: CountSpec, count: number): CountBound[] {
  const bounds: CountBound[] = [];
  if (spec.min !== undefined) {
    bounds.push({ label: `min ${spec.min}`, holds: count >= spec.min });
  }
  if (spec.max !== undefined) {
    bounds.push({ label: `max ${spec.max}`, holds: count <= spec.max });
  }
  return bounds;
}

/** Select the rows, keep the ones the narrowings allow, and compare the
 *  count with `min` and `max`. The feedback names the bound that failed,
 *  or every bound when none did. `repeated` keeps a row only when an
 *  earlier kept row had the same tool and arguments. */
function countGrader(spec: CountSpec): BaseGrader {
  const select = COUNTS[spec.count];
  return grader(
    ({ record }) => {
      const kept = select(record).filter(
        (row) =>
          (spec.tool === undefined || row.tool === spec.tool) &&
          (spec.messageStartsWith === undefined ||
            (row.message ?? "").startsWith(spec.messageStartsWith)),
      );
      const rows = spec.repeated === true ? repeats(kept) : kept;
      const n = rows.length;
      const bounds = countBounds(spec, n);
      const failed = bounds.filter((bound) => !bound.holds);
      const named = failed.length > 0 ? failed : bounds;
      const labels = named.map((bound) => bound.label).join(", ");
      return binary(failed.length === 0, `${n} matching row${n === 1 ? "" : "s"}, ${labels}`);
    },
    { ...optionsOf(spec), needsAgentStatelog: true },
  );
}

function repeats(rows: CountRow[]): CountRow[] {
  return rows.filter((row, index) =>
    rows.slice(0, index).some((earlier) => earlier.tool === row.tool && earlier.args === row.args),
  );
}

// --- command ----------------------------------------------------------------

const DEFAULT_COMMAND_TIMEOUT_SEC = 600;

/** The environment variable a command reads the test's grader-only files
 *  through. Those files are stored apart from the agent's workdir. */
const GRADER_FILES_ENV = "AGENCY_GRADER_FILES";

/** Run a shell command in the agent's working directory. Exit 0 passes.
 *  stdin is closed so a command that reads it sees end of file. At the
 *  timeout the command and everything it started are killed outright, since
 *  a command may ignore a polite signal. Feedback is the end of the output,
 *  where a failing build or test prints its error. */
function commandGrader(spec: CommandSpec): BaseGrader {
  const timeoutSec = spec.timeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC;
  return grader(
    ({ workdir, graderFiles }) => runCommand(spec.command, workdir, graderFiles, timeoutSec),
    // A command builds, tests or writes in the workdir. Two at once collide.
    { ...optionsOf(spec), needsWorkdirToItself: true },
  );
}

async function runCommand(
  command: string,
  workdir: string,
  graderFiles: string,
  timeoutSec: number,
): Promise<Grade> {
  if (workdir === "") {
    return binary(false, "no working directory was captured");
  }
  const result = await runShell(command, {
    cwd: workdir,
    env: { ...process.env, [GRADER_FILES_ENV]: graderFiles },
    timeoutMs: Math.ceil(timeoutSec * MS_PER_SECOND),
  });
  if (result.timedOut) {
    return binary(false, `timed out after ${timeoutSec}s`);
  }
  if (result.interrupted) {
    return binary(false, "interrupted");
  }
  return binary(result.status === 0, outputTail(result.output));
}
