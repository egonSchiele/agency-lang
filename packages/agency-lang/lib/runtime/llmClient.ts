import type {
  Message,
  PromptResult,
  ReasoningEffort,
  Result,
  SmolConfig,
  StreamChunk,
} from "smoltalk";
import * as smoltalk from "smoltalk";
import type { ZodType } from "zod";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_IMAGE_MODEL } from "../constants.js";
import type { HostSettings } from "../host/host.js";

export type ToolDefinition = {
  name: string;
  description?: string;
  schema: ZodType;
};

export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, any>;
};

export type PromptConfig = {
  messages: Message[];
  tools?: ToolDefinition[];
  /** Tools declared hidden: sent so a later message can switch one on
   *  without a cache miss. A client with no hidden tools ignores them and
   *  sends `tools` as usual. See docs/dev/runtime/tool-lists.md. */
  hiddenTools?: ToolDefinition[];
  /** Server-side hosted tools to enable for this call, by capability name
   *  (e.g. ["web_search"]). Distinct from `tools` (client functions): hosted
   *  tools run on the provider and return results inline. A client that does
   *  not support hosted tools simply ignores this field. */
  hostedTools?: string[];
  maxTokens?: number;
  temperature?: number;
  responseFormat?: ZodType;
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
  };
  reasoningEffort?: ReasoningEffort;
  logprobs?: { top?: number };
  /** Per-provider key map (same shape as `SmolConfig["apiKey"]`). No bare-string
   *  shorthand — that would route a key to `openAi` regardless of the actual
   *  provider. See `toSmolConfig`. */
  apiKey?: SmolConfig["apiKey"];
  model?: string;
  provider?: string;
  /** `"decision"` makes this a decision call and `"text"` a text call,
   *  whatever the registry says. Read by `isDecisionCall`; never sent to
   *  smoltalk. */
  type?: "decision" | "text";
  metadata?: Record<string, any>;
  /** The module of the Agency code making the call. The runtime sets it.
   *  The deterministic test client picks its mock queue by it; a real
   *  client ignores it, and it is never sent to a provider. */
  moduleId?: string;
  abortSignal?: AbortSignal;
  hooks?: Partial<{
    onStart: (config: PromptConfig) => void;
    onToolCall: (toolCall: ToolCall) => void;
    onEnd: (result: PromptResult) => void;
    onError: (error: Error) => void;
  }>;
};

/**
 * Embedding config and result. We reuse smoltalk's types directly here
 * — there's no benefit to a parallel runtime-neutral shape since
 * the registered client always speaks one provider's protocol anyway,
 * and smoltalk's type covers the fields every provider cares about
 * (provider-specific api keys, dimensions, etc.).
 *
 * The LLMClient interface uses `Partial<smoltalk.EmbedConfig>` so the
 * `model` field can be left unset — the client fills in a sensible
 * default rather than forcing every caller to specify it.
 */
export type EmbedConfig = smoltalk.EmbedConfig;
export type EmbedResult = smoltalk.EmbedResult;

// The single image type surface — custom-client authors and the std::image
// helper import these from here rather than reaching into smoltalk directly.
export type ImageConfig = smoltalk.ImageConfig;
export type ImageGenResult = smoltalk.ImageGenResult;
export type ImageInput = smoltalk.ImageInput;
export type ImageRef = smoltalk.ImageRef;

// The single audio (speech-to-text / text-to-speech) type surface. Result and
// input types are re-exported unchanged from smoltalk; the *request* configs are
// DERIVED aliases (not raw re-exports) so Agency owns which fields are required.
//
// The `.agency` signatures (stdlib/speech.agency) resolve model/voice/format to
// non-empty values before dispatch, so those become REQUIRED here — a client can
// never fall back to its own defaults (see plan §8). Cancellation travels as a
// separate `signal` argument on the methods below, never inside the config, so
// there is exactly one authoritative cancellation channel.
// The decision-model surface (Jev, Laya). Types come from smoltalk unchanged;
// the runtime imports them from here, never from smoltalk directly.
export type DecisionState = smoltalk.DecisionState;
export type DecisionQuestion = smoltalk.DecisionQuestion;
export type DecisionAnswer = smoltalk.DecisionAnswer;
/** `moduleId` is the module of the Agency code making the call, as on
 *  `PromptConfig`. It is never sent to a provider. */
export type DecideConfig = smoltalk.DecideConfig & { moduleId?: string };
export type DecideResult = smoltalk.DecideResult;

export type TranscriptionResult = smoltalk.TranscriptionResult;
export type SpeechResult = smoltalk.SpeechResult;
/** A source for audio bytes: a local path, a URL, or inline bytes/base64. */
export type AudioInput = smoltalk.BlobRef;

export type TranscribeConfig = Omit<smoltalk.TranscribeOptions, "model" | "abortSignal"> & {
  model: string;
};
export type SpeakConfig = Omit<
  smoltalk.SpeakOptions,
  "model" | "voice" | "format" | "abortSignal"
> & {
  model: string;
  voice: string;
  format: NonNullable<smoltalk.SpeakOptions["format"]>;
};

/**
 * Provider-neutral view of an error thrown by an `LLMClient`. Lets agency's
 * retry classifier decide policy without importing any provider SDK. The
 * client adapter (which knows its provider's error shapes) populates this.
 *
 * All fields except `message` are optional, so a custom client can supply as
 * little as it knows. Classification (`lib/runtime/llmRetry.ts`) prefers
 * `kind` when set, then `status`, then falls back to message-matching on
 * `message`.
 */
export type NormalizedLLMError = {
  /** HTTP status, when the error came from an HTTP response. */
  status?: number;
  /** Server-requested retry delay (ms), already parsed (e.g. from
   *  `retry-after` / `retry-after-ms` headers) by the client. */
  retryAfterMs?: number;
  /** Provider classifications the client recognizes. All are provider-neutral;
   *  a custom client can populate any subset. Retryable: `rateLimit`,
   *  `overloaded`, `requestTimeout`. Terminal: `contentPolicy`,
   *  `contextWindow`, `structuredOutput`, `auth`, `quota` (the account's
   *  allowance or credit is used up: often a 429, but waiting won't help).
   *  Undefined for unclassified errors — agency falls back to `status`,
   *  then `message`. */
  kind?:
    | "contentPolicy"
    | "contextWindow"
    | "structuredOutput"
    | "requestTimeout"
    | "rateLimit"
    | "overloaded"
    | "auth"
    | "quota";
  /** The provider's machine-readable error code, such as OpenAI's
   *  `insufficient_quota`, so an app can pick the right recovery. */
  code?: string;
  /** The request field the provider blamed, when it named one. */
  param?: string;
  /** Human-readable message (always present). */
  message: string;
};

/**
 * The pluggable LLM transport. Agency ships `SmoltalkClient` as the default,
 * but anything implementing this shape can be swapped in via
 * `ctx.llmClient`. The only smoltalk-specific surface is the message / chunk
 * shapes (`Message`, `PromptResult`, `StreamChunk`, `EmbedConfig`,
 * `EmbedResult`) which we re-export from smoltalk for convenience.
 *
 * `normalizeError` is optional. When absent, agency's retry layer falls back
 * to `{ message: String(err) }` — meaning it can only classify errors by
 * matching keywords in the message (`ECONNRESET`, `terminated`, etc.). A
 * client that wants status-based or typed classification should implement
 * `normalizeError` and populate the `NormalizedLLMError` fields it knows
 * about. No retry semantics are baked in here — the policy lives entirely
 * in `lib/runtime/llmRetry.ts`.
 */
export type LLMClient = {
  text(config: PromptConfig): Promise<Result<PromptResult>>;
  textStream(config: PromptConfig): AsyncGenerator<StreamChunk>;
  /** Generate embeddings for one or more inputs. Returning a failure
   *  Result lets callers (e.g. memory Tier 2) silently skip rather
   *  than crash when a client doesn't support embeddings. */
  embed(input: string | string[], config?: Partial<EmbedConfig>): Promise<Result<EmbedResult>>;
  /** Generate an image. Optional — clients that don't support it omit the
   *  method; callers (std::image) surface a failure Result. */
  image?(input: ImageInput, config?: Partial<ImageConfig>): Promise<Result<ImageGenResult>>;
  /** Speech-to-text. Optional — clients that don't support it omit the method;
   *  the std::speech wrapper throws a clear "unsupported client" error. `config`
   *  is COMPLETE (model required — see TranscribeConfig); the client must not
   *  inject its own defaults. `signal` is the sole cancellation channel: once
   *  dispatch starts, an abort must reject promptly with `signal.reason` (a
   *  resolved failure Result means a non-cancellation failure). */
  transcribe?(
    source: AudioInput,
    config: TranscribeConfig,
    signal: AbortSignal,
  ): Promise<Result<TranscriptionResult>>;
  /** Text-to-speech. Optional — same contract as `transcribe`: complete config
   *  (model/voice/format required), `signal` the sole cancellation channel. */
  speak?(text: string, config: SpeakConfig, signal: AbortSignal): Promise<Result<SpeechResult>>;
  /** Ask a decision model (Jev, Laya) typed questions about a state. Optional:
   *  a client with no decision model omits it, and a decision call then fails
   *  with a clear message. Same contract as `transcribe`: complete config, and
   *  `signal` is the only cancellation channel. */
  decide?(
    state: DecisionState,
    questions: Record<string, DecisionQuestion>,
    config: DecideConfig,
    signal: AbortSignal,
  ): Promise<Result<DecideResult>>;
  /** Translate an error this client threw into provider-neutral fields for
   *  agency's retry classifier. Optional — agency falls back to `{ message }`
   *  when omitted, which still works (message-pattern matching) but loses
   *  status- and `kind`-based classification. */
  normalizeError?(err: unknown): NormalizedLLMError;
};

/** The variable each provider's API key is read from, by the slot it
 *  fills in smoltalk's `apiKey` map. The same table smoltalk's own
 *  `resolveApiKey` keeps (`lib/util/provider.ts` there); the test in
 *  `llmClient.test.ts` reads that file and checks the two agree. The
 *  runtime reads these through the host so a browser page, where smoltalk's
 *  own `env()` answers nothing, gets its keys from the variables the app
 *  passed to `browserHost`. */
export const PROVIDER_KEY_VARIABLES: Record<string, string> = {
  openAi: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openRouter: "OPENROUTER_API_KEY",
  deepInfra: "DEEPINFRA_API_KEY",
  liteLlm: "LITELLM_API_KEY",
  openAiCompat: "OPENAI_COMPAT_API_KEY",
  groq: "GROQ_API_KEY",
  typesafe: "TYPESAFE_API_KEY",
};

/** Short-lived credentials, by the slot they fill in smoltalk's `apiKey`
 *  map. `openAiSubscription` is a ChatGPT access token for the
 *  `openai-subscription` provider; it lasts an hour, and the app that signed
 *  the user in refreshes it. Each is read from the run's host on every call,
 *  like a key. Unlike a key, it is never baked into a compiled module (a
 *  baked token would win over the host's fresh one and expire) and never
 *  saved in the keyring as an API key, so it is kept out of
 *  `PROVIDER_KEY_VARIABLES`. */
export const PROVIDER_TOKEN_VARIABLES: Record<string, string> = {
  openAiSubscription: "OPENAI_SUBSCRIPTION_TOKEN",
};

/** The keys and tokens the host's settings hold, as smoltalk's `apiKey`
 *  map. A variable that is unset or empty leaves its slot out, so a key
 *  the caller passed is never shadowed by nothing. */
export function apiKeysFromSettings(settings: HostSettings): NonNullable<SmolConfig["apiKey"]> {
  const variables = { ...PROVIDER_KEY_VARIABLES, ...PROVIDER_TOKEN_VARIABLES };
  const keys: Record<string, string> = {};
  for (const slot of Object.keys(variables)) {
    const value = settings.read(variables[slot]);
    if (value) {
      keys[slot] = value;
    }
  }
  return keys;
}

/** `config` with the run's host's keys underneath its own: a key from
 *  agency.json or the call wins over the host's. Every model call goes
 *  through this with the run's host before it reaches the client, so a
 *  browser page's keys, which smoltalk's own `env()` cannot see, arrive the
 *  same way a Node process's environment does.
 *
 *  An empty slot in `config.apiKey` counts as unset. The generated header
 *  reads the same variables through the module's default host when the
 *  module loads and bakes `""` for each one it does not find; in a page
 *  that is every slot, since the app's variables arrive later, on the host
 *  it passes to the node. The config is returned as is when the host holds
 *  no key. */
export function withHostKeys<T extends { apiKey?: SmolConfig["apiKey"] }>(
  settings: HostSettings,
  config: T,
): T {
  const hostKeys = apiKeysFromSettings(settings);
  if (Object.keys(hostKeys).length === 0) {
    return config;
  }
  const own: Record<string, string> = {};
  for (const slot of Object.keys(config.apiKey ?? {})) {
    const value = config.apiKey?.[slot];
    if (value) {
      own[slot] = value;
    }
  }
  return { ...config, apiKey: { ...hostKeys, ...own } };
}

export class SmoltalkClient implements LLMClient {
  // Cancellation on the text paths follows the same contract as transcribe/
  // speak below: an aborted call REJECTS with the branch reason, so the retry
  // classifier sees the runtime's abort cause (e.g. callTimeout → retryable)
  // instead of a resolved failure/success it would record as a completion.
  //
  // Two aborted shapes must convert, detected by our OWN signal:
  //  - a resolved failure (smoltalk's `failure("Request was aborted")`);
  //  - a resolved success carrying NO content — smoltalk-llama-cpp sets
  //    `stopOnAbortSignal`, so node-llama-cpp resolves an aborted generation
  //    with the partial response, and a response that never left its thinking
  //    segment drains to `output: null`. Recording that as a success writes a
  //    null assistant turn into thread history and defeats the timeout retry.
  // A success that carries real output or tool calls keeps its success + cost
  // even when the signal aborted a tick later (the late-abort race).
  async text(config: PromptConfig): Promise<Result<PromptResult>> {
    const result = await smoltalk.text({ ...toSmolConfig(config), stream: false });
    if (!result.success || isEmptyPromptResult(result.value)) {
      rejectIfAborted(config.abortSignal);
    }
    return result;
  }

  async *textStream(config: PromptConfig): AsyncGenerator<StreamChunk> {
    for await (const chunk of smoltalk.text({
      ...toSmolConfig(config),
      stream: true,
    })) {
      // Same policy as text(): an error chunk or an empty final result on an
      // aborted call surfaces as the cancellation, not as a normal chunk.
      if (
        chunk.type === "error" ||
        chunk.type === "timeout" ||
        (chunk.type === "done" && isEmptyPromptResult(chunk.result))
      ) {
        rejectIfAborted(config.abortSignal);
      }
      yield chunk;
    }
  }

  async embed(
    input: string | string[],
    config?: Partial<EmbedConfig>,
  ): Promise<Result<EmbedResult>> {
    // Default to an embedding model — chat model defaults (e.g.
    // gpt-4o-mini) would be rejected by smoltalk.embed.
    return smoltalk.embed(input, {
      model: DEFAULT_EMBEDDING_MODEL,
      ...config,
    });
  }

  async image(input: ImageInput, config?: Partial<ImageConfig>): Promise<Result<ImageGenResult>> {
    // `model` first so an explicit config.model overrides the default.
    return smoltalk.image(input, {
      model: DEFAULT_IMAGE_MODEL,
      ...config,
    } as ImageConfig);
  }

  // Thin adapter: pass the complete config through (the wrapper already resolved
  // every required field — see plan §8) with the branch abort signal as smoltalk's
  // `abortSignal`. No defaults, no routing policy here.
  //
  // smoltalk never throws for audio: on cancellation it resolves a distinguishable
  // `failure("Request was aborted")`. The `LLMClient` contract (plan §5) is instead
  // "cancellation REJECTS with the branch reason; a resolved failure means a
  // non-cancellation failure" — so on a FAILURE result `rejectIfAborted` converts
  // an aborted outcome into a rejection carrying `signal.reason` (detected by our
  // OWN signal, not by string-matching smoltalk's message). We only do this when
  // the result FAILED: a request that raced to a real success before a late abort
  // keeps its success + real cost, rather than being discarded as a cancellation.
  // meteredDispatch then records exactly one unresolved attempt for the rejection.
  async transcribe(
    source: AudioInput,
    config: TranscribeConfig,
    signal: AbortSignal,
  ): Promise<Result<TranscriptionResult>> {
    const result = await smoltalk.transcribe(source, {
      ...config,
      abortSignal: signal,
    });
    if (!result.success) rejectIfAborted(signal);
    return result;
  }

  async speak(
    text: string,
    config: SpeakConfig,
    signal: AbortSignal,
  ): Promise<Result<SpeechResult>> {
    const result = await smoltalk.speak(text, { ...config, abortSignal: signal });
    if (!result.success) rejectIfAborted(signal);
    return result;
  }

  async decide(
    state: DecisionState,
    questions: Record<string, DecisionQuestion>,
    config: DecideConfig,
    signal: AbortSignal,
  ): Promise<Result<DecideResult>> {
    const { moduleId: _moduleId, ...smolConfig } = config;
    const result = await smoltalk.decide(state, questions, { ...smolConfig, abortSignal: signal });
    if (!result.success) {
      rejectIfAborted(signal);
    }
    return result;
  }

  normalizeError(err: unknown): NormalizedLLMError {
    if (!(err instanceof smoltalk.SmolError)) {
      let message: string;
      if (err instanceof Error) {
        message = err.message;
      } else {
        message = String(err);
      }
      // A plain error may still carry an HTTP status (the decision branch
      // sets one from smoltalk's failure text), which lets a 429 or 5xx from
      // a decision endpoint retry the way a text call's does.
      const status = (err as { status?: unknown } | null)?.status;
      if (typeof status === "number") {
        return { message, status };
      }
      return { message };
    }

    // smoltalk 0.4.2 already exposes `status`, `retryAfterMs`, and typed
    // subclasses for the standard provider failures — read them through
    // rather than re-parsing headers or sniffing status codes ourselves.
    const normalized: NormalizedLLMError = { message: err.message };
    if (err.status !== undefined) {
      normalized.status = err.status;
    }
    if (err.retryAfterMs !== undefined) {
      normalized.retryAfterMs = err.retryAfterMs;
    }
    if (err.code !== undefined) {
      normalized.code = err.code;
    }
    if (err.param !== undefined) {
      normalized.param = err.param;
    }
    if (err instanceof smoltalk.SmolQuotaError) {
      normalized.kind = "quota";
    } else if (err instanceof smoltalk.SmolContentPolicyError) {
      normalized.kind = "contentPolicy";
    } else if (err instanceof smoltalk.SmolContextWindowExceededError) {
      normalized.kind = "contextWindow";
    } else if (err instanceof smoltalk.SmolStructuredOutputError) {
      normalized.kind = "structuredOutput";
    } else if (err instanceof smoltalk.SmolTimeoutError) {
      normalized.kind = "requestTimeout";
    } else if (err instanceof smoltalk.SmolRateLimitError) {
      normalized.kind = "rateLimit";
    } else if (err instanceof smoltalk.SmolOverloadedError) {
      normalized.kind = "overloaded";
    } else if (err instanceof smoltalk.SmolAuthError) {
      normalized.kind = "auth";
    }
    return normalized;
  }
}

/** True when an LLM result carries nothing a caller could use — no visible
 *  output, no tool calls, and no hosted-tool results. Only consulted when
 *  deciding whether an aborted call's resolved "success" is really a
 *  cancellation (see text/textStream). */
function isEmptyPromptResult(result: PromptResult): boolean {
  return (
    !result.output &&
    (result.toolCalls?.length ?? 0) === 0 &&
    (result.hostedToolResults?.length ?? 0) === 0
  );
}

/** If the branch signal has aborted, throw its reason UNCHANGED so cancellation
 *  surfaces as the runtime's abort cause rather than smoltalk's resolved
 *  `failure("Request was aborted")`. Identity is preserved — `abort()` accepts
 *  strings/objects/null and that can matter to race/cancellation handling — and
 *  a reason is synthesized ONLY when genuinely `undefined` (an explicit `null`
 *  is a valid reason and is preserved). See the adapters. */
function rejectIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    if (signal.reason !== undefined) {
      throw signal.reason;
    }
    throw new Error("Request was aborted");
  }
}

/** Convert agency's PromptConfig into smoltalk's SmolConfig.
 *  The nested `apiKey` map (every provider's key) and `baseUrl` arrive via
 *  `...metadata` (the merged smoltalk client config) and MUST be preserved —
 *  replacing `apiKey` wholesale here would clobber non-OpenAI / hosted-provider
 *  keys. A per-call `apiKey` object merges over the metadata map, overriding
 *  only the provider slots it names. */
export function toSmolConfig(config: PromptConfig): Omit<SmolConfig, "stream"> {
  const {
    messages,
    tools,
    responseFormat,
    abortSignal,
    model,
    apiKey,
    maxTokens,
    temperature,
    provider,
    thinking,
    reasoningEffort,
    logprobs,
    metadata,
    hostedTools,
    hiddenTools,
  } = config;

  const metaApiKey = (metadata as { apiKey?: SmolConfig["apiKey"] } | undefined)?.apiKey;
  // `type` picks the dispatch path and is not a smoltalk option.
  const { type: _type, ...forwarded } = metadata ?? {};
  return {
    ...forwarded,
    messages,
    // Never `strict`. With smoltalk's default of strict off, a provider
    // accepts an argument key that is not in the schema, and the runtime
    // renames a parameter alias (`url` for `baseUrl`) to the parameter.
    // A strict schema would have the provider refuse the alias first.
    // See docs/dev/language/parameter-aliases.md.
    tools,
    responseFormat,
    abortSignal,
    model,
    maxTokens,
    temperature,
    provider,
    thinking,
    reasoningEffort,
    logprobs,
    hostedTools,
    ...(hiddenTools && { hiddenTools }),
    ...(apiKey ? { apiKey: { ...metaApiKey, ...apiKey } } : {}),
  } as Omit<SmolConfig, "stream">;
}
