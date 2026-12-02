// traceSummaries.ts
// One record per trace, for the trace picker. Pure over the forest.
import { userMessageOf } from "../statelog/wireAccessors.js";
import { buildTreeIndex, walkNodes } from "./forest.js";
import { classifyTool, toolEvidence, type ToolStatus } from "./story.js";
import { roundsOf } from "./timeline/rounds.js";
import { traceTimes } from "./timeline/turns.js";
import type { EventEnvelope, TreeNode } from "./types.js";

export type TraceSummary = {
  traceId: string;
  startedAt: number | undefined;
  /** Working time: the waits for the person between turns are left out. */
  durationMs: number | undefined;
  rounds: number;
  tokens: number;
  costUsd: number;
  ask: string | undefined;
  annotation: string | undefined;
  hasError: boolean;
  agentName: string | undefined;
  /** The last title `setTraceTitle` logged. */
  title: string | undefined;
  /** The earliest `turnStart` message: what the model got for the first
   *  message a person sent. */
  firstMessage: string | undefined;
} & ToolCounts;

/** How the trace's tool calls ended. A call awaiting approval or completed
 *  is in `toolCalls` only. */
export type ToolCounts = {
  toolCalls: number;
  toolsFailed: number;
  toolsRejected: number;
  toolsUnfinished: number;
  /** `error` events no failed tool call accounts for, such as a run that
   *  crashed. A failed tool call always logs an error inside its own span,
   *  and that one is in `toolsFailed`; an error inside a tool that went on
   *  to complete is counted here, so a trace with `hasError` always has
   *  `otherErrors` or `toolsFailed` above zero. */
  otherErrors: number;
};

export type ToolTrouble = {
  status: ToolStatus;
  field: "toolsFailed" | "toolsRejected" | "toolsUnfinished";
  word: string;
};

/** The tool statuses a summary counts as trouble, in the order the CLI
 *  lists them. A new counted status is one new row. */
export const TOOL_TROUBLE: ToolTrouble[] = [
  { status: "failed", field: "toolsFailed", word: "failed" },
  { status: "rejected", field: "toolsRejected", word: "rejected" },
  { status: "unfinished", field: "toolsUnfinished", word: "unfinished" },
];

export function traceSummaries(
  roots: TreeNode[],
  annotations: Record<string, string>,
): TraceSummary[] {
  return roots.map((root) =>
    summarize(
      root,
      Object.hasOwn(annotations, root.traceId) ? annotations[root.traceId] : undefined,
    ),
  );
}

function summarize(root: TreeNode, annotation: string | undefined): TraceSummary {
  const rounds = roundsOf(root);
  const firstEvent = rounds[0]?.node.event;
  const askText = firstEvent === undefined ? null : userMessageOf(firstEvent);
  const nodes = walkNodes(root);
  return {
    traceId: root.traceId,
    startedAt: root.firstTs,
    durationMs: root.duration === undefined ? undefined : traceTimes(root).workingMs,
    rounds: rounds.length,
    tokens: root.tokens ?? 0,
    costUsd: root.cost ?? 0,
    ask: askText ?? undefined,
    annotation,
    hasError: nodes.some((node) => node.event?.data.type === "error"),
    agentName: root.agentName,
    title: stringField(eventsOfType(nodes, "traceTitle").at(-1), "title"),
    firstMessage: stringField(eventsOfType(nodes, "turnStart")[0], "message"),
    ...toolCountsOf(root),
  };
}

/** The events of one type, in the order they were logged. */
function eventsOfType(nodes: TreeNode[], type: string): EventEnvelope[] {
  return nodes
    .flatMap((node) => (node.event?.data.type === type ? [node.event] : []))
    .sort((left, right) => Date.parse(left.data.timestamp) - Date.parse(right.data.timestamp));
}

function stringField(event: EventEnvelope | undefined, field: string): string | undefined {
  const value: unknown = event?.data[field];
  return typeof value === "string" ? value : undefined;
}

/**
 * Each tool call's status, read from its own span the way the viewer's tool
 * rows read it (`classifyTool(toolEvidence(...))`), so the counts and the
 * rows agree. It does not build the story outline, which would compare
 * every LLM call's messages and lay out every row, for every trace a log
 * holds.
 */
export function toolCountsOf(root: TreeNode): ToolCounts {
  const index = buildTreeIndex(root);
  const nodes = walkNodes(root);
  const evidence = nodes
    .filter((node) => node.label === "toolExecution")
    .map((node) => toolEvidence(node, index));
  const statuses = evidence.map((tool) => classifyTool(tool).status);
  const counts: ToolCounts = {
    toolCalls: evidence.length,
    toolsFailed: 0,
    toolsRejected: 0,
    toolsUnfinished: 0,
    otherErrors: 0,
  };
  for (const trouble of TOOL_TROUBLE) {
    counts[trouble.field] = statuses.filter((status) => status === trouble.status).length;
  }
  // `toolEvidence` leaves out a nested tool's nodes, so no error is owned
  // twice.
  const failedToolErrors = evidence
    .filter((_, position) => statuses[position] === "failed")
    .reduce((sum, tool) => sum + tool.errors.length, 0);
  const errors = nodes.filter((node) => node.event?.data.type === "error").length;
  counts.otherErrors = errors - failedToolErrors;
  return counts;
}
