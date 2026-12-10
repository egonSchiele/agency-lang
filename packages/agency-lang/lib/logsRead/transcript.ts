// See "Reading logs from TypeScript" in docs/dev/cli/logs-viewer.md.
import type { Trace } from "../runDirectory/traces.js";
import {
  completionMessageOf,
  hasTokenUsage,
  timestampMs,
  tokensCached,
  tokensCacheWrite,
  tokensIn,
  tokensOut,
  type ToolCallRequest,
} from "../statelog/wireAccessors.js";
import { sha256Text } from "../utils/hash.js";
import { threadNamer } from "../logsViewer/overviewData.js";
import { rowEvents, toolErrorMessages, type ToolStatus } from "../logsViewer/story.js";
import { roundsOf, type Round } from "../logsViewer/timeline/rounds.js";
import {
  blockRowId,
  threadKey,
  transcriptOf,
  transcriptText,
  type TranscriptBlock,
} from "../logsViewer/transcript.js";
import type { EventEnvelope } from "../logsViewer/types.js";
import { openedOf, type LogTrace } from "./read.js";

export type LogToolResult =
  { kind: "json"; value: unknown } | { kind: "text"; text: string } | { kind: "none" };

/** A block the transcript shows as a line of its own, not a message. */
export type LogNoteKind = "error" | "pause" | "handback" | "hosted" | "rewrite" | "history";

export type LogEntryBody =
  | { kind: "system"; text: string }
  /** A message the person sent. */
  | { kind: "user"; text: string }
  /** A user-role message the program wrote, for `promptTo`. */
  | { kind: "prompt"; text: string; promptTo: string }
  | {
      kind: "llmCall";
      /** The same in every read that holds this call, whichever files it
       *  read: a hash of the call's stored line. */
      sourceId: string;
      /** Counted across the trace by end time, from 1. */
      callNumber: number;
      model: string;
      durationMs?: number;
      /** Fresh and cached input, and cache writes. */
      inputTokens: number;
      /** Input that was neither read from nor written to the cache. */
      freshInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      /** The provider's own total, or null when it gave none. */
      reportedTotalTokens: number | null;
      /** False when the provider sent no token report. A log written
       *  before that was recorded, with every count zero, reads as false. */
      tokensReported: boolean;
      costUsd: number;
      /** False when the call has no recorded price; `costUsd` is 0 then. */
      priced: boolean;
      text?: string;
      structured?: unknown;
      toolRequests: { name: string; args: unknown }[];
      /** Messages at the start of this call's input are not in the log. */
      inputMissing: boolean;
    }
  | {
      kind: "tool";
      /** One id per tool call, the same in every read and on both rows of
       *  a call that restarted. See `toolSourceId`. */
      sourceId: string;
      name: string;
      status: ToolStatus;
      durationMs?: number;
      args: unknown;
      result: LogToolResult;
      errors: string[];
    }
  | { kind: "note"; note: LogNoteKind; text: string };

/** One entry of a thread. `id` is unique in the trace. `rowId` is the row
 *  whose stored lines `logEntryRaw` gives; entries can share one, and an
 *  entry with none has no lines of its own. */
export type LogEntry = { id: string; rowId?: string; at: number } & LogEntryBody;

export type LogThread = { label: string; entries: LogEntry[] };

/**
 * The trace's transcript, one list per thread, in order of each thread's
 * first entry. Inside a thread, entries keep the transcript's order. A
 * sub-agent's thread is a thread of its own here, though the transcript
 * screen nests it under the tool that started it.
 */
export function logTranscript(trace: LogTrace): LogThread[] {
  const { root, source } = openedOf(trace);
  const { blocks, story } = transcriptOf(root);
  const names = threadNames(roundsOf(root));
  const threads: LogThread[] = [];
  const byKey: Record<string, LogThread> = Object.create(null);
  for (const block of blocks) {
    const body = entryBody(block, source);
    if (body === undefined) {
      continue;
    }
    const key = threadKey(block.thread);
    let thread = byKey[key];
    if (thread === undefined) {
      thread = { label: names[key] ?? block.threadLabel ?? "unnamed", entries: [] };
      byKey[key] = thread;
      threads.push(thread);
    }
    const rowId = blockRowId(block, story);
    thread.entries.push({
      id: block.id,
      ...(rowId === undefined ? {} : { rowId }),
      at: block.at,
      ...body,
    });
  }
  return threads;
}

/** The trace's `turnStart` events: one for each turn a person's message
 *  started. A message delivered in the middle of a turn logs none. Each
 *  id is a hash of its stored line, the same in every read that holds it. */
export function logTurnStarts(trace: LogTrace): { sourceId: string; at: number }[] {
  const { source } = openedOf(trace);
  return source.events.flatMap((event, index) =>
    event.data.type === "turnStart"
      ? [{ sourceId: lineId(source.lines[index] ?? ""), at: timestampMs(event) }]
      : [],
  );
}

/** A stored line's id: the start of its hash. */
function lineId(line: string): string {
  return sha256Text(line).slice(0, 32);
}

/** The id of the line `event` was read from. The rebuilt events are kept
 *  parallel to the stored lines, so a call logged as a delta still gets
 *  its own line, whichever earlier lines the read had. */
function sourceIdOf(event: EventEnvelope, source: Trace): string {
  const index = source.events.indexOf(event);
  return lineId(index >= 0 ? (source.lines[index] ?? "") : JSON.stringify(event));
}

/** Each thread's display name, by `threadKey`, as the overview names it. */
function threadNames(rounds: Round[]): Record<string, string> {
  const namer = threadNamer(rounds);
  const names: Record<string, string> = Object.create(null);
  for (const round of rounds) {
    names[threadKey(round.thread)] ??= namer(round);
  }
  return names;
}

/** What a block is as an entry. A thread heading names its group and a
 *  turn divider carries no text, so neither is an entry. */
function entryBody(block: TranscriptBlock, source: Trace): LogEntryBody | undefined {
  switch (block.kind) {
    case "thread":
    case "turn":
      return undefined;
    case "system":
      return { kind: "system", text: block.text };
    case "user":
      return block.promptTo === undefined
        ? { kind: "user", text: block.text }
        : { kind: "prompt", text: block.text, promptTo: block.promptTo };
    case "assistant":
      return llmCallOf(block, source);
    case "tool":
      return toolOf(block);
    default:
      return { kind: "note", note: block.kind, text: transcriptText(block) };
  }
}

function llmCallOf(
  block: Extract<TranscriptBlock, { kind: "assistant" }>,
  source: Trace,
): LogEntryBody {
  const { round } = block;
  const event = round.node.event;
  const message = block.message ?? (event === undefined ? undefined : completionMessageOf(event));
  return {
    kind: "llmCall",
    sourceId: event === undefined ? lineId(round.node.id) : sourceIdOf(event, source),
    callNumber: round.index + 1,
    model: round.model,
    durationMs: round.durationMs,
    inputTokens: round.cachedTokens + round.freshTokens,
    ...(event === undefined ? NO_USAGE : usageOf(event)),
    outputTokens: round.outputTokens,
    costUsd: round.costUsd,
    priced: event !== undefined && isPrice(event.data.cost?.totalCost),
    ...(block.text === undefined ? {} : { text: block.text }),
    ...(block.structured === undefined ? {} : { structured: block.structured }),
    toolRequests: (message?.toolCalls ?? []).map(requestOf),
    inputMissing: typeof event?.data.missingMessages === "number",
  };
}

type CallUsage = {
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedTotalTokens: number | null;
  tokensReported: boolean;
};

const NO_USAGE: CallUsage = {
  freshInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reportedTotalTokens: null,
  tokensReported: false,
};

/** A call's token parts, read from its event. `round.freshTokens` counts
 *  cache writes as fresh, so it isn't used here. */
function usageOf(event: EventEnvelope): CallUsage {
  const total: unknown = event.data.usage?.totalTokens;
  const reportedTotalTokens = typeof total === "number" && Number.isFinite(total) ? total : null;
  const parts = {
    freshInputTokens: Math.max(0, tokensIn(event)),
    cacheReadTokens: tokensCached(event),
    cacheWriteTokens: tokensCacheWrite(event),
  };
  return { ...parts, reportedTotalTokens, tokensReported: tokensWereReported(event) };
}

/** Whether the provider reported the call's tokens. A log from before
 *  `usageReported` existed can't say: its all-zero reports may be
 *  zeros the runtime filled in, so they read as unreported. */
function tokensWereReported(event: EventEnvelope): boolean {
  const reported: unknown = event.data.usageReported;
  if (typeof reported === "boolean") {
    return reported;
  }
  if (!hasTokenUsage(event)) {
    return false;
  }
  const counts = [tokensIn(event), tokensOut(event), tokensCached(event), tokensCacheWrite(event)];
  return counts.some((count) => count !== 0) || Number(event.data.usage?.totalTokens ?? 0) !== 0;
}

/** A recorded price: a finite, non-negative number. Its currency isn't
 *  required, since older logs leave it out. */
function isPrice(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function requestOf(request: ToolCallRequest): { name: string; args: unknown } {
  return { name: request.name ?? "", args: request.arguments ?? {} };
}

function toolOf(block: Extract<TranscriptBlock, { kind: "tool" }>): LogEntryBody {
  const { row } = block;
  const events = rowEvents(row);
  const started = eventOfType(events, "toolCallStart");
  const finished = eventOfType(events, "toolCall");
  return {
    kind: "tool",
    sourceId: toolSourceId(started ?? finished, row.name),
    name: row.name,
    status: row.status,
    ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
    args: started?.data.args ?? {},
    result: resultOf(finished),
    errors: toolErrorMessages(row),
  };
}

/** A tool call's id within its trace. The model's call id when it gave
 *  one (Gemini gives ""), so a call that restarted under a new span is
 *  still one call; else the span, which its start and finish share. A
 *  model's call id is unique only within its reply: local servers number
 *  each reply's calls from "call_0". So the id also names the trace, the
 *  `llmCall` span that asked for the tool, and the tool loop's round in
 *  that call. The span covers every round of one `llm()` call, so the
 *  round is what keeps round 0's `call_0` apart from round 1's. A log
 *  written before `round` was logged leaves it out. */
function toolSourceId(event: EventEnvelope | undefined, name: string): string {
  if (event === undefined) {
    return `:${name}`;
  }
  const callId: unknown = event.data.toolCallId;
  if (typeof callId !== "string" || callId.length === 0) {
    return `${event.trace_id}:${event.span_id ?? ""}:${name}`;
  }
  const round: unknown = event.data.round;
  const inRound = typeof round === "number" ? `${round}:` : "";
  return `${event.trace_id}:${event.parent_span_id ?? ""}:${inRound}${callId}`;
}

function eventOfType(events: EventEnvelope[], type: string): EventEnvelope | undefined {
  return events.find((event) => event.data.type === type);
}

/** What a finished tool returned: a success `Result`'s value, else the
 *  output as recorded; text stays text. */
function resultOf(finished: EventEnvelope | undefined): LogToolResult {
  if (finished === undefined || finished.data.output === undefined) {
    return { kind: "none" };
  }
  const output: unknown = finished.data.output;
  const value = isSuccess(output) ? output.value : output;
  return typeof value === "string" ? { kind: "text", text: value } : { kind: "json", value };
}

function isSuccess(value: unknown): value is { success: true; value: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "success" in value &&
    value.success === true &&
    "value" in value
  );
}
