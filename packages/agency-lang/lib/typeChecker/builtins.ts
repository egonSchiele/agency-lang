import type { ReasoningEffort } from "smoltalk";
import { VariableType } from "../types.js";
import { BuiltinSignature } from "./types.js";
import {
  ANY_T,
  BOOLEAN_T as boolean,
  NUMBER_T as number,
  STRING_T as string,
  NULL_T as nullT,
  VOID_T as voidT,
} from "./primitives.js";

const anyArray = { type: "arrayType", elementType: ANY_T } as const;
const stringArray = { type: "arrayType", elementType: string } as const;
/** What `llm()`'s `tools` accepts besides a list: a function that takes
 *  nothing. It returns the list, or a `Result` whose failure ends the call,
 *  so the return type is `any`; the tool loop checks for a list. */
const toolListFunction: VariableType = { type: "blockType", params: [], returnType: ANY_T };
const messageArray: VariableType = {
  type: "arrayType",
  elementType: {
    type: "objectType",
    properties: [
      { key: "role", value: string },
      { key: "content", value: ANY_T },
    ],
  },
};

/** Types for `BUILTIN_VARIABLES` (lib/config/config.ts) that the checker knows.
 *  `__dirname` is the per-module directory constant every compiled module
 *  defines (imports.mustache:38). `color` is deliberately absent — it has
 *  never been typed and typing it is unrelated scope. */
export const BUILTIN_VARIABLE_TYPES: Record<string, VariableType> = {
  __dirname: string,
};

const optional = (t: VariableType): VariableType => ({
  type: "unionType",
  types: [t, nullT],
});

/** Per-provider API-key map, mirroring `SmolConfig["apiKey"]` (see
 *  lib/runtime/llmClient.ts) and `agency.json` `client.apiKey`. Every field is
 *  optional so `{}` and any partial subset type-check. This is the ONLY form
 *  accepted by `llm()`'s `apiKey` option — a bare string is intentionally
 *  rejected so a non-OpenAI key can never be silently routed to `openAi`. */
const apiKeyObject: VariableType = {
  type: "objectType",
  properties: [
    { key: "openAi", value: optional(string) },
    { key: "google", value: optional(string) },
    { key: "anthropic", value: optional(string) },
    { key: "ollama", value: optional(string) },
    { key: "openRouter", value: optional(string) },
    { key: "deepInfra", value: optional(string) },
    { key: "liteLlm", value: optional(string) },
    { key: "openAiCompat", value: optional(string) },
    { key: "typesafe", value: optional(string) },
  ],
};

const baseUrlObject: VariableType = {
  type: "objectType",
  properties: [
    { key: "ollama", value: optional(string) },
    { key: "openRouter", value: optional(string) },
    { key: "deepInfra", value: optional(string) },
    { key: "liteLlm", value: optional(string) },
    { key: "openAiCompat", value: optional(string) },
    { key: "mlx", value: optional(string) },
    { key: "typesafe", value: optional(string) },
    { key: "laya", value: optional(string) },
  ],
};

const stringLiterals = (...values: string[]): VariableType => ({
  type: "unionType",
  types: values.map((value) => ({ type: "stringLiteralType", value })),
});

/** Mirrors smoltalk's `OpenRouterProviderPreferences`. */
const openRouterProviderObject: VariableType = {
  type: "objectType",
  properties: [
    { key: "order", value: optional(stringArray) },
    { key: "only", value: optional(stringArray) },
    { key: "ignore", value: optional(stringArray) },
    { key: "allowFallbacks", value: optional(boolean) },
    { key: "requireParameters", value: optional(boolean) },
    { key: "dataCollection", value: optional(stringLiterals("allow", "deny")) },
    { key: "sort", value: optional(stringLiterals("price", "throughput", "latency")) },
    { key: "quantizations", value: optional(stringArray) },
  ],
};

/** `llm()`'s `warnAtRoundsLeft` option. See `WarnAtRoundsLeft` in
 *  lib/runtime/roundWarning.ts. */
const warnAtRoundsLeftObject: VariableType = {
  type: "objectType",
  properties: [
    { key: "remaining", value: optional(number) },
    { key: "text", value: optional(string) },
    { key: "finalWarning", value: optional(boolean) },
    { key: "finalWarningText", value: optional(string) },
  ],
};

/** `llm()`'s `openRouter` option. */
const openRouterObject: VariableType = {
  type: "objectType",
  properties: [{ key: "provider", value: optional(openRouterProviderObject) }],
};

/** `llm()`'s `reasoningEffort` values. The record type makes this fail to
 *  compile when smoltalk adds or removes a level. `ReasoningEffort` in
 *  stdlib/llm.agency is the same list for Agency code. */
const REASONING_EFFORTS: Record<ReasoningEffort, true> = {
  none: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

/**
 * Options accepted by `llm()`'s second argument. Mirrors the user-facing
 * fields of smoltalk's PromptConfig (lib/runtime/llmClient.ts) — the runtime
 * forwards everything to smoltalk. `metadata` accepts arbitrary shape, so
 * we type it as optional `any` and skip structural checking.
 */
const llmOptionProperties: { key: string; value: VariableType }[] = [
  { key: "model", value: optional(string) },
  { key: "provider", value: optional(string) },
  // "decision" sends a typed call to the model's decision API, "text" to its
  // chat API. Per call only: not in `setLlmOptions`. See `isDecisionCall`.
  { key: "type", value: optional(stringLiterals("decision", "text")) },
  // Per-provider key map only (see `apiKeyObject`) — no bare-string
  // shorthand, so a key is never silently routed to the wrong provider.
  // Runtime: `toSmolConfig`.
  { key: "apiKey", value: optional(apiKeyObject) },
  { key: "baseUrl", value: optional(baseUrlObject) },
  { key: "maxTokens", value: optional(number) },
  { key: "temperature", value: optional(number) },
  { key: "stream", value: optional(boolean) },
  {
    key: "reasoningEffort",
    value: optional(stringLiterals(...Object.keys(REASONING_EFFORTS))),
  },
  {
    key: "thinking",
    value: optional({
      type: "objectType",
      properties: [
        { key: "enabled", value: boolean },
        { key: "budgetTokens", value: optional(number) },
      ],
    }),
  },
  {
    key: "logprobs",
    value: optional({
      type: "objectType",
      properties: [{ key: "top", value: optional(number) }],
    }),
  },
  // The MLX chat server's limits on a reply that goes in circles. See
  // `ReplyLimits` in lib/stdlib/llm.ts; `setLlmOptions` sets the same
  // per-branch.
  {
    key: "replyLimits",
    value: optional({
      type: "objectType",
      properties: [
        { key: "hedgeLimit", value: optional(number) },
        { key: "repeatLimit", value: optional(number) },
        { key: "limitAnswers", value: optional(boolean) },
      ],
    }),
  },
  // A list, or a function the tool loop calls for the list before the first
  // request and after each round. See docs/dev/runtime/tool-lists.md.
  { key: "tools", value: optional({ type: "unionType", types: [anyArray, toolListFunction] }) },
  // Seed the conversation: these messages are appended to the active thread
  // ahead of the prompt. See the `messages` handling in lib/runtime/prompt.ts.
  { key: "messages", value: optional(messageArray) },
  // Provider hosted tools (server-side) to enable for this call, by
  // capability name, e.g. ["web_search"]. Forwarded to smoltalk via the
  // LLMClient PromptConfig. See lib/runtime/llmClient.ts.
  { key: "hostedTools", value: optional(stringArray) },
  // `memory: true` enables retrieval/injection on this llm() call.
  // The object form is reserved for future config (e.g. per-call
  // model override); for now only the boolean form is wired.
  { key: "memory", value: optional(boolean) },
  // Per-call cap on characters of a tool result fed back to the LLM
  // (overrides agency.json `client.maxToolResultChars`). `0` disables.
  { key: "maxToolResultChars", value: optional(number) },
  // Save a tool result longer than this, or than maxToolResultChars, in the
  // run and send the model a notice giving its path. Per call only; the
  // call's tools need something that reads a path (read, safeBash, or
  // readSpill). Unset or `0`: nothing is saved.
  { key: "spillToolResultsOver", value: optional(number) },
  // Refuse a tool call once the same call has returned the same result this
  // many times in a row (default 3; `0` disables). `setLlmOptions` sets the
  // same per-branch.
  { key: "maxRepeatedToolCalls", value: optional(number) },
  // Remove a tool for the rest of the call after this many rejections in
  // a row (default 5; `0` never removes one). `setLlmOptions` sets the
  // same per-branch.
  { key: "maxToolRejections", value: optional(number) },
  // Let a call rejected in this call be made again (default false).
  // `setLlmOptions` sets the same per-branch.
  { key: "retryRejectedCalls", value: optional(boolean) },
  // The most tool rounds this call may run. With a branch default from
  // `setLlmOptions` as well, the smaller wins (`roundCap`).
  { key: "maxToolCallRounds", value: optional(number) },
  // When to warn the model that its tool rounds are running out, and what
  // to say.
  { key: "warnAtRoundsLeft", value: optional(warnAtRoundsLeftObject) },
  // Resilience policy. Defaults: retries 2, timeout 10min, backoff 500ms
  // x2 capped at 10s. `retries: 0` / `timeout: 0` disable. `setLlmOptions`
  // sets the same per-branch.
  //
  // KEEP IN SYNC with `RetryConfig` in `lib/runtime/llmRetry.ts` — this is
  // the Agency-AST mirror of that TS type. The TS side (`LlmOpts`,
  // `LlmDefaults`) already extends `RetryConfig`; this list cannot, because
  // it lives in the AST type universe rather than TS, so it must be
  // updated by hand when fields are added.
  { key: "retries", value: optional(number) },
  { key: "timeout", value: optional(number) },
  {
    key: "backoff",
    value: optional({
      type: "objectType",
      properties: [
        { key: "initial", value: optional(number) },
        { key: "factor", value: optional(number) },
        { key: "max", value: optional(number) },
      ],
    }),
  },
  // Validation retries: re-ask the model when structured output fails
  // schema validation. `0` disables. Independent of `retries`.
  { key: "validationRetries", value: optional(number) },
  // Observability-only debug label: stamps this call's promptStart event
  // and the messages the call appends (its prompt and its completion).
  // Stripped from the config before it reaches smoltalk — the provider
  // never sees it.
  { key: "label", value: optional(string) },
  // `any` already accepts undefined, so no need to wrap in optional.
  { key: "metadata", value: ANY_T },
  { key: "openRouter", value: optional(openRouterObject) },
  // Spread into the provider's request body as given, so it is not checked.
  { key: "rawAttributes", value: ANY_T },
];

const llmOptions: VariableType = {
  type: "objectType",
  properties: llmOptionProperties,
};

/**
 * The same option fields exposed as named arguments, so callers may write
 * `llm(prompt, model: "…", tools: [...])` instead of passing an options
 * object. Derived from {@link llmOptionProperties} so the two forms never
 * drift. Codegen folds these named args back into the options object.
 */
const llmNamedOptions: Record<string, VariableType> = Object.assign(
  // Null-prototype: the checker tests membership with `in`, so a normal
  // prototype would make user-controlled names like `__proto__` /
  // `constructor` appear "allowed" via the prototype chain (and codegen
  // would then emit `{ "__proto__": ... }`, mutating the object prototype).
  Object.create(null),
  Object.fromEntries(llmOptionProperties.map((p) => [p.key, p.value])),
);

/** `llm()`'s first argument: a plain string, or an array mixing text strings
 *  and `image()` / `file()` / `audio()` attachments.
 *
 *  The attachment element is a union of the two thread.agency alias NAMES that
 *  the attachment builders return: `image()` / `file()` return `Attachment`,
 *  `audio()` returns `MessageAttachment`. Both are listed by name (not restated
 *  structurally) because, at an `llm()` call site, the user file usually has not
 *  imported these aliases, so the checker compares them as unresolved aliases by
 *  NAME (assignability.ts §"Two unresolved type alias references"). A single
 *  alias here would reject whichever builder returns the other name. So a call
 *  like `llm(["hi", image("x")])` or `llm(["hi", audio("a.mp3")])` type-checks;
 *  `llm([42])` does not. (The narrower `Attachment` — image/file only — still
 *  gates `attachToReply`.) */
const attachmentRef: VariableType = {
  type: "unionType",
  types: [
    { type: "typeAliasVariable", aliasName: "Attachment" },
    { type: "typeAliasVariable", aliasName: "MessageAttachment" },
  ],
};

const llmContent: VariableType = {
  type: "unionType",
  types: [
    string,
    {
      type: "arrayType",
      elementType: { type: "unionType", types: [string, attachmentRef] },
    },
  ],
};

/**
 * Signatures for builtin / auto-imported functions that the typechecker
 * needs to know about.
 *
 * Stdlib functions (`print`, `read`, `fetch`, `range`, etc.) used to live
 * here too. They are now resolved through `importedFunctions` via the
 * auto-injected `import { ... } from "std::index"` statement, using the
 * real signatures from `stdlib/index.agency`. This means a user `def
 * print()` correctly shadows the stdlib version with no special-casing.
 *
 * `llm` stays here — the runtime implements it as a primitive, not a
 * stdlib wrapper, and its argument is structurally typed.
 */
/**
 * Methods callable on any Agency function / tool value
 * (`fn.describe("…")`, `fn.preapprove()`, `fn.rename("…")`). Declared here
 * as plain {@link BuiltinSignature}s so adding a new one is a one-line type
 * entry — the typechecker validates arity + arg types generically via
 * `validatePrimitiveMethodCall` (see synthesizer.ts) rather than needing
 * bespoke checker code.
 *
 * `partial` is intentionally NOT here: it takes named arguments validated
 * against the *base* function's parameter list, which the generic
 * signature path can't express, so it keeps its own logic in the checker.
 *
 * Return type is `any` for all three: each returns a new function/tool, and
 * the chain (`fn.partial(...).describe(...).rename(...)`) is resolved as
 * `any` so further method calls type-check.
 */
export const AGENCY_FUNCTION_METHOD_TYPES: Record<string, BuiltinSignature> = {
  describe: {
    params: [string],
    returnType: ANY_T,
    description: "Override the tool description an LLM sees for this function. Returns a new tool.",
  },
  preapprove: {
    params: [],
    returnType: ANY_T,
    description: "Auto-approve every interrupt this function raises. Returns a new tool.",
  },
  rename: {
    params: [string],
    returnType: ANY_T,
    description:
      "Give this tool a distinct name (the name the LLM sees and that tool-call dispatch matches). Use when deriving several tools from one function — `.partial()`/`.describe()`/import aliases keep the base name, which collides in a single `llm({tools})` call. Returns a new tool.",
  },
};

/** The signature of a method every function value has (`describe`,
 *  `preapprove`, ...), or undefined when `name` is not one. `name` is
 *  whatever the program wrote after the dot, so this must not find
 *  `constructor` or `toString` on the table's prototype. */
export function agencyFunctionMethod(name: string): BuiltinSignature | undefined {
  return Object.hasOwn(AGENCY_FUNCTION_METHOD_TYPES, name)
    ? AGENCY_FUNCTION_METHOD_TYPES[name]
    : undefined;
}

export const BUILTIN_FUNCTION_TYPES: Record<string, BuiltinSignature> = {
  // --- LLM primitive ---
  llm: {
    params: [llmContent, llmOptions],
    minParams: 1,
    returnType: string,
    acceptsNamedArgs: llmNamedOptions,
    description:
      "Send a prompt to an LLM and return its response. The prompt is a string, or an array of text strings and image()/file() attachments. The return type is inferred from the call-site annotation and compiled to a JSON schema for structured output.",
  },

  // --- Result type (lib/runtime/result.ts) ---
  success: {
    params: [ANY_T],
    returnType: ANY_T,
    description: "Wrap a value in a successful `Result`.",
  },
  failure: {
    params: [ANY_T, ANY_T],
    minParams: 1,
    returnType: ANY_T,
    description: "Wrap an error (and optionally a value) in a failed `Result`.",
  },
  isSuccess: {
    params: [ANY_T],
    returnType: boolean,
    description: "Check whether a `Result` is a success.",
  },
  isFailure: {
    params: [ANY_T],
    returnType: boolean,
    description: "Check whether a `Result` is a failure.",
  },

  // `throw("message")` lowers to `throw new Error("message")` (see
  // processFunctionCall in typescriptBuilder.ts). Registered here so the
  // undefined-function diagnostic doesn't warn on legitimate usage.
  throw: {
    params: [ANY_T],
    returnType: voidT,
    description:
      "Raise an exception. Unwinds the current function/node. Argument is coerced to a string for the Error message.",
  },

  // `_emit(data)` is a compiler intrinsic (handled by name in
  // typescriptBuilder.ts) with no `.js` import backing it, so the
  // undefined-function diagnostic would otherwise warn wherever the
  // `emit` stdlib wrapper calls it. Registered here so `std::statelog`
  // (which now owns `emit`) type-checks clean.
  _emit: {
    params: [ANY_T],
    returnType: voidT,
    description: "Emit a custom event to the host via the onEmit callback.",
  },

  // --- Checkpoint / rewind ---
  restore: {
    params: [ANY_T, ANY_T],
    returnType: voidT,
    description:
      "Restore execution to a previously captured checkpoint. Accepts a checkpoint object or ID and an options object (e.g. `{ maxRestores: 3 }` or variable overrides).",
  },

  // --- Handler outcomes (reserved names) ---
  approve: {
    params: [ANY_T],
    minParams: 0,
    returnType: ANY_T,
    description:
      "Inside a `handle ... with` block, approve the wrapped action (optionally substituting a return value).",
  },
  reject: {
    // The reason is only ever shown to a person or to a model, so it is a
    // string. Structured refusal detail belongs in the failure's data.
    params: [string],
    minParams: 0,
    returnType: ANY_T,
    description:
      "Inside a `handle ... with` block, block the wrapped action, optionally with a reason.",
  },
  propagate: {
    params: [],
    returnType: ANY_T,
    description:
      "Inside a `handle ... with` block, pass the interrupt up to the next handler in the chain.",
  },
  pass: {
    params: [],
    returnType: ANY_T,
    description:
      "Inside a `handle ... with` block, decline to answer this interrupt and let the next handler decide.",
  },

  // --- Checkpointing ---
  checkpoint: {
    params: [],
    returnType: number,
    description: "Take a snapshot of the current execution state and return a checkpoint ID.",
  },
  getCheckpoint: {
    params: [number],
    returnType: ANY_T,
    description: "Return the full checkpoint object for a given checkpoint ID.",
  },

  // --- Concurrency (language constructs with block arguments) ---
  // `fork` and `race` are special — they take a `string[]` of labels plus a
  // block, and their return type depends on the block body. Block-carrying
  // calls are typed by the synthesizer (BLOCK_CALL_RESULT in synthesizer.ts:
  // fork -> T[], race -> T | null, T inferred from the block's returns); the
  // returnType fields below are only the fallback for blockless call shapes.
  // `acceptsBlock` keeps the call shape legal, and `description` feeds the
  // LSP hover.
  fork: {
    params: [anyArray],
    returnType: anyArray,
    acceptsBlock: true,
    // `shared: true` opts into pointer-sharing globals across all
    // branches (threads stay branch-local). Default is isolated.
    acceptsNamedArgs: { shared: boolean },
    description:
      "Run multiple branches in parallel and wait for all of them to finish. Returns an array of results, one per item. Use as `fork(items) as <name> { ... }`. Pass `shared: true` to share globals across branches.",
  },
  race: {
    params: [anyArray],
    returnType: ANY_T,
    acceptsBlock: true,
    acceptsNamedArgs: { shared: boolean },
    description:
      "Like `fork`, but returns as soon as the first branch completes and cancels the rest. Use as `race(items) as <name> { ... }`. Pass `shared: true` to share globals across branches.",
  },

  callback: {
    params: [string],
    returnType: ANY_T,
    acceptsBlock: true,
    description:
      "Register a callback. Use as `callback('<eventName>') as data { ... }`. The block receives event data as an argument.",
  },
};
