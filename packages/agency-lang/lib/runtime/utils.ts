import { z } from "zod";
import * as smoltalk from "smoltalk";
import type { PromptResult, ToolCallJSON } from "smoltalk";
import { color } from "@/utils/termcolors.js";
import { createLogger, type LogLevel, type LogSink } from "../logger.js";
import { GlobalStore } from "./state/globalStore.js";
import { ThreadStore } from "./index.js";
import { RunNodeCoreResult } from "./types.js";
import { nativeTypeReplacer, nativeTypeReviver } from "./revivers/index.js";
import { failure, isSuccess, success, ResultValue } from "./result.js";

export function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj, nativeTypeReplacer), nativeTypeReviver);
}

/** Whether two values are equal in the form a checkpoint stores. A value
 *  that came back from a checkpoint is a copy, so this is how to tell that
 *  the copy and a live value are still the same thing. */
export function sameInCheckpointForm(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return JSON.stringify(a, nativeTypeReplacer) === JSON.stringify(b, nativeTypeReplacer);
}

/** Keep a JSON copy of a value only when it round-trips through JSON and the
 *  given schema. The reply
 *  message's usage, cost, thinking, and logprobs are validated by smoltalk's fromJSON
 *  on restore (checkpoint resume, rewind, subthread clone), which throws on a
 *  bad shape, so a value that would not pass is dropped here instead — the
 *  same as before the reply carried these fields. Pass smoltalk's own schema
 *  for the field, so a value this accepts is one fromJSON accepts. `onInvalid`
 *  is called with the parse error when a value is dropped, so the caller can
 *  say which client returned a shape it could not keep. */
export function serializableExtra<T>(
  value: T | undefined,
  schema: { safeParse(input: unknown): { success: boolean; error?: unknown } },
  onInvalid?: (error: unknown) => void,
): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  // The thread is written to checkpoints as JSON, and a schema field typed
  // as unknown would accept a value JSON cannot encode, such as a circular
  // object or a bigint. So the value kept is a JSON copy, checked against
  // the schema.
  let copy: T;
  try {
    copy = JSON.parse(JSON.stringify(value));
  } catch (error) {
    onInvalid?.(error);
    return undefined;
  }
  const parsed = schema.safeParse(copy);
  if (parsed.success) {
    return copy;
  }
  onInvalid?.(parsed.error);
  return undefined;
}

/** The `onInvalid` handler for {@link serializableExtra}: warns that a reply
 *  extra was left off the message, naming the field and the parse error, so a
 *  custom client returning a bad shape is not left silent. */
function warnUnserializableReplyField(
  logLevel: LogLevel,
  sink: LogSink,
  field: string,
): (error: unknown) => void {
  return (error) =>
    createLogger(logLevel, sink).warn(
      `[reply] the ${field} on this completion does not match smoltalk's schema, so it was left ` +
        `off the reply message (keeping it would break a later checkpoint restore). ` +
        `Check the LLM client. ${error}`,
    );
}

/** The assistant message `runPrompt` appends for a completion. Everything the
 *  completion carried beyond its text rides on it, where `lastReply()` in
 *  std::thread reads it back: thinking, usage, cost, and a provider's extras
 *  such as a decision model's answers. The reasoning record rides on it too,
 *  so smoltalk can send it back to the model that produced it, and so do the
 *  progress notes the model wrote before its answer. Each of these but the
 *  provider's extras goes through
 *  {@link serializableExtra} so a shape that would not survive smoltalk's
 *  fromJSON on restore is dropped rather than left to break a checkpoint. An
 *  unset `toolCalls` serializes exactly as an omitted one. */
export function buildReplyMessage(
  completion: PromptResult,
  toolCalls: ToolCallJSON[],
  logLevel: LogLevel,
  sink: LogSink,
): smoltalk.AssistantMessage {
  const warn = (field: string) => warnUnserializableReplyField(logLevel, sink, field);
  return smoltalk.assistantMessage(completion.output, {
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    thinkingBlocks: serializableExtra(
      completion.thinkingBlocks,
      smoltalk.ThinkingBlockSchema.array(),
      warn("thinking blocks"),
    ),
    logprobs: serializableExtra(
      completion.logprobs,
      smoltalk.TokenLogprobSchema.array(),
      warn("logprobs"),
    ),
    usage: serializableExtra(completion.usage, smoltalk.TokenUsageSchema, warn("usage")),
    cost: serializableExtra(completion.cost, smoltalk.CostEstimateSchema, warn("cost")),
    reasoning: serializableExtra(
      completion.reasoningRecord,
      smoltalk.ReasoningRecordSchema,
      warn("reasoning"),
    ),
    commentary: serializableExtra(
      completion.commentary,
      z.array(z.string()),
      warn("progress notes"),
    ),
    phase: serializableExtra(completion.phase, smoltalk.MessagePhaseSchema, warn("phase")),
    rawData: completion.rawData,
  });
}

export function deepFreeze<T>(obj: T, seen: WeakSet<object> = new WeakSet()): T {
  if (obj === null || obj === undefined || typeof obj !== "object") {
    return obj;
  }
  if (seen.has(obj)) {
    return obj;
  }
  seen.add(obj);
  Object.freeze(obj);
  // Only recurse into plain objects and arrays — class instances get
  // top-level freeze only (their internal state via methods like .add()
  // may still be mutable, which is a known limitation).
  if (Array.isArray(obj) || Object.getPrototypeOf(obj) === Object.prototype) {
    for (const value of Object.values(obj)) {
      if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
        deepFreeze(value, seen);
      }
    }
  }
  return obj;
}

/** Pull JSON out of a markdown code fence. Returns the contents of the first
 *  ```json … ``` (or ``` … ```) block found ANYWHERE in the string, or the
 *  trimmed input unchanged when no fence is present. Non-anchored on purpose:
 *  models routinely emit prose *around* the fenced block ("Here's the
 *  classification:\n```json\n{…}\n```\nThis is complex because…"), so an
 *  anchored ^```/```$ strip is not enough — the trailing prose defeats it and
 *  JSON.parse throws. Non-greedy so the first block wins. */
function stripCodeFence(s: string): string {
  const trimmed = s.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** The `{ response: … }` envelope's value, when the text is that envelope
 *  as JSON with no prose around it (a single code fence around it is
 *  allowed). Null otherwise. Unlike `stripCodeFence`, a fence must span the
 *  whole text: prose that only quotes an envelope is an answer, not an
 *  envelope. Extra keys inside the JSON are allowed on purpose: the schema
 *  drops them, and a model that adds `reasoning` beside `response` is still
 *  answering inside the envelope. Like step 1, `.response` is unwrapped only
 *  when the schema kept it. */
function unwrapEnvelopeText(rawValue: unknown, schema: any): ResultValue | null {
  if (typeof rawValue !== "string") {
    return null;
  }
  const trimmed = rawValue.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced ? fenced[1] : trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || !("response" in parsed)) {
    return null;
  }
  const matched = schema.safeParse(parsed);
  if (!matched.success) {
    return null;
  }
  return "response" in matched.data ? success(matched.data.response) : success(matched.data);
}

/** Strict structured-output extraction: unwrap the provider's response
 *  shape and validate against the schema. Returns success(value) with the
 *  validated value, or failure(schemaError) — never the raw content. The
 *  unwrap heuristics mirror the shapes providers actually return: the
 *  { response: ... } wrapper for primitive schemas, single-key wrappers,
 *  stringified JSON, and single-element arrays. */
export function extractStructuredResponse(rawValue: any, schema: any): ResultValue {
  // 1. Direct match — try parsing as-is
  const direct = schema.safeParse(rawValue);
  if (direct.success) {
    if (direct.data !== null && typeof direct.data === "object" && "response" in direct.data) {
      return success(direct.data.response);
    }
    return success(direct.data);
  }
  const schemaError = direct.error?.message ?? "schema mismatch";

  // 1.2 A string that is the whole envelope as JSON text. This must come
  // before 1.25: for a `string` or `any` inner schema, 1.25 accepts any
  // string, so the envelope's raw JSON would come back as the answer.
  const envelope = unwrapEnvelopeText(rawValue, schema);
  if (envelope) {
    return envelope;
  }

  // 1.25 Envelope-skipping recovery. The codegen always requests the
  // { response: T } envelope, and models routinely return bare T anyway.
  // Validate the raw value against the INNER schema — this is schema-
  // checked recovery, not a fail-open.
  const responseShape = (schema as any).shape?.response;
  if (responseShape && typeof responseShape.safeParse === "function") {
    const inner = responseShape.safeParse(rawValue);
    if (inner.success) {
      return success(inner.data);
    }
  }

  // 1.5 Look for { type: "object", properties: { response: { ... } } } pattern
  if (rawValue != null && rawValue.type === "object" && rawValue.properties) {
    return extractStructuredResponse(rawValue.properties, schema);
  }

  // 2. String → strip any markdown code fence, JSON.parse, then recurse.
  // Models routinely wrap JSON in a ```json … ``` fence despite being asked
  // for raw output; stripping here (before the parse) lets the strict
  // validator accept fenced JSON the same way smoltalk's lenient client
  // path does. A string that is not JSON cannot satisfy an object/wrapped
  // schema that already failed step 1.
  if (typeof rawValue === "string") {
    try {
      return extractStructuredResponse(JSON.parse(stripCodeFence(rawValue)), schema);
    } catch {
      return failure(schemaError);
    }
  }

  // 3. Null/undefined/primitive — nothing to unwrap
  if (rawValue == null || typeof rawValue !== "object") {
    return failure(schemaError);
  }

  // 4. Array with one element — unwrap
  if (Array.isArray(rawValue) && rawValue.length === 1) {
    const inner = schema.safeParse(rawValue[0]);
    if (inner.success) return success(inner.data);
  }

  // 5. Object with "response" or "properties" key — strip the wrapper and
  // recurse, so step 1's direct-match (and its envelope unwrap) does the
  // extraction. The old form indexed the validated value by the SAME key
  // again (`inner.data[key]`), which returned undefined for shapes like
  // { properties: { response: 42 } } (PR #500 review). Terminates: each
  // recursion strips one layer of a finite, acyclic provider payload.
  const wrapKeys = ["response", "properties"];
  for (const key of wrapKeys) {
    if (key in rawValue) {
      const inner = extractStructuredResponse(rawValue[key], schema);
      if (isSuccess(inner)) return inner;
    }
  }

  // 6. Object with a single key whose value matches — unwrap
  const keys = Object.keys(rawValue);
  if (keys.length === 1) {
    const inner = schema.safeParse(rawValue[keys[0]]);
    if (inner.success) return success(inner.data);
  }

  // 7. Shallow search — check every value of the object
  for (const key of keys) {
    const inner = schema.safeParse(rawValue[key]);
    if (inner.success) return success(inner.data);
  }

  // 8. Nothing matched the schema.
  return failure(schemaError);
}

// not as necessary, smoltalk does this, though only when strict = true.
// Back-compat lenient wrapper: kept because it is publicly re-exported.
// New code should use extractStructuredResponse, which can say NO.
export function extractResponse(rawValue: any, schema: any): any {
  const extracted = extractStructuredResponse(rawValue, schema);
  if (isSuccess(extracted)) {
    return extracted.value;
  }
  return rawValue;
}

export function createReturnObject<T>({
  result,
  globals,
}: {
  result: { data: T; messages?: ThreadStore };
  globals: GlobalStore;
}): RunNodeCoreResult<T> {
  // Note: we're *not* using structuredClone here because structuredClone
  // doesn't call `toJSON`, so it's not cloning our message objects correctly.
  return JSON.parse(
    JSON.stringify(
      {
        messages: result.messages,
        data: result.data,
      },
      nativeTypeReplacer,
    ),
    nativeTypeReviver,
  );
}

export type ModelUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Tokens read back from an existing cache entry. */
  cachedInputTokens: number;
  /** Tokens written to a new cache entry. */
  cacheCreationInputTokens: number;
  cost: number;
};

/**
 * Read one counter off a token-stats object. Every place that reads these
 * slots goes through here, so "what does a missing or broken counter mean"
 * is answered once.
 *
 * There are two ways a slot can fail to hold a number, and they are not the
 * same thing.
 *
 * MISSING (`undefined` / `null`) is ordinary and reads as zero in silence.
 * Stats restored from a checkpoint written before a field existed have no
 * key for it, a provider that does not do prompt caching never reports a
 * cache count, and a fresh per-model entry starts life without the keys that
 * `updateTokenStats` has not written yet.
 *
 * PRESENT BUT NOT A FINITE NUMBER is a bug, and gets said out loud.
 * `updateTokenStats` is the only writer and only ever writes numbers, so a
 * string or an object in one of these slots means either the stats object
 * was corrupted upstream, or a provider returned a non-number in its usage /
 * cost payload — which nothing enforces at runtime, since the `number |
 * undefined` parameter types are erased. NaN lands here too: it is the
 * signature of an earlier `undefined + n`, and it would otherwise spread to
 * every total it touches.
 *
 * Both cases read as zero, because the alternative is throwing, and every
 * caller of this is a cost display, a REPL footer, or a log line. None of
 * them is worth taking a run down for. Warning is what keeps the second case
 * from hiding: the totals will be short by whatever the slot held, and the
 * message says so.
 */
function counterValue(value: unknown, where: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  console.warn(
    `[agency] token stats: ${where} holds ${String(value)}, which is not a ` +
      `finite number. Counting it as 0 — the reported totals will be short ` +
      `by whatever it held. Only updateTokenStats writes these slots, so ` +
      `this means the stats object or a provider's usage payload is wrong.`,
  );
  return 0;
}

/**
 * Normalize the raw `__tokenStats.models` map into a typed, defensively
 * narrowed array sorted by cost descending (model name as the tiebreak).
 * Single source of truth for reading the per-model breakdown — shared by
 * std::thread's `getModelCosts` and the REPL footer's token snapshot so
 * the field narrowing and ordering live in one place.
 */
export function normalizeModelUsage(rawModels: unknown): ModelUsage[] {
  if (!rawModels || typeof rawModels !== "object") return [];
  const out: ModelUsage[] = [];
  for (const [model, v] of Object.entries(rawModels as Record<string, any>)) {
    // The label names the model, so a warning points at the entry to look at
    // rather than just the field name.
    const read = (key: keyof ModelUsage | "totalCost") =>
      counterValue(v?.[key], `models.${model}.${key}`);
    out.push({
      model,
      inputTokens: read("inputTokens"),
      outputTokens: read("outputTokens"),
      cachedInputTokens: read("cachedInputTokens"),
      cacheCreationInputTokens: read("cacheCreationInputTokens"),
      cost: read("totalCost"),
    });
  }
  out.sort((a, b) => b.cost - a.cost || (a.model < b.model ? -1 : 1));
  return out;
}

/** The token-usage fields `updateTokenStats` reads (all optional — providers
 *  vary, and a free/local model has no cost). */
type StatUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  totalTokens?: number;
};
type StatCost = {
  inputCost?: number;
  outputCost?: number;
  cachedInputCost?: number;
  cacheCreationInputCost?: number;
  totalCost?: number;
};

/** Add to one counter on a token-stats object.
 *
 *  Both sides go through `counterValue`, which is where "missing is fine,
 *  malformed is a bug worth saying out loud" is decided. The target side
 *  catches a slot an older checkpoint never wrote; the incoming side catches
 *  a provider handing back something that is not a number in its usage or
 *  cost payload.
 *
 *  Values are `unknown` rather than `number` because `tokenStats.cost` holds
 *  `currency: "USD"` next to its counters, so the object this walks is not
 *  uniformly numeric and a `Record<string, number>` would be claiming
 *  otherwise. */
function addTo(target: Record<string, unknown>, key: string, amount: unknown): void {
  target[key] = counterValue(target[key], key) + counterValue(amount, `${key} (incoming)`);
}

export function updateTokenStats(args: {
  globals: GlobalStore;
  usage: StatUsage | null | undefined;
  cost?: StatCost | null;
  model?: string;
}): void {
  const { globals, usage, model } = args;
  // `usage` is required, but `cost` may legitimately be absent: a free/local
  // model (e.g. llama-cpp) has no pricing, so the completion carries token
  // usage with no cost. Treat a missing cost as zero rather than dropping the
  // usage — otherwise the agent footer shows ↑0 ↓0 and no model name.
  if (!usage) return;
  const cost = args.cost ?? {};
  const tokenStats = globals.get(GlobalStore.INTERNAL_MODULE, "__tokenStats");
  // Accumulate a per-model usage breakdown. Every LLM call (including
  // subagent/tool branches, which pointer-share this object) lands here,
  // so the footer can list which models a turn touched and `/cost` can
  // attribute spend per model. Defensive against an absent `models` slot
  // for token-stats objects restored from older checkpoints.
  if (model) {
    // Null-prototype so a provider-supplied model name like `__proto__` becomes
    // a plain own key instead of mutating the object's prototype. Migrate a
    // plain-`{}` map (fresh or restored-from-JSON) the first time we write.
    if (!tokenStats.models || Object.getPrototypeOf(tokenStats.models) !== null) {
      tokenStats.models = Object.assign(Object.create(null), tokenStats.models);
    }
    const m =
      tokenStats.models[model] ??
      (tokenStats.models[model] = { inputTokens: 0, outputTokens: 0, totalCost: 0 });
    addTo(m, "inputTokens", usage.inputTokens);
    addTo(m, "outputTokens", usage.outputTokens);
    addTo(m, "cachedInputTokens", usage.cachedInputTokens);
    addTo(m, "cacheCreationInputTokens", usage.cacheCreationInputTokens);
    addTo(m, "totalCost", cost.totalCost);
  }
  // Cache reads and cache writes are tracked separately from ordinary input.
  // Without them the breakdown does not reconcile with its own total: on a
  // long agent run most of the money goes to cache writes, and most of the
  // tokens to cache reads, so a report of input + output alone can account
  // for well under half the bill.
  addTo(tokenStats.usage, "inputTokens", usage.inputTokens);
  addTo(tokenStats.usage, "outputTokens", usage.outputTokens);
  addTo(tokenStats.usage, "cachedInputTokens", usage.cachedInputTokens);
  addTo(tokenStats.usage, "cacheCreationInputTokens", usage.cacheCreationInputTokens);
  addTo(tokenStats.usage, "totalTokens", usage.totalTokens);

  addTo(tokenStats.cost, "inputCost", cost.inputCost);
  addTo(tokenStats.cost, "outputCost", cost.outputCost);
  addTo(tokenStats.cost, "cachedInputCost", cost.cachedInputCost);
  addTo(tokenStats.cost, "cacheCreationInputCost", cost.cacheCreationInputCost);
  addTo(tokenStats.cost, "totalCost", cost.totalCost);
}
