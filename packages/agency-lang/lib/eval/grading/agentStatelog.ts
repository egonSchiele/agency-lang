import type { EvalRecord, Metrics } from "@/eval/types.js";

import type { BaseGrader } from "./baseGrader.js";

/**
 * Keeping scores honest for a run made with `eval run --no-agent-statelog`.
 * The harness wrote that run's statelog, so every count of LLM calls, tool
 * calls, and cost in it is 0 whatever the agent did. A grader that needs one
 * of those is refused before the run, and a `graders.ts` function that reads
 * one anyway stops the grading pass.
 */

/** The names of the graders that need the agent's own statelog. */
export function gradersNeedingAgentStatelog(graders: BaseGrader[]): string[] {
  // Optional call: a grader from an older installed agency-lang lacks it.
  return graders
    .filter((grader) => grader.needsAgentStatelog?.() === true)
    .map((grader) => grader.name());
}

export type TestGradersNeed = { testId: string; graders: string[] };

/** Refuse, naming every test and grader at once, when any grader needs a
 *  statelog the agent does not write. */
export function refuseGradersNeedingAgentStatelog(needs: TestGradersNeed[], hint: string): void {
  const unmet = needs.filter((need) => need.graders.length > 0);
  if (unmet.length === 0) {
    return;
  }
  const lines = unmet.map((need) => `  ${need.testId}: ${need.graders.join(", ")}`);
  throw new Error(
    "These graders count LLM calls, tool calls, or cost, which are unknown for a command run " +
      `with --no-agent-statelog:\n${lines.join("\n")}\n${hint}`,
  );
}

/** Whether each part of the record comes only from the agent's own statelog.
 *  Keyed by the record's fields, so a new field needs a decision here. */
const FROM_AGENT_STATELOG: Record<keyof EvalRecord, boolean> = {
  traceId: false,
  recordVersion: false,
  formatVersion: false,
  durationMs: false,
  startedAtMs: false,
  agentName: false,
  source: false,
  evalValues: false,
  evalOutputs: false,
  threads: true,
  events: true,
  interrupts: true,
  // The agent's own errors, such as a failed tool call, were never logged.
  // The one error here is the harness's, which a grader reads as `error`.
  errors: true,
  incomplete: true,
  // Split by METRICS_FROM_AGENT_STATELOG.
  metrics: false,
  warnings: false,
};

const METRICS_FROM_AGENT_STATELOG: Record<keyof Metrics, boolean> = {
  llmCalls: true,
  toolStarts: true,
  toolEnds: true,
  models: true,
  tokensInTotal: true,
  contextTokensTotal: true,
  tokensOutTotal: true,
  costUsdTotal: true,
  // 0 is right here: a command has no Agency prompt to wait at.
  promptWaitMs: false,
  toolCounts: true,
};

/** A grader read a field that is unknown for this run. `runGrader` lets this
 *  one error through, naming the grader and the test in `message`, so the
 *  pass ends with nothing recorded. */
export class AgentStatelogNeeded extends Error {
  constructor(
    readonly field: string,
    message = `${field} is unknown, because this run was made with --no-agent-statelog`,
  ) {
    super(message);
  }
}

/** The record with every field that is unknown for such a run replaced by one
 *  that throws `AgentStatelogNeeded` when read. */
export function withUnknownsGuarded(record: EvalRecord): EvalRecord {
  const metrics = guarded(record.metrics, METRICS_FROM_AGENT_STATELOG, "record.metrics");
  return guarded({ ...record, metrics }, FROM_AGENT_STATELOG, "record");
}

function guarded<Fields extends object>(
  fields: Fields,
  unknown: Record<keyof Fields, boolean>,
  path: string,
): Fields {
  const copy = { ...fields };
  for (const [name, isUnknown] of Object.entries(unknown)) {
    if (isUnknown) {
      Object.defineProperty(copy, name, {
        enumerable: true,
        get: () => {
          throw new AgentStatelogNeeded(`${path}.${name}`);
        },
      });
    }
  }
  return copy;
}
