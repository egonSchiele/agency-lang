import type { HostedToolResult } from "smoltalk";
import type { DecisionLog, EventEnvelope } from "./wireTypes.js";

/** Thin accessor layer over the wire format. Every place that reads
 *  `ev.data.foo` directly is a leak of the wire format into consumer
 *  code; if the runtime renames `usage.inputTokens` → `usage.promptTokens`
 *  tomorrow (provider libraries do this constantly), we don't want to
 *  chase the rename through every helper. Confine wire-format
 *  knowledge to this one module.
 *
 *  Rule for `lib/eval/`: no helper reads `ev.data.foo` directly — add
 *  an accessor here first, then use it. Enforce in code review. */

/** Group events by their `data.type`. One pass; produces a plain
 *  object (per AGENTS.md: prefer objects over Maps). */
export function groupByType(events: EventEnvelope[]): Record<string, EventEnvelope[]> {
  const out: Record<string, EventEnvelope[]> = {};
  for (const ev of events) {
    const k = ev.data.type;
    (out[k] ??= []).push(ev);
  }
  return out;
}

/** Convenience: filter to one event type. Prefer `groupByType` when
 *  you need multiple types in one pass. */
export function byType(events: EventEnvelope[], type: string): EventEnvelope[] {
  return events.filter((e) => e.data.type === type);
}

/** Epoch milliseconds for an event's timestamp. */
export function timestampMs(ev: EventEnvelope): number {
  return new Date(ev.data.timestamp).getTime();
}

/** Thread id stamped on a promptCompletion / toolCall / toolCallStart
 *  by Task 0. Null for legacy traces (pre-prereq). */
export function threadIdOf(ev: EventEnvelope): string | null {
  const v = ev.data.threadId;
  return typeof v === "string" ? v : null;
}

export function threadIdentityOf(event: EventEnvelope): string | null {
  const identity = event.data.threadIdentity;
  return typeof identity === "string" && identity.length > 0 ? identity : null;
}

export function threadLabelOf(event: EventEnvelope): string | null {
  const label = event.data.threadLabel;
  return typeof label === "string" && label.length > 0 ? label : null;
}

/** The usage kind on a promptStart / promptCompletion: "completion" for a
 *  text model, "decision" for a decision model. Null on logs from before
 *  the field was recorded. */
export function usageKindOf(ev: EventEnvelope): string | null {
  const kind = ev.data.usageKind;
  return typeof kind === "string" ? kind : null;
}

/** The decision a promptCompletion records, when its call went to a
 *  decision model. Undefined on a text call, on older logs, and on a
 *  record whose parts do not have the shape a reader uses: a log can be
 *  cut off mid-write or come from another version, and a viewer must
 *  degrade, not throw. */
export function decisionOf(ev: EventEnvelope): DecisionLog | undefined {
  const decision = ev.data.decision;
  if (!isRecord(decision)) {
    return undefined;
  }
  const { state, questions, answers } = decision;
  const stateOk = typeof state === "string" || isRecord(state) || Array.isArray(state);
  if (!stateOk || !isRecord(questions) || !isRecord(answers)) {
    return undefined;
  }
  if (!Object.values(questions).every(isQuestion) || !Object.values(answers).every(isAnswer)) {
    return undefined;
  }
  return { state, questions, answers } as DecisionLog;
}

/** The id of the request a fork or parallel block sent a decision call
 *  in, from the line that ended it: `promptCompletion`, an `llmError` or
 *  `promptCancelled`. Undefined for a call sent alone and on older logs. */
export function decisionRequestOf(ev: EventEnvelope): string | undefined {
  return nonEmptyString(ev.data.decisionRequest);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A question names its type and carries instructions; a choice question
 *  lists its options, a score question its levels. */
function isQuestion(value: unknown): boolean {
  if (!isRecord(value) || typeof value.instructions !== "string") {
    return false;
  }
  switch (value.type) {
    case "choice":
      return isRecord(value.criteria);
    case "score":
      return Array.isArray(value.criteria);
    case "noul":
      return true;
    default:
      return false;
  }
}

/** An answer carries the fields of its type that a reader uses. Some
 *  models leave out `confidence`, `probabilities`, and `legend`, so those
 *  are checked only when present. */
function isAnswer(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.type) {
    case "choice":
      return typeof value.choice === "string" && isOptionalRecord(value.probabilities);
    case "noul":
      return typeof value.noul === "number";
    case "score":
      return (
        typeof value.score === "number" &&
        isOptionalRecord(value.probabilities) &&
        isOptionalRecord(value.legend)
      );
    default:
      return false;
  }
}

function isOptionalRecord(value: unknown): boolean {
  return value === undefined || isRecord(value);
}

/** Tool name on a toolCall / toolCallStart. */
export function toolNameOf(ev: EventEnvelope): string {
  return String(ev.data.toolName ?? "");
}

/** Whether the event records token usage, including a recorded zero. */
export function hasTokenUsage(ev: EventEnvelope): boolean {
  return ev.data.usage != null;
}

/** Fresh input tokens: what the model was sent that did not come from
 *  the prompt cache. See `contextTokens` for the full input. */
export function tokensIn(ev: EventEnvelope): number {
  return Number(ev.data.usage?.inputTokens ?? 0);
}

export function tokensOut(ev: EventEnvelope): number {
  return Number(ev.data.usage?.outputTokens ?? 0);
}

/** Input tokens served from the provider's prompt cache. They are absent
 *  from `inputTokens`, and they still occupy the context window. */
export function tokensCached(ev: EventEnvelope): number {
  return Number(ev.data.usage?.cachedInputTokens ?? 0);
}

/** Input tokens written to the prompt cache on this call. The model read
 *  them fresh, so screens count them with `tokensIn`. */
export function tokensCacheWrite(ev: EventEnvelope): number {
  return Number(ev.data.usage?.cacheCreationInputTokens ?? 0);
}

/** Everything the model was sent: fresh, cached and cache-write input.
 *  This is the number to compare against a context window. */
export function contextTokens(ev: EventEnvelope): number {
  return tokensIn(ev) + tokensCached(ev) + tokensCacheWrite(ev);
}

/** USD cost on a promptCompletion. Reads `cost.totalCost` (TokenCost
 *  shape from lib/statelog/tokenUsage.ts). */
export function cost(ev: EventEnvelope): number {
  return Number(ev.data.cost?.totalCost ?? 0);
}

/** Model name on a promptCompletion. Strips wrapping quotes — call
 *  sites in `lib/runtime/prompt.ts` pass `JSON.stringify(modelName)`,
 *  which surrounds the string with quotes. */
export function modelOf(ev: EventEnvelope): string {
  const raw = String(ev.data.model ?? "");
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1);
  }
  return raw;
}

/** The company that ran the model on a promptCompletion, when the call
 *  went through a router such as OpenRouter. */
export function servedByOf(ev: EventEnvelope): string | undefined {
  return nonEmptyString(ev.data.completion?.servedBy);
}

/** The model's unsigned reasoning text on a promptCompletion. */
export function reasoningOf(ev: EventEnvelope): string | undefined {
  return nonEmptyString(ev.data.completion?.reasoning);
}

/** The reasoning level a promptCompletion's call asked for, such as
 *  "high". This is the requested level, not the reasoning text that
 *  `reasoningOf` returns. Null when the call asked for none, and on logs
 *  from before the field was recorded. */
export function reasoningEffortOf(ev: EventEnvelope): string | null {
  return nonEmptyString(ev.data.reasoningEffort) ?? null;
}

/** The tools the provider ran during a promptCompletion, such as OpenAI's
 *  or Anthropic's built-in web search. An entry without a tool name is
 *  dropped. */
export function hostedToolResultsOf(ev: EventEnvelope): HostedToolResult[] {
  const results = ev.data.completion?.hostedToolResults;
  if (!Array.isArray(results)) {
    return [];
  }
  return results.filter(
    (result): result is HostedToolResult => isRecord(result) && typeof result.tool === "string",
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Tools array advertised to the LLM on a promptCompletion. */
export function toolsOf(ev: EventEnvelope): string[] {
  const t = ev.data.tools;
  if (!Array.isArray(t)) return [];
  return t.map((x: any) => String(x?.name ?? x));
}

/** Last user-role message content from a promptCompletion's
 *  `data.messages` array. Returns null if no user message exists.
 *  The "user message" is appended to the message thread after any
 *  system prompt(s), so the LAST user-role entry in the first-turn
 *  messages is the prompt the user just typed. */
export function userMessageOf(promptCompletion: EventEnvelope): string | null {
  const msgs = promptCompletion.data.messages;
  if (!Array.isArray(msgs)) return null;
  const userMsgs = msgs.filter((m: any) => m?.role === "user");
  const last = userMsgs[userMsgs.length - 1];
  if (last === undefined) return null;
  if (typeof last.content === "string") {
    return last.content;
  }
  if (Array.isArray(last.content)) {
    return (
      last.content
        .map(partText)
        .filter((part: string | undefined) => part !== undefined)
        .join("") || null
    );
  }
  return null;
}

/** Assistant's reply text on a promptCompletion. Returns null when
 *  the completion is empty or absent. */
export function completionOf(promptCompletion: EventEnvelope): string | null {
  const c = promptCompletion.data.completion;
  // smoltalk `PromptResult` exposes the reply at `.output` (a string)
  // and the model echoes the same as `.choices[0].message.content`.
  // Be tolerant of both shapes.
  if (typeof c === "string" && c.length > 0) return c;
  if (c && typeof c === "object") {
    if (typeof c.output === "string" && c.output.length > 0) return c.output;
    const msg = c.choices?.[0]?.message?.content;
    if (typeof msg === "string" && msg.length > 0) return msg;
  }
  return null;
}

export type ToolCallRequest = { id?: string; name?: string; arguments?: unknown };
export type WireMessage = {
  role: string;
  content: unknown;
  name?: string;
  toolCalls?: ToolCallRequest[];
  toolCallId?: string;
};

/** The complete message list sent with a completion. */
export function messagesOf(event: EventEnvelope): unknown[] {
  return Array.isArray(event.data.messages) ? event.data.messages : [];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function normalizeMessage(value: unknown): WireMessage {
  const message = record(value);
  const result: WireMessage = {
    role: String(message.role ?? "unknown"),
    content: message.content ?? null,
  };
  if (typeof message.name === "string") {
    result.name = message.name;
  }
  const calls = message.toolCalls ?? message.tool_calls;
  if (Array.isArray(calls)) {
    result.toolCalls = calls.map(normalizeToolCall);
  }
  const id = message.toolCallId ?? message.tool_call_id;
  if (typeof id === "string") {
    result.toolCallId = id;
  }
  return result;
}

function normalizeToolCall(value: unknown): ToolCallRequest {
  const call = record(value);
  const nested = record(call.function);
  const result: ToolCallRequest = {};
  if (typeof call.id === "string") {
    result.id = call.id;
  }
  const name = call.name ?? nested.name;
  if (typeof name === "string") {
    result.name = name;
  }
  if (Object.hasOwn(call, "arguments")) {
    result.arguments = call.arguments;
  } else if (Object.hasOwn(nested, "arguments")) {
    result.arguments = nested.arguments;
  }
  return result;
}

/** Display text only; message equality must compare the full content. */
export function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (content === null || content === undefined) {
    return "";
  }
  if (Array.isArray(content)) {
    const parts = content.map(partText).filter((part): part is string => part !== undefined);
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  return JSON.stringify(content) ?? String(content);
}

function partText(part: unknown): string | undefined {
  if (typeof part === "string") {
    return part;
  }
  const text = record(part).text;
  return typeof text === "string" ? text : undefined;
}

/** Full model message represented by a recorded completion, including requests. */
export function completionMessageOf(event: EventEnvelope): WireMessage | undefined {
  const completion = event.data.completion;
  if (typeof completion === "string") {
    return { role: "assistant", content: completion };
  }
  if (!completion || typeof completion !== "object") {
    return undefined;
  }
  const historical = completion.choices?.[0]?.message;
  if (!Object.hasOwn(completion, "output") && historical) {
    return normalizeMessage({ ...historical, role: "assistant" });
  }
  return normalizeMessage({ ...completion, role: "assistant", content: completion.output ?? null });
}

/** The uncapped reply value produced by one successful tool call. A later
 * exact message comparison still checks caps, attachments and formatting. */
export function toolReplyContent(event: EventEnvelope): unknown {
  const output = event.data.output;
  if (output?.__type === "resultType") {
    if (output.success !== true) {
      return undefined;
    }
    return output.value ?? `${toolNameOf(event)} ran successfully but did not return a value`;
  }
  return output;
}
