import { isAbortError, readCause } from "./errors.js";
import type { NormalizedLLMError } from "./llmClient.js";
import { isSuccess, type ResultValue } from "./result.js";
import type { StatelogErrorType } from "../statelog/wireTypes.js";
import { truncate } from "./truncate.js";

export type LLMRetryReason =
  | "timeout"
  | "connectionLost"
  | "streamInterrupted"
  | "rateLimit"
  | "serverError"
  | "overloaded"
  | "invalidStructuredOutput"
  | "cutOff"
  | "droppedToolCall";

export type Classification =
  | { kind: "retryable"; reason: LLMRetryReason; detail: string; retryAfterMs?: number }
  | { kind: "terminal"; detail: string }
  | { kind: "abort" };

// Transport drops arrive with no HTTP status (they fail below the response).
// Ordered most-specific-first. Matched on the lowercased message.
const TRANSPORT_PATTERNS: Array<[string, "connectionLost" | "streamInterrupted"]> = [
  ["stream ended", "streamInterrupted"],
  ["premature", "streamInterrupted"],
  ["terminated", "streamInterrupted"],
  ["http/2", "streamInterrupted"],
  ["econnreset", "connectionLost"],
  ["econnrefused", "connectionLost"],
  ["etimedout", "connectionLost"],
  ["enotfound", "connectionLost"],
  ["socket hang up", "connectionLost"],
  ["network connection was lost", "connectionLost"],
  ["network request failed", "connectionLost"],
  ["fetch failed", "connectionLost"],
  ["failed to fetch", "connectionLost"],
  // The OpenAI and Anthropic SDKs' word for any request that never
  // connected, which hides the reasons above.
  ["connection error", "connectionLost"],
];

export function classifyLlmError(err: unknown, normalized: NormalizedLLMError): Classification {
  // 1. Our own per-call deadline: retryable, reason "timeout".
  const cause = readCause(err);
  if (cause?.kind === "callTimeout") {
    return { kind: "retryable", reason: "timeout", detail: `call exceeded ${cause.limitMs}ms` };
  }

  // 2. Any OTHER abort/cancel (userInterrupt / guardTrip / raceLoser / ...): re-throw untouched.
  if (isAbortError(err)) {
    return { kind: "abort" };
  }

  // 3. Typed provider classifications the client recognized — preferred over
  // status sniffing so a custom client can signal these directly. Order
  // matters: terminal kinds short-circuit; retryable kinds reuse retryAfterMs
  // when present (e.g. for rateLimit).
  if (normalized.kind !== undefined) {
    switch (normalized.kind) {
      case "contentPolicy":
      case "contextWindow":
      case "structuredOutput":
      case "auth":
      // A used-up allowance or credit often comes as a 429, but retrying
      // can't help until the account holder adds credit or raises a limit.
      case "quota":
        return { kind: "terminal", detail: normalized.message };
      case "requestTimeout":
        // The provider SDK's own request timeout — the request didn't
        // complete; treat like a transport drop.
        return { kind: "retryable", reason: "connectionLost", detail: normalized.message };
      case "rateLimit":
        return {
          kind: "retryable",
          reason: "rateLimit",
          detail: normalized.message,
          ...(normalized.retryAfterMs !== undefined && { retryAfterMs: normalized.retryAfterMs }),
        };
      case "overloaded":
        return { kind: "retryable", reason: "overloaded", detail: normalized.message };
    }
  }

  // 4. HTTP errors — classify by status (covers clients that supply `status`
  // but not `kind`).
  if (normalized.status !== undefined) {
    return classifyByStatus(normalized);
  }

  // 5. No status: a transport drop. Message-match.
  return classifyByMessage(normalized.message);
}

function classifyByStatus(normalized: NormalizedLLMError): Classification {
  const status = normalized.status as number;
  if (status === 429) {
    if (normalized.retryAfterMs !== undefined) {
      return {
        kind: "retryable",
        reason: "rateLimit",
        detail: normalized.message,
        retryAfterMs: normalized.retryAfterMs,
      };
    }
    return { kind: "retryable", reason: "rateLimit", detail: normalized.message };
  }
  if (status === 529) {
    return { kind: "retryable", reason: "overloaded", detail: normalized.message };
  }
  if (status >= 500) {
    return { kind: "retryable", reason: "serverError", detail: normalized.message };
  }
  // Other 4xx (400 / 401 / 403 / ...): terminal.
  return { kind: "terminal", detail: normalized.message };
}

function classifyByMessage(message: string): Classification {
  const hay = message.toLowerCase();
  for (const [needle, reason] of TRANSPORT_PATTERNS) {
    if (hay.includes(needle)) {
      return { kind: "retryable", reason, detail: message };
    }
  }
  return { kind: "terminal", detail: message };
}

export type RetryPolicy = {
  /** Transport retries: the provider failed to answer (timeout, 5xx,
   *  dropped connection). Independent of validationRetries. */
  retries: number;
  timeout: number;
  backoff: { initial: number; factor: number; max: number };
  /** Validation retries: the provider answered, but the structured output
   *  failed schema validation. Each retry feeds the validation error back
   *  to the model. Independent of `retries` — setting one never affects
   *  the other. 0 disables (the default: validation retries cost tokens). */
  validationRetries: number;
};

/** Built-in policy: 2 retries, a 10-minute per-call deadline, exponential
 *  backoff (500ms × 2, capped at 10s), validation retries off. Per-call
 *  llm() options and setLlmOptions / agency.json defaults override these
 *  (see resolveRetryPolicy). */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  retries: 2,
  timeout: 600000,
  backoff: { initial: 500, factor: 2, max: 10000 },
  validationRetries: 0,
};

export type RetryDecision =
  | { kind: "propagate" } // user/abort cause — re-throw err untouched (propagates as a cancel)
  | { kind: "terminal" } // terminal provider error — re-throw err (catch ladder converts to a Failure)
  | { kind: "surfaceFailure"; reason: LLMRetryReason; detail: string; retryAfterMs?: number } // exhausted — surface a Failure
  | { kind: "retry"; delayMs: number; reason: LLMRetryReason; detail: string };

/**
 * Decide what to do with a caught LLM-call error on the given attempt. Pure —
 * no I/O, no hooks, no timers — so the whole policy table is testable in
 * isolation and the loop stays a thin driver.
 */
export function decideRetry(
  err: unknown,
  normalized: NormalizedLLMError,
  attempt: number,
  policy: RetryPolicy,
): RetryDecision {
  const c = classifyLlmError(err, normalized);
  if (c.kind === "abort") {
    return { kind: "propagate" };
  }
  if (c.kind === "terminal") {
    return { kind: "terminal" };
  }

  // c.kind === "retryable". Out of attempts → surface the residual as a Failure
  // (a plain throw the catch ladder converts — NOT an abort that aborts the run).
  if (attempt >= policy.retries) {
    return {
      kind: "surfaceFailure",
      reason: c.reason,
      detail: c.detail,
      retryAfterMs: c.retryAfterMs,
    };
  }

  return {
    kind: "retry",
    delayMs: backoffMs(c.retryAfterMs, attempt, policy),
    reason: c.reason,
    detail: c.detail,
  };
}

function backoffMs(retryAfterMs: number | undefined, attempt: number, policy: RetryPolicy): number {
  let base: number;
  if (retryAfterMs !== undefined) {
    base = retryAfterMs;
  } else {
    base = policy.backoff.initial * Math.pow(policy.backoff.factor, attempt);
  }
  return Math.min(base, policy.backoff.max);
}

export type RetryConfig = {
  retries?: number;
  timeout?: number;
  backoff?: { initial?: number; factor?: number; max?: number };
  validationRetries?: number;
};

function firstDefined<T>(...values: Array<T | undefined>): T {
  for (const value of values) {
    if (value !== undefined) {
      return value;
    }
  }
  // The last argument is always a defined default, so this is unreachable.
  return values[values.length - 1] as T;
}

/**
 * Resolve the effective policy for one call. Precedence: per-call `opts`
 * (from `llm(prompt, {...})`) → `branchDefaults` (`stack.other.llmDefaults`,
 * set per-branch by `setLlmOptions`) → DEFAULT_RETRY_POLICY. (An agency.json
 * `llm` defaults block is a future follow-up — it needs the generated
 * RuntimeContext construction to seed the bag.)
 */
export function resolveRetryPolicy(opts: RetryConfig, branchDefaults: RetryConfig): RetryPolicy {
  return {
    retries: firstDefined(opts.retries, branchDefaults.retries, DEFAULT_RETRY_POLICY.retries),
    timeout: firstDefined(opts.timeout, branchDefaults.timeout, DEFAULT_RETRY_POLICY.timeout),
    validationRetries: Math.max(
      0,
      firstDefined(
        opts.validationRetries,
        branchDefaults.validationRetries,
        DEFAULT_RETRY_POLICY.validationRetries,
      ),
    ),
    backoff: {
      initial: firstDefined(
        opts.backoff?.initial,
        branchDefaults.backoff?.initial,
        DEFAULT_RETRY_POLICY.backoff.initial,
      ),
      factor: firstDefined(
        opts.backoff?.factor,
        branchDefaults.backoff?.factor,
        DEFAULT_RETRY_POLICY.backoff.factor,
      ),
      max: firstDefined(
        opts.backoff?.max,
        branchDefaults.backoff?.max,
        DEFAULT_RETRY_POLICY.backoff.max,
      ),
    },
  };
}

/**
 * Known provider schema-limitation 400s, rethrown with guidance the user
 * can act on. Today: Anthropic structured outputs reject recursive
 * ($ref-cyclic) schemas — the raw message names zod-internal identifiers
 * ("__schema0 -> __schema0") instead of the user's type (#487; behavior
 * live-probed 2026-07-09). OpenAI and Gemini accept recursive schemas, so
 * the guidance names the provider-specific workaround. Returns null for
 * anything unrecognized (caller rethrows the original).
 */
export function enrichSchemaLimitationError(err: unknown): Error | null {
  if (!(err instanceof Error)) {
    return null;
  }
  if (!/Circular reference detected in schema definitions/.test(err.message)) {
    return null;
  }
  // Rewrite the message on the ORIGINAL instance rather than wrapping in a
  // new Error: provider metadata (e.g. SmolError.status) and the original
  // stack must survive for callers that read them.
  err.message =
    `This provider does not support recursive types as structured-output contracts. ` +
    `Parse the response yourself instead: declare the result as a string and run ` +
    `schema(YourType).parseJSON(...) on it, or switch this call to a provider that ` +
    `supports recursive schemas (OpenAI, Gemini). Provider error: ${err.message}`;
  return err;
}

export type ValidationDecision =
  | { kind: "accept"; value: unknown }
  | { kind: "surfaceFailure"; errorType: StatelogErrorType; message: string }
  | { kind: "retry"; feedback: string; reason: LLMRetryReason; detail: string };

/** The user message injected before a validation retry. The response format
 *  is still enforced by the request's responseFormat, so the message only
 *  says WHAT was wrong, not the whole schema.
 *  COUPLING: the agency-js retry tests key their mock on the literal
 *  "did not match the required output format". Rewording this string
 *  breaks those mocks loudly (they stop returning valid JSON). */
export function buildValidationRetryMessage(error: string): string {
  return (
    `Your previous response did not match the required output format. ` +
    `Validation error: ${truncate(error, 2000)}\n` +
    `Respond again. Return only the structured output, with no extra text.`
  );
}

/** Extra sentence for a validation failure the token limit caused, not the
 *  model. smoltalk maps every provider's out-of-room reason (OpenAI `length`,
 *  Anthropic `max_tokens`, Google `MAX_TOKENS`, Responses
 *  `max_output_tokens`) to the single stop reason "length". A reasoning model
 *  makes this easy to hit: thinking comes out of the same budget, so a small
 *  `maxTokens` can leave no room for a visible answer at all. */
function truncatedByTokenLimitHint(stopReason?: string): string {
  if (stopReason !== "length") {
    return "";
  }
  return (
    ` The model stopped because it hit the token limit, so this output is cut ` +
    `short rather than malformed. Raise maxTokens for this call. Note that a ` +
    `reasoning model spends the same budget on thinking before it writes ` +
    `anything you can see.`
  );
}

/** What to tell the caller about a reply that stopped with "content_filter":
 *  the model's own words when it declined, or that a filter left none. */
function refusalFailureMessage(rawContent: unknown): string {
  const words = typeof rawContent === "string" ? rawContent.trim() : "";
  if (words === "") {
    return "The provider's content filter stopped the reply before it held any text.";
  }
  return `The model declined to answer: ${JSON.stringify(truncate(words, REFUSAL_CHARS))}`;
}

/** How much of a refusal its failure quotes. */
const REFUSAL_CHARS = 500;

/**
 * Pure decision for one drained response under a structured-output schema:
 * accept it, retry with feedback, or surface a failure. The validation
 * twin of `decideRetry` — no I/O, no hooks — so the policy is testable in
 * isolation and runPrompt's loop stays a thin driver. Takes the extraction
 * ResultValue rather than running the extraction itself, so this module
 * does not import runtime/utils (import cycle) and the function stays
 * pure over data.
 *
 * The 2000/500 truncation caps differ on purpose: the feedback goes back
 * to the model (roomy); the hook detail goes to UI/telemetry (tight).
 */
export function decideValidationRetry(
  extracted: ResultValue,
  rawContent: unknown,
  attempt: number,
  policy: RetryPolicy,
  stopReason?: string,
): ValidationDecision {
  if (isSuccess(extracted)) {
    return { kind: "accept", value: extracted.value };
  }
  // Asking again for JSON does not change a refusal.
  if (stopReason === "content_filter") {
    return {
      kind: "surfaceFailure",
      errorType: "contentFilter",
      message: refusalFailureMessage(rawContent),
    };
  }
  const error = extracted.error;
  if (attempt >= policy.validationRetries) {
    const message =
      `LLM structured output failed validation: ${error}. ` +
      `Raw output (first 200 chars): ${JSON.stringify(truncate(rawContent))}` +
      truncatedByTokenLimitHint(stopReason);
    return { kind: "surfaceFailure", errorType: "structuredOutput", message };
  }
  return {
    kind: "retry",
    feedback: buildValidationRetryMessage(error),
    reason: "invalidStructuredOutput",
    detail: truncate(error, 500),
  };
}

/** How many times one `llm()` call re-sends a request whose final reply
 *  cannot be the answer: one the output limit cut off before it held any
 *  text or tool call, or one whose tool call was lost. Both reasons share
 *  this one limit. */
export const FINAL_REPLY_RETRIES = 2;

/** The user message sent with a cut-off retry. It lasts for that one request. */
export const CUT_OFF_NOTE =
  "Your last reply reached the output limit before it contained any text or tool call. " +
  "Reason more briefly, then reply or call a tool.";

/** The user message sent with a retry of a reply whose tool call was lost.
 *  It lasts for that one request. */
export const DROPPED_TOOL_CALL_NOTE =
  "Your last reply asked to call a tool, but the call could not be read, so no tool ran. " +
  "Call the tool again, and write out the whole call.";

/** Why the reply that ended the tool loop is sent again:
 *  - `cutOff`: the output limit cut it off before it held any text.
 *  - `droppedToolCall`: it stopped to call a tool, but carried no tool call.
 *    A local model server drops a call it cannot parse; mlx_lm's
 *    `ToolCallFormatter` logs "Failed to parse tool call" and goes on. */
export type FinalReplyRetryReason = "cutOff" | "droppedToolCall";

export type FinalReplyDecision =
  | { kind: "accept" }
  | { kind: "warn"; message: string }
  | { kind: "retry"; reason: FinalReplyRetryReason }
  | { kind: "surfaceFailure"; reason: FinalReplyRetryReason; message: string };

export type FinalReply = {
  stopReason: string | undefined;
  content: string | null;
  /** Retries of the final reply already sent in this llm() call, for
   *  either reason. */
  attempt: number;
  /** Whether the request offered any function tools. One at the round cap
   *  usually offers none, and asking the model to call a tool again would
   *  be asking for a tool it does not have. */
  offeredTools: boolean;
};

/** What to do with the reply that ended the tool loop, which asked for no
 *  tool calls. A reasoning model can spend its whole output budget thinking
 *  and return nothing: that reply is retried, and a reply with some text is
 *  kept with a warning. A reply that stopped to call a tool but holds no
 *  call lost the call on the way, so it is retried whatever its text says,
 *  unless the request offered no tools to call.
 *
 *  The failure messages describe the last reply, not a count: both reasons
 *  share one limit, so the replies before it may have failed the other way.
 *  See docs/dev/agents/tool-loop-guards.md. */
export function decideFinalReplyRetry(reply: FinalReply): FinalReplyDecision {
  if (reply.stopReason === "tool_use") {
    if (!reply.offeredTools) {
      return { kind: "accept" };
    }
    if (reply.attempt < FINAL_REPLY_RETRIES) {
      return { kind: "retry", reason: "droppedToolCall" };
    }
    return {
      kind: "surfaceFailure",
      reason: "droppedToolCall",
      message:
        "The model stopped to call a tool, but no tool call arrived, and the retries ran out. " +
        "Its server could not read the calls the model wrote.",
    };
  }
  if (reply.stopReason !== "length") {
    return { kind: "accept" };
  }
  if ((reply.content ?? "").trim().length > 0) {
    return {
      kind: "warn",
      message: "The model's reply reached the output limit and may be incomplete.",
    };
  }
  if (reply.attempt < FINAL_REPLY_RETRIES) {
    return { kind: "retry", reason: "cutOff" };
  }
  return {
    kind: "surfaceFailure",
    reason: "cutOff",
    message:
      "The model reached its output limit without writing any text or tool call, and the " +
      "retries ran out. Lower reasoningEffort, or raise maxTokens.",
  };
}
