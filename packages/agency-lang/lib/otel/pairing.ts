// Pairs a turn's start and end events into model calls and tool calls,
// and finds the span each other event belongs to. See "Pairing" and
// "Parents" in docs/dev/hosting/otel-export.md.
//
// This reads the events, not the logs viewer's forest (`openedOf(trace).root`
// and the story built on it). The viewer's entries carry an end time and a
// duration but not each call's start event, its full input messages or the
// interrupt events between its start and end, which a span needs.
import type { EventEnvelope } from "@/logsViewer/types.js";
import { decisionRequestOf } from "@/statelog/wireAccessors.js";

/** An event and the id of the line it was stored as. */
export type KeyedEvent = { event: EventEnvelope; rowId: string };

/** One model call: a `promptStart` and its terminator. Either can be
 *  missing: a call whose process died has no end, and a log written
 *  before `promptStart` existed has no start. */
export type CallRecord = { spanId: string | null; start?: KeyedEvent; end?: KeyedEvent };

/** One tool call: its `toolCallStart` and `toolCall`, which share a
 *  statelog span, and the events logged inside it. */
export type ToolRecord = {
  spanId: string;
  start?: KeyedEvent;
  end?: KeyedEvent;
  notes: KeyedEvent[];
};

export type Paired = {
  calls: CallRecord[];
  /** In the order each tool started. */
  tools: ToolRecord[];
  /** Approval and error events outside every tool: they go on the turn's
   *  root span. */
  rootNotes: KeyedEvent[];
};

/** Each statelog span's parent, as the events of a trace name them. */
export type SpanParents = Record<string, string | null>;

const TERMINATORS = ["promptCompletion", "promptCancelled"];
const NOTES = ["interruptThrown", "handlerDecision", "interruptResolved", "error"];

export function spanParentsOf(events: readonly EventEnvelope[]): SpanParents {
  const parents: SpanParents = Object.create(null);
  for (const event of events) {
    if (event.span_id !== null && !(event.span_id in parents)) {
      parents[event.span_id] = event.parent_span_id;
    }
  }
  return parents;
}

function isLlmError(event: EventEnvelope): boolean {
  return event.data.type === "error" && event.data.errorType === "llmError";
}

/** The rounds of one `llm()` call share a span and run one after another,
 *  so a start pairs with the next terminator in its span. */
function pairCalls(events: readonly KeyedEvent[]): { calls: CallRecord[]; ended: KeyedEvent[] } {
  const calls: CallRecord[] = [];
  // The terminators that ended a call, so they are not also notes.
  const ended: KeyedEvent[] = [];
  const waiting: Record<string, CallRecord[]> = Object.create(null);
  for (const keyed of events) {
    const { event } = keyed;
    const key = event.span_id ?? "";
    if (event.data.type === "promptStart") {
      const call: CallRecord = { spanId: event.span_id, start: keyed };
      calls.push(call);
      (waiting[key] ??= []).push(call);
    } else if (TERMINATORS.includes(event.data.type) || isLlmError(event)) {
      const open = waiting[key]?.shift();
      if (open !== undefined) {
        open.end = keyed;
        ended.push(keyed);
      } else if (event.data.type === "promptCompletion") {
        calls.push({ spanId: event.span_id, end: keyed });
        ended.push(keyed);
      }
    }
  }
  return { calls, ended };
}

/** A `toolError` logged in the tool's own span: Agency's end for a tool
 *  that threw (a declined approval, bad arguments, a failed sub-agent),
 *  which logs no `toolCall`. */
function isToolError(event: EventEnvelope): boolean {
  return event.data.type === "error" && event.data.errorType === "toolError";
}

function pairTools(events: readonly KeyedEvent[]): ToolRecord[] {
  const tools: ToolRecord[] = [];
  const bySpan: Record<string, ToolRecord> = Object.create(null);
  for (const keyed of events) {
    const { type } = keyed.event.data;
    const spanId = keyed.event.span_id;
    if (spanId === null) {
      continue;
    }
    if (type === "toolCallStart" || type === "toolCall") {
      let tool = bySpan[spanId];
      if (tool === undefined) {
        tool = { spanId, notes: [] };
        bySpan[spanId] = tool;
        tools.push(tool);
      }
      if (type === "toolCallStart") {
        tool.start = keyed;
      } else {
        tool.end = keyed;
      }
    } else if (isToolError(keyed.event)) {
      // The last error ends the tool, unless a `toolCall` already did.
      const tool = bySpan[spanId];
      if (tool !== undefined && tool.end?.event.data.type !== "toolCall") {
        tool.end = keyed;
      }
    }
  }
  return tools;
}

/** The nearest span at or above `spanId` that is a tool's, or null. */
export function enclosingTool(args: {
  spanId: string | null;
  parents: SpanParents;
  tools: Record<string, ToolRecord>;
}): ToolRecord | null {
  const seen: Record<string, true> = Object.create(null);
  let current = args.spanId;
  while (current !== null && current !== undefined && !seen[current]) {
    seen[current] = true;
    const tool = args.tools[current];
    if (tool !== undefined) {
      return tool;
    }
    current = args.parents[current] ?? null;
  }
  return null;
}

export function toolsBySpan(tools: readonly ToolRecord[]): Record<string, ToolRecord> {
  const bySpan: Record<string, ToolRecord> = Object.create(null);
  for (const tool of tools) {
    bySpan[tool.spanId] = tool;
  }
  return bySpan;
}

export function pairTurn(events: readonly KeyedEvent[], parents: SpanParents): Paired {
  const { calls, ended } = pairCalls(events);
  const tools = pairTools(events);
  const bySpan = toolsBySpan(tools);
  const rootNotes: KeyedEvent[] = [];
  for (const keyed of events) {
    if (!NOTES.includes(keyed.event.data.type) || ended.includes(keyed)) {
      continue;
    }
    const owner = enclosingTool({ spanId: keyed.event.span_id, parents, tools: bySpan });
    (owner === null ? rootNotes : owner.notes).push(keyed);
  }
  return { calls, tools, rootNotes };
}

/** The calls as the model got them: the decision calls whose ends carry
 *  the same `decisionRequest` went out as one request and are one list,
 *  answered or failed. Every other call, including one with no end, is a
 *  list of its own. In the order of each list's first call. */
export function byDecisionRequest(calls: readonly CallRecord[]): CallRecord[][] {
  const lists: CallRecord[][] = [];
  const byRequest: Record<string, CallRecord[]> = Object.create(null);
  for (const call of calls) {
    const request = call.end === undefined ? undefined : decisionRequestOf(call.end.event);
    if (request === undefined) {
      lists.push([call]);
      continue;
    }
    const list = byRequest[request];
    if (list === undefined) {
      byRequest[request] = [call];
      lists.push(byRequest[request]);
    } else {
      list.push(call);
    }
  }
  return lists;
}

/** Whether a call or tool of the turn started and has not ended. */
export function hasOpenWork(paired: Paired): boolean {
  return (
    paired.calls.some((call) => call.end === undefined) ||
    paired.tools.some((tool) => tool.end === undefined)
  );
}
