// A trace's transcript as plain records, grouped by thread, for
// `agency-lang/logs`. The blocks and their rules are the transcript
// screen's (`transcriptOf`); this only gives each a shape a program can
// draw without Agency's viewer types.
import { completionMessageOf, type ToolCallRequest } from "../statelog/wireAccessors.js";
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
      /** Counted across the trace by end time, from 1. */
      callNumber: number;
      model: string;
      durationMs?: number;
      /** Fresh and cached input, and cache writes. */
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      text?: string;
      structured?: unknown;
      toolRequests: { name: string; args: unknown }[];
      /** Messages at the start of this call's input are not in the log. */
      inputMissing: boolean;
    }
  | {
      kind: "tool";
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
  const { root } = openedOf(trace);
  const { blocks, story } = transcriptOf(root);
  const names = threadNames(roundsOf(root));
  const threads: LogThread[] = [];
  const byKey: Record<string, LogThread> = Object.create(null);
  for (const block of blocks) {
    const body = entryBody(block);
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
function entryBody(block: TranscriptBlock): LogEntryBody | undefined {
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
      return llmCallOf(block);
    case "tool":
      return toolOf(block);
    default:
      return { kind: "note", note: block.kind, text: transcriptText(block) };
  }
}

function llmCallOf(block: Extract<TranscriptBlock, { kind: "assistant" }>): LogEntryBody {
  const { round } = block;
  const event = round.node.event;
  const message = block.message ?? (event === undefined ? undefined : completionMessageOf(event));
  return {
    kind: "llmCall",
    callNumber: round.index + 1,
    model: round.model,
    durationMs: round.durationMs,
    inputTokens: round.cachedTokens + round.freshTokens,
    outputTokens: round.outputTokens,
    costUsd: round.costUsd,
    ...(block.text === undefined ? {} : { text: block.text }),
    ...(block.structured === undefined ? {} : { structured: block.structured }),
    toolRequests: (message?.toolCalls ?? []).map(requestOf),
    inputMissing: typeof event?.data.missingMessages === "number",
  };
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
    name: row.name,
    status: row.status,
    ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
    args: started?.data.args ?? {},
    result: resultOf(finished),
    errors: toolErrorMessages(row),
  };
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
