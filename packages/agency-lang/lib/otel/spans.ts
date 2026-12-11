// One turn's events as OTLP spans: the mapping table in
// docs/dev/hosting/otel-export.md.
import { getModel } from "smoltalk";

import type { EventEnvelope } from "@/logsViewer/types.js";
import {
  cost,
  decisionRequestOf,
  hasTokenUsage,
  modelOf,
  timestampMs,
  tokensIn,
  tokensOut,
  toolReplyContent,
} from "@/statelog/wireAccessors.js";

import { otlpSpanId } from "./ids.js";
import { inputOf, outputOf, userMessage } from "./messages.js";
import {
  byDecisionRequest,
  enclosingTool,
  toolsBySpan,
  type CallRecord,
  type KeyedEvent,
  type Paired,
  type SpanParents,
  type ToolRecord,
} from "./pairing.js";
import type { OtlpEvent, OtlpKeyValue, OtlpSpan, OtlpStatus } from "./otlpTypes.js";

export type OtlpContent = "full" | "none";

/** The most characters an attribute's text keeps. */
export const MAX_ATTRIBUTE_CHARS = 64 * 1024;

/** What every span of one turn shares. */
export type TurnContext = {
  statelogTraceId: string;
  segmentKey: string;
  otlpTraceId: string;
  agentName: string;
  content: OtlpContent;
  /** When the turn's last event was logged: where unfinished work ends. */
  lastEventAt: number;
  parents: SpanParents;
};

type Attr = string | number | boolean | string[] | undefined;

function nanos(ms: number): string {
  return String(BigInt(Math.round(ms)) * 1_000_000n);
}

function json(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
}

/** Builds a span's attribute list. A number given to `set` is a double;
 *  an integer goes through `int`. Text over the limit is cut, and the span
 *  is marked `agency.cut`. */
class Attributes {
  readonly list: OtlpKeyValue[] = [];
  cut = false;

  set(key: string, value: Attr): this {
    if (value === undefined) {
      return this;
    }
    if (typeof value === "string") {
      this.list.push({ key, value: { stringValue: this.capped(value) } });
    } else if (typeof value === "boolean") {
      this.list.push({ key, value: { boolValue: value } });
    } else if (typeof value === "number") {
      this.list.push({ key, value: { doubleValue: value } });
    } else {
      this.list.push({
        key,
        value: {
          arrayValue: { values: value.map((item) => ({ stringValue: this.capped(item) })) },
        },
      });
    }
    return this;
  }

  int(key: string, value: number | undefined): this {
    if (value !== undefined && Number.isFinite(value)) {
      this.list.push({ key, value: { intValue: String(Math.trunc(value)) } });
    }
    return this;
  }

  done(): OtlpKeyValue[] {
    if (this.cut) {
      this.list.push({ key: "agency.cut", value: { boolValue: true } });
    }
    return this.list;
  }

  private capped(text: string): string {
    if (text.length <= MAX_ATTRIBUTE_CHARS) {
      return text;
    }
    this.cut = true;
    return text.slice(0, MAX_ATTRIBUTE_CHARS);
  }
}

function common(context: TurnContext, operation: string): Attributes {
  return new Attributes()
    .set("gen_ai.operation.name", operation)
    .set("gen_ai.conversation.id", context.statelogTraceId)
    .set("session.id", context.statelogTraceId);
}

function withContent(context: TurnContext): boolean {
  return context.content === "full";
}

/** The approval and error events logged inside a span, as span events,
 *  and the status they give it. */
function notesOf(
  notes: readonly KeyedEvent[],
  context: TurnContext,
): { events: OtlpEvent[]; status: OtlpStatus } {
  let status: OtlpStatus = { code: 0 };
  const events: OtlpEvent[] = [];
  for (const { event } of notes) {
    const note = noteEvent(event, context);
    events.push(note);
    if (event.data.type === "error") {
      status = { code: 2 };
    }
  }
  return { events, status };
}

const APPROVAL_NAMES: Record<string, string> = {
  interruptThrown: "agency.approval.asked",
  handlerDecision: "agency.approval.decided",
  interruptResolved: "agency.approval.resolved",
};

function noteEvent(event: EventEnvelope, context: TurnContext): OtlpEvent {
  const data = event.data;
  const full = withContent(context);
  if (data.type === "error") {
    return {
      timeUnixNano: nanos(timestampMs(event)),
      name: "exception",
      attributes: new Attributes()
        .set("exception.type", String(data.errorType ?? "error"))
        .set("exception.message", full ? String(data.message ?? "") : undefined)
        .done(),
    };
  }
  const interrupt = data.interrupt ?? {};
  return {
    timeUnixNano: nanos(timestampMs(event)),
    name: APPROVAL_NAMES[data.type],
    attributes: new Attributes()
      .set("agency.interrupt.id", data.interruptId)
      .set("agency.approval.effect", interrupt.effect)
      .set("agency.approval.decision", data.decision)
      .set("agency.approval.outcome", data.outcome)
      .set("agency.approval.resolved_by", data.resolvedBy ?? undefined)
      .set("agency.approval.message", full ? interrupt.message : undefined)
      .set(
        "agency.approval.data",
        full && (data.interruptData ?? interrupt.data) !== undefined
          ? json(data.interruptData ?? interrupt.data)
          : undefined,
      )
      .done(),
  };
}

/** The tool span a call or tool sits under, else the turn's root. */
function parentOf(
  spanId: string | null,
  context: TurnContext,
  tools: Record<string, ToolRecord>,
  rootSpanId: string,
): string {
  const tool = enclosingTool({ spanId, parents: context.parents, tools });
  return tool === null ? rootSpanId : toolSpanId(tool, context);
}

function toolSpanId(tool: ToolRecord, context: TurnContext): string {
  return otlpSpanId(context.statelogTraceId, `tool:${tool.spanId}`);
}

function modelOfCall(call: CallRecord): string {
  const named = call.start ? modelOf(call.start.event) : "";
  return named !== "" ? named : call.end ? modelOf(call.end.event) : "";
}

function providerOf(model: string): string {
  try {
    return getModel(model)?.provider ?? "unknown";
  } catch {
    return "unknown";
  }
}

function startOf(start: KeyedEvent | undefined, end: KeyedEvent | undefined): number {
  if (start !== undefined) {
    return timestampMs(start.event);
  }
  const ended = timestampMs(end!.event);
  return ended - Number(end!.event.data.timeTaken ?? 0);
}

function contentAttributes(attributes: Attributes, completion: EventEnvelope): void {
  const input = inputOf(completion);
  attributes
    .set("gen_ai.system_instructions", input.system.length > 0 ? json(input.system) : undefined)
    .set("gen_ai.input.messages", json(input.messages))
    .set("gen_ai.output.messages", json(outputOf(completion)));
}

/** A batched decision request's content. Every call's input is the shared
 *  state and then its own question, so the state is sent once, then each
 *  question, then each answer, in call order. */
function requestContentAttributes(attributes: Attributes, completions: EventEnvelope[]): void {
  const inputs = completions.map((completion) => inputOf(completion));
  const [first] = inputs;
  const state = first.messages.slice(0, -1);
  const questions = inputs.flatMap((input) => input.messages.slice(-1));
  attributes
    .set("gen_ai.system_instructions", first.system.length > 0 ? json(first.system) : undefined)
    .set("gen_ai.input.messages", json([...state, ...questions]))
    .set("gen_ai.output.messages", json(completions.flatMap((item) => outputOf(item))));
}

/** The attributes every model span has: what was called. */
function chatAttributes(context: TurnContext, model: string): Attributes {
  const provider = providerOf(model);
  return common(context, "chat")
    .set("gen_ai.provider.name", provider)
    .set("gen_ai.system", provider)
    .set("gen_ai.request.model", model === "" ? undefined : model);
}

function sumOf(events: EventEnvelope[], read: (event: EventEnvelope) => number): number {
  return events.reduce((total, event) => total + read(event), 0);
}

/** What the answered calls of a span came to: the first's response model
 *  and finish reason, and every call's tokens and cost, summed. */
function answerAttributes(attributes: Attributes, completions: EventEnvelope[], model: string) {
  const [first] = completions;
  if (first === undefined) {
    return;
  }
  const responseModel = first.data.completion?.model;
  attributes.set(
    "gen_ai.response.model",
    typeof responseModel === "string" ? responseModel : model,
  );
  const counted = completions.filter((completion) => hasTokenUsage(completion));
  if (counted.length > 0) {
    attributes.int("gen_ai.usage.input_tokens", sumOf(counted, tokensIn));
    attributes.int("gen_ai.usage.output_tokens", sumOf(counted, tokensOut));
  }
  if (typeof first.data.finishReason === "string") {
    attributes.set("gen_ai.response.finish_reasons", [first.data.finishReason]);
  }
  const costed = completions.filter((completion) => completion.data.cost != null);
  if (costed.length > 0) {
    attributes.set("agency.cost_usd", sumOf(costed, cost));
  }
}

function isCompletion(event: EventEnvelope | undefined): event is EventEnvelope {
  return event?.data.type === "promptCompletion";
}

/** The `exception` events of the calls that ended in an error, and the
 *  status they give the span. */
function failuresOf(calls: CallRecord[], context: TurnContext) {
  const errors = calls.flatMap((call) => (call.end?.event.data.type === "error" ? [call.end] : []));
  // A failed request fails each of its calls with the same error: one
  // event per distinct message, not one per call.
  const failed = errors.filter(
    (error, index) =>
      errors.findIndex((other) => other.event.data.message === error.event.data.message) === index,
  );
  return failed.length > 0
    ? notesOf(failed, context)
    : { events: [], status: { code: 0 } as OtlpStatus };
}

function callSpan(call: CallRecord, context: TurnContext, parentSpanId: string): OtlpSpan {
  const model = modelOfCall(call);
  const end = call.end?.event;
  const completed = isCompletion(end) ? end : undefined;
  const attributes = chatAttributes(context, model).set(
    "agency.thread_id",
    (call.start ?? call.end)!.event.data.threadId ?? undefined,
  );
  answerAttributes(attributes, completed === undefined ? [] : [completed], model);
  if (completed !== undefined && withContent(context)) {
    contentAttributes(attributes, completed);
  }
  if (end?.data.type === "promptCancelled") {
    attributes.set("agency.cancelled", true);
  }
  if (end === undefined) {
    attributes.set("agency.incomplete", true);
  }
  const notes = failuresOf([call], context);
  return {
    traceId: context.otlpTraceId,
    spanId: otlpSpanId(context.statelogTraceId, (call.start ?? call.end)!.rowId),
    parentSpanId,
    name: model === "" ? "chat" : `chat ${model}`,
    kind: 3,
    startTimeUnixNano: nanos(startOf(call.start, call.end)),
    endTimeUnixNano: nanos(end ? timestampMs(end) : context.lastEventAt),
    attributes: attributes.done(),
    events: notes.events,
    status: notes.status,
  };
}

/** One span for the decision calls a block sent to the model as one
 *  request (`byDecisionRequest`): every part has an end that names it. */
function requestSpan(parts: CallRecord[], context: TurnContext, parentSpanId: string): OtlpSpan {
  const model = modelOfCall(parts[0]);
  const ends = parts.map((part) => part.end!.event);
  const completions = ends.filter(isCompletion);
  const attributes = chatAttributes(context, model).int("agency.decision.calls", parts.length);
  answerAttributes(attributes, completions, model);
  if (completions.length > 0 && withContent(context)) {
    requestContentAttributes(attributes, completions);
  }
  if (ends.every((end) => end.data.type === "promptCancelled")) {
    attributes.set("agency.cancelled", true);
  }
  const notes = failuresOf(parts, context);
  return {
    traceId: context.otlpTraceId,
    spanId: otlpSpanId(context.statelogTraceId, `request:${decisionRequestOf(ends[0])}`),
    parentSpanId,
    name: model === "" ? "chat" : `chat ${model}`,
    kind: 3,
    startTimeUnixNano: nanos(Math.min(...parts.map((part) => startOf(part.start, part.end)))),
    endTimeUnixNano: nanos(Math.max(...ends.map((end) => timestampMs(end)))),
    attributes: attributes.done(),
    events: notes.events,
    status: notes.status,
  };
}

function toolResult(end: EventEnvelope): string {
  const reply = toolReplyContent(end);
  return json(reply === undefined ? end.data.output : reply);
}

function toolSpan(tool: ToolRecord, context: TurnContext, parentSpanId: string): OtlpSpan {
  const data = (tool.start ?? tool.end)!.event.data;
  const name = String(data.toolName ?? "tool");
  const attributes = common(context, "execute_tool")
    .set("gen_ai.tool.name", name)
    .set("gen_ai.tool.call.id", data.toolCallId);
  if (withContent(context)) {
    attributes.set("gen_ai.tool.call.arguments", json(data.args ?? null));
    // A tool that ended in an error has no result; its error is the span's
    // `exception` event.
    if (tool.end?.event.data.type === "toolCall") {
      attributes.set("gen_ai.tool.call.result", toolResult(tool.end.event));
    }
  }
  if (tool.end === undefined) {
    attributes.set("agency.incomplete", true);
  }
  const notes = notesOf(tool.notes, context);
  return {
    traceId: context.otlpTraceId,
    spanId: toolSpanId(tool, context),
    parentSpanId,
    name: `execute_tool ${name}`,
    kind: 1,
    startTimeUnixNano: nanos(startOf(tool.start, tool.end)),
    endTimeUnixNano: nanos(tool.end ? timestampMs(tool.end.event) : context.lastEventAt),
    attributes: attributes.done(),
    events: notes.events,
    status: notes.status,
  };
}

function rootSpan(events: readonly KeyedEvent[], paired: Paired, context: TurnContext): OtlpSpan {
  const turnStart = events.find((keyed) => keyed.event.data.type === "turnStart");
  const attributes = common(context, "invoke_agent")
    .set("gen_ai.agent.name", context.agentName)
    .set("agency.trace_id", context.statelogTraceId);
  if (withContent(context) && turnStart !== undefined) {
    attributes.set(
      "gen_ai.input.messages",
      json(userMessage(String(turnStart.event.data.message ?? ""))),
    );
  }
  const notes = notesOf(paired.rootNotes, context);
  return {
    traceId: context.otlpTraceId,
    spanId: otlpSpanId(context.statelogTraceId, `root:${context.segmentKey}`),
    name: `invoke_agent ${context.agentName}`,
    kind: 1,
    startTimeUnixNano: nanos(timestampMs(events[0].event)),
    endTimeUnixNano: nanos(context.lastEventAt),
    attributes: attributes.done(),
    events: notes.events,
    status: notes.status,
  };
}

/** A turn's spans: its root first, then its calls and tools by start. */
export function turnSpans(args: {
  events: readonly KeyedEvent[];
  paired: Paired;
  context: TurnContext;
}): OtlpSpan[] {
  const { events, paired, context } = args;
  const root = rootSpan(events, paired, context);
  const tools = toolsBySpan(paired.tools);
  const children = [
    ...byDecisionRequest(paired.calls).map((calls) => {
      const parent = parentOf(calls[0].spanId, context, tools, root.spanId);
      return calls.length === 1
        ? callSpan(calls[0], context, parent)
        : requestSpan(calls, context, parent);
    }),
    ...paired.tools.map((tool) =>
      toolSpan(
        tool,
        context,
        parentOf(context.parents[tool.spanId] ?? null, context, tools, root.spanId),
      ),
    ),
  ];
  children.sort((a, b) =>
    BigInt(a.startTimeUnixNano) < BigInt(b.startTimeUnixNano)
      ? -1
      : BigInt(a.startTimeUnixNano) > BigInt(b.startTimeUnixNano)
        ? 1
        : 0,
  );
  return [root, ...children];
}
