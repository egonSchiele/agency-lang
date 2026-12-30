/**
 * `llm`: a model call made from TypeScript, for the runtime and the standard
 * library. `std::thread` uses it to summarize a thread that closes.
 *
 * The call takes part in the run like an `llm(...)` in Agency code: it uses
 * the run's client, and its cost, its thread messages and its events are
 * recorded. Both end up in `runPrompt`.
 *
 * It is not on `agency.*`. A guard can stop the call to ask for more budget,
 * and then `llm` returns the interrupts as its value. A TypeScript helper that
 * used that value would lose the question (issue #1759). The caller in
 * `std::thread` runs in a callback, which cannot pause, so a trip there is
 * thrown.
 *
 * Differences from an `llm(...)` in Agency code:
 *  - It has no tools. The tool registry belongs to a compiled module.
 *  - `opts.model` applies to this call only. The next call without it uses the
 *    client's default.
 *
 * It reads the run with `getRuntimeContext()`, so call it before the calling
 * function's first `await`.
 */
import type { z } from "zod";
import type { UserContentInput } from "smoltalk";
import type { CallConfig, LlmBaseUrls } from "./llmConfig.js";
import { runPrompt } from "./prompt.js";
import type { RetryConfig } from "./llmRetry.js";
import type { MessageThread } from "./state/messageThread.js";
import { getRuntimeContext } from "./asyncContext.js";
import type { ResultFailure } from "./result.js";

/**
 * Options for `llm`. Extends `RetryConfig` (single source of truth for
 * `retries` / `timeout` / `backoff`, shared with `LlmDefaults` and the type-
 * checker's `llmOptions` shape) so adding a resilience field in one place
 * doesn't require updating three.
 */
export type LlmOpts<S extends z.ZodSchema = z.ZodSchema> = RetryConfig & {
  /** Override the model for this call only. Does NOT mutate the
   *  active LLM client config; the override applies to this single
   *  prompt. Later `llm` calls without `opts.model` use
   *  the client's default. */
  model?: string;
  /** Provider for this call, such as "openai-compat" or "typesafe". */
  provider?: string;
  /** `"decision"` sends this call to a decision model's API, `"text"` to
   *  the chat API, whatever the registry lists the model as. The same words
   *  as the `type` on a smoltalk registry entry. */
  type?: "decision" | "text";
  /** Override only the named providers' URLs for this call. */
  baseUrl?: LlmBaseUrls;
  /** Cap on generated output tokens for this call. Maps to the
   *  provider's `maxTokens`. Set it whenever the expected output is
   *  small and bounded (labels, summaries): without a cap, a model
   *  that fails to emit its stop token — small local models under a
   *  structured-output grammar are the common case — generates until
   *  its context window fills. */
  maxTokens?: number;
  /** Structured-output schema. Maps to `runPrompt`'s `responseFormat`.
   *  When set, the response is parsed and the call returns
   *  `z.infer<S>` instead of the raw string content. */
  schema?: S;
  /** Override the thread the prompt + response are appended to.
   *  Default: the active thread on the current `ThreadStore`. */
  thread?: MessageThread;
};

/** `prompt` is a string, or an array of text strings and image()/file()
 *  attachments (see `std::thread`), matching smoltalk's user-message content.
 *
 *  Overloads: when `opts.schema` is provided the return type is
 *  `z.infer<S>`; otherwise it's `string`. Order matters — the
 *  schema-bearing overload must come first so TS picks it over the
 *  string-returning fallback.
 *
 *  Either form can return a failure instead: a reply that did not match
 *  the schema, or replies the output limit cut off before they held
 *  anything. Check with `isFailure` before using the value. */
export function llm<S extends z.ZodSchema>(
  prompt: string | UserContentInput,
  opts: LlmOpts<S> & { schema: S },
): Promise<z.infer<S> | ResultFailure>;
export function llm(
  prompt: string | UserContentInput,
  opts?: LlmOpts,
): Promise<string | ResultFailure>;
export async function llm(prompt: string | UserContentInput, opts: LlmOpts = {}): Promise<any> {
  const run = getRuntimeContext();
  const thread = opts.thread ?? run.threads.getOrCreateActive();
  // Build clientConfig with `model` only when explicitly overridden.
  // Passing `{ model: undefined }` would still let `runPrompt`'s merge
  // with smoltalkDefaults pick up the default, but being explicit keeps
  // the contract obvious: omit means "don't touch the model".
  const clientConfig: CallConfig = {};
  if (opts.model !== undefined) clientConfig.model = opts.model;
  if (opts.provider !== undefined) clientConfig.provider = opts.provider;
  if (opts.type !== undefined) clientConfig.type = opts.type;
  if (opts.baseUrl !== undefined) clientConfig.baseUrl = opts.baseUrl;
  if (opts.maxTokens !== undefined) clientConfig.maxTokens = opts.maxTokens;

  // Resilience options ride a dedicated `retryConfig` parameter (cleanly
  // separated from provider-shaped `clientConfig`). Pass even when all three
  // are undefined — `resolveRetryPolicy` uses `firstDefined` and just falls
  // through to branch defaults / built-ins.
  const retryConfig: RetryConfig = {
    retries: opts.retries,
    timeout: opts.timeout,
    backoff: opts.backoff,
  };

  return runPrompt(run, {
    prompt,
    messages: thread,
    responseFormat: opts.schema,
    clientConfig,
    retryConfig,
    checkpointInfo: run.callsite,
  });
}
