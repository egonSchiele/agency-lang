import * as smoltalk from "smoltalk";
import type {
  DecideResult,
  DecisionAnswer,
  ThinkingBlock,
  TokenAlternative,
  TokenUsage,
} from "smoltalk";
import { nanoid } from "nanoid";
import path from "#path";
import { currentRun, currentRunOrNone } from "../runtime/asyncContext.js";
import type { Clock } from "../runtime/clock.js";
import { currentHost } from "../runtime/currentHost.js";
import type { Host } from "../host/host.js";
import { MIME_TYPES } from "./mediaPathScan.js";
import { approvedFileBytes } from "./approvedPath.js";
import { encodeBase64 } from "./base64.js";
import { MAX_REPLY_ATTACHMENT_BYTES } from "../config/config.js";
import {
  SKIP_NOT_FOUND,
  SKIP_TOO_LARGE,
  type QueuedReplyAttachment,
  type ReplyAttachmentPart,
} from "../runtime/replyAttachments.js";
import { isAborted } from "../runtime/abortedResult.js";
import { __tryCall, type ResultValue } from "../runtime/result.js";
import {
  REFUSED_ATTACHMENT,
  holdsItsBytes,
  modelCallsAreRestricted,
} from "../runtime/childModelCalls.js";
import { failedPart } from "../runtime/failedPart.js";
import { __call } from "../runtime/call.js";
import { CostGuard, TimeGuard } from "../runtime/guard.js";
import { AgencyFunction } from "../runtime/agencyFunction.js";
import { isBlockName } from "../runtime/blockNames.js";
import { currentToolCall } from "../runtime/toolCallRecord.js";
import type { ModelUsage } from "../runtime/utils.js";
import type { UsageEntry, UsageKind } from "../runtime/invocationUsage.js";
import type { RuntimeContext } from "../runtime/state/context.js";
import type { StateStack, TurnScope } from "../runtime/state/stateStack.js";
import type { ThreadStore } from "../runtime/state/threadStore.js";
import type { Expiry } from "../runtime/state/messageMetadata.js";

/**
 * std::thread TS implementations for the context-injected builtins
 * registered in `lib/codegenBuiltins/contextInjected.ts`. The agency-
 * side wrappers in `stdlib/thread.agency` call these without any of
 * the prefix args; the TypeScript builder prepends `__ctx`,
 * `__stateStack`, and `__threads` at every context-injected call
 * site.
 *
 * - Message builtins (`*Message`) push onto the active thread of the
 *   caller's `__threads` store. They ignore `_stack` and use
 *   `threads.getOrCreateActive()` so messages injected before the first
 *   `llm()` call still land on a real thread (rather than being
 *   silently dropped by `threads.active()?.push(...)`).
 * - Cost / token builtins (`getCost`, `getTokens`) read the per-branch
 *   accumulator from the caller's `__stateStack` (which has been
 *   seeded by `Runner.runForkAll` / `runRace` to inherit parent
 *   totals). They ignore `_ctx` and `_threads`.
 *
 * See docs/superpowers/specs/2026-05-20-thread-builtins-and-stdlib-
 * design.md for the per-branch cost model.
 */

export async function __internal_systemMessage(
  _ctx: RuntimeContext<any>,
  _stack: StateStack,
  threads: ThreadStore,
  msg: string,
): Promise<void> {
  threads.getOrCreateActive().push(smoltalk.systemMessage(msg));
}

/** When a message pushed from Agency code is removed: "never", or when
 *  the next llm() call on the thread returns. */
export type MessageExpiry = "never" | "llmCall";

/** "llmCall" becomes an expiry with no key yet: the next llm() call on the
 *  thread claims it. See docs/dev/runtime/expiring-messages.md. */
function expiryFor(expires: MessageExpiry): Expiry | null {
  return expires === "llmCall" ? { at: "llmCall", key: null } : null;
}

/** ALS-reading replacement for `__internal_systemMessage`. `label` is an
 *  observability-only debug tag shown in statelog; "" means unlabeled and
 *  is normalized to null. Never sent to the provider. */
export async function _systemMessage(
  msg: string,
  label: string = "",
  expires: MessageExpiry = "never",
): Promise<void> {
  const { threads } = currentRun();
  threads.getOrCreateActive().push(smoltalk.systemMessage(msg), label || null, expiryFor(expires));
}

export async function __internal_userMessage(
  _ctx: RuntimeContext<any>,
  _stack: StateStack,
  threads: ThreadStore,
  msg: smoltalk.UserContentInput,
): Promise<void> {
  threads.getOrCreateActive().push(smoltalk.userMessage(msg));
}

/** ALS-reading replacement for `__internal_userMessage`. Accepts a plain
 *  string or an array of text strings and image()/file() attachments.
 *  `label` is an observability-only debug tag (see `_systemMessage`). */
export async function _userMessage(
  msg: smoltalk.UserContentInput,
  label: string = "",
  expires: MessageExpiry = "never",
): Promise<void> {
  const { threads } = currentRun();
  const missing = failedPart(msg);
  if (missing !== null) {
    throw new Error(`The message was not added. ${missing.error}`);
  }
  threads.getOrCreateActive().push(smoltalk.userMessage(msg), label || null, expiryFor(expires));
}

/** Seed a synthetic tool call and its result onto the active thread, as if
 *  the model had made the call. Nothing executes: this only shapes the
 *  conversation. `args` is validated by a JSON round-trip up front, so a
 *  non-serializable value throws here rather than being rejected by the
 *  provider on the next `llm()`. Both messages carry `label`, an
 *  observability-only tag (see `_userMessage`). The id is synthetic — real
 *  tool-call ids come from the provider, this one is minted with nanoid. */
export async function _toolMessage(
  name: string,
  args: any,
  result: string,
  label: string = "",
): Promise<void> {
  // Round-trip up front so a non-serializable value throws HERE, not far away
  // when the provider rejects the thread on the next llm(). One catch covers
  // both failure shapes: JSON.stringify throws on a circular object, and
  // returns undefined for a bare function (which then fails in JSON.parse).
  let argsRecord: Record<string, any>;
  try {
    argsRecord = JSON.parse(JSON.stringify(args ?? {}));
  } catch (e) {
    throw new Error(`toolMessage: args for "${name}" could not be serialized to JSON`, {
      cause: e,
    });
  }
  // Arguments must be a JSON object (a record), which every real tool call is.
  // A bare number, string, or array round-trips cleanly but violates that
  // contract (consumers like dropNullDefaultedArgs expect a record) and a
  // provider may reject the thread. Enforce it here so the docstring's "as an
  // object" is real.
  if (typeof argsRecord !== "object" || argsRecord === null || Array.isArray(argsRecord)) {
    const got = Array.isArray(argsRecord) ? "array" : typeof argsRecord;
    throw new Error(`toolMessage: args for "${name}" must be a JSON object, got ${got}`);
  }

  const id = nanoid();
  const { threads } = currentRun();
  const thread = threads.getOrCreateActive();

  thread.push(
    smoltalk.assistantMessage("", {
      toolCalls: [new smoltalk.ToolCall(id, name, argsRecord)],
    }),
    label || null,
  );
  thread.push(smoltalk.toolMessage(result, { tool_call_id: id, name }), label || null);
}

export async function __internal_assistantMessage(
  _ctx: RuntimeContext<any>,
  _stack: StateStack,
  threads: ThreadStore,
  msg: string,
): Promise<void> {
  threads.getOrCreateActive().push(smoltalk.assistantMessage(msg));
}

/** ALS-reading replacement for `__internal_assistantMessage`. `label` is
 *  an observability-only debug tag (see `_systemMessage`). */
export async function _assistantMessage(msg: string, label: string = ""): Promise<void> {
  const { threads } = currentRun();
  threads.getOrCreateActive().push(smoltalk.assistantMessage(msg), label || null);
}

// --- Multimodal attachment builders -------------------------------------
//
// Backing implementations for `std::thread`'s `image()` / `file()`. They
// return plain data objects matching smoltalk's `UserContentPart` /
// `ImageRef` shapes, so the result flows straight into
// `smoltalk.userMessage([...])`. smoltalk does all the I/O (reading paths,
// fetching URLs, MIME inference, size caps) at send time — these builders
// only describe the attachment.
//
// These return-type shapes must stay structurally compatible with the
// `Attachment` / `AttachmentSource` types in stdlib/thread.agency (the single
// source of truth that `llm()`'s typechecker signature references by name).
// The end-to-end fixture in tests/agency-js/multimodal-attachments guards it.

export type AttachmentSource =
  | { kind: "path"; path: string; mimeType?: string }
  | { kind: "url"; url: string; mimeType?: string }
  | { kind: "base64"; base64: string; mimeType: string };

export type ImageAttachment = { type: "image"; source: AttachmentSource };
export type FileAttachment = {
  type: "file";
  source: AttachmentSource;
  filename?: string;
};
export type AudioAttachment = {
  type: "audio";
  source: AttachmentSource;
  filename?: string;
};

export function classifySource(
  source: string,
  mimeType: string,
  base64: boolean,
): AttachmentSource {
  // A data: URI is authoritative regardless of the base64 flag.
  if (source.startsWith("data:")) {
    const marker = ";base64,";
    const idx = source.indexOf(marker);
    if (idx === -1) {
      throw new Error(
        "attachment source: a data: URI must be base64-encoded (data:<mime>;base64,<data>)",
      );
    }
    const uriMime = source.slice("data:".length, idx);
    const data = source.slice(idx + marker.length);
    return { kind: "base64", base64: data, mimeType: mimeType || uriMime };
  }
  if (base64) {
    if (!mimeType) {
      throw new Error("attachment source: base64 sources require an explicit mimeType");
    }
    return { kind: "base64", base64: source, mimeType };
  }
  if (source.startsWith("http://") || source.startsWith("https://")) {
    return mimeType ? { kind: "url", url: source, mimeType } : { kind: "url", url: source };
  }
  return mimeType ? { kind: "path", path: source, mimeType } : { kind: "path", path: source };
}

/** What `source` is, for the question `image()` and its siblings ask first.
 *  Throws where the model call would be refused, so that nobody is asked
 *  about a file that can't be sent. */
export function _sourceKind(source: string, base64: boolean): AttachmentSource["kind"] {
  if (base64 || source.startsWith("data:")) {
    return "base64";
  }
  if (modelCallsAreRestricted()) {
    throw new Error(REFUSED_ATTACHMENT);
  }
  return classifySource(source, "", false).kind;
}

/** Backs `attachmentFromBase64`. */
export function _base64Attachment(
  data: string,
  mimeType: string,
  filename: string,
): ImageAttachment | FileAttachment {
  if (mimeType.startsWith("audio/")) {
    throw new Error(
      `attachmentFromBase64 makes images and files. Use audio(data, mimeType: "${mimeType}", base64: true).`,
    );
  }
  if (mimeType.startsWith("image/")) {
    return _imageAttachment(data, mimeType, true);
  }
  return _fileAttachment(data, filename, mimeType, true);
}

export function _imageAttachment(
  source: string,
  mimeType: string,
  base64: boolean,
): ImageAttachment {
  return { type: "image", source: classifySource(source, mimeType, base64) };
}

function basename(source: string): string {
  const clean = source.split(/[?#]/)[0];
  const segments = clean.split("/");
  return segments[segments.length - 1] || "";
}

export function _fileAttachment(
  source: string,
  filename: string,
  mimeType: string,
  base64: boolean,
): FileAttachment {
  const src = classifySource(source, mimeType, base64);
  let name = filename;
  if (!name && (src.kind === "path" || src.kind === "url")) {
    name = basename(source);
  }
  return name ? { type: "file", source: src, filename: name } : { type: "file", source: src };
}

export function _audioAttachment(
  source: string,
  filename: string,
  mimeType: string,
  base64: boolean,
): AudioAttachment {
  const src = classifySource(source, mimeType, base64);
  let name = filename;
  if (!name && (src.kind === "path" || src.kind === "url")) {
    name = basename(source);
  }
  return name ? { type: "audio", source: src, filename: name } : { type: "audio", source: src };
}

/** Backs `std::thread.attachToReply`. Queues an attachment on the CALLING
 *  TOOL INVOCATION's branch-local stack bag; the LLM tool loop harvests it
 *  when the invocation completes and shows it to the model as a labeled
 *  user message after the tool round (see lib/runtime/replyAttachments.ts).
 *  Outside a tool invocation there is no tool loop to harvest, so the
 *  attachment is dropped with a statelog error — never a throw (a tool
 *  must not crash because its host context changed).
 *
 *  A path source is read here, through the host, and queued as base64,
 *  so the queue holds the bytes the tool meant and no later step reads
 *  the disk. A path that is missing or over the size limit is queued
 *  with the reason, which harvest puts in the skip marker. */
export async function _attachToReply(attachment: unknown): Promise<void> {
  const frame = currentRunOrNone();
  if (!frame?.stack) {
    return;
  }
  if (!_insideToolCall()) {
    frame.log?.error({
      errorType: "toolError",
      message: "attachToReply called outside a tool invocation; attachment dropped",
      functionName: "attachToReply",
    });
    return;
  }
  frame.stack.queueReplyAttachment(
    await inlinePathSource(frame.ctx.host, attachment as ReplyAttachmentPart),
  );
}

/** The part with a path source read into base64, or the part as it is
 *  for every other source. The size is checked from `stat` before the
 *  read, so a tool pointing at a huge file costs nothing to refuse. A
 *  path that is missing, not a file, or too large keeps its path source
 *  and carries the reason. */
async function inlinePathSource(
  host: Host,
  part: ReplyAttachmentPart,
): Promise<QueuedReplyAttachment> {
  if (modelCallsAreRestricted() && !holdsItsBytes(part.source)) {
    return { part, unreadable: REFUSED_ATTACHMENT };
  }
  if (part.source.kind !== "path") {
    return { part };
  }
  const filePath = part.source.path;
  let bytes: Uint8Array;
  try {
    const located = await host.files.wholePath(filePath);
    const stat = await host.files.stat(located.root, located.target);
    if (stat === null || stat.kind !== "file") {
      return { part, unreadable: SKIP_NOT_FOUND };
    }
    if (stat.size > MAX_REPLY_ATTACHMENT_BYTES) {
      return { part, unreadable: SKIP_TOO_LARGE };
    }
    bytes = await host.files.readBytes(located.root, located.target);
  } catch {
    return { part, unreadable: SKIP_NOT_FOUND };
  }
  const mimeType =
    part.source.mimeType ??
    MIME_TYPES[path.extname(filePath).toLowerCase()] ??
    (part.type === "image" ? "image/png" : "application/pdf");
  return {
    part: { ...part, source: { kind: "base64", base64: encodeBase64(bytes), mimeType } },
  };
}

/** Backs `std::thread.setHiddenTools`. Gives the active thread the
 *  function that returns its hidden tools, replacing any earlier one. An
 *  inline block is refused: a saved block comes back from a checkpoint as a
 *  stub, and nothing binds it again, because the call that set it finished
 *  long before. See docs/dev/runtime/tool-lists.md. */
export function _setHiddenTools(tools: unknown): void {
  if (!AgencyFunction.isAgencyFunction(tools)) {
    throw new TypeError("setHiddenTools: pass a function that returns the hidden tools.");
  }
  if (isBlockName(tools.name)) {
    throw new TypeError(
      "setHiddenTools: an inline block cannot be kept on a thread. Pass a named function, such as `setHiddenTools(catalog)`.",
    );
  }
  const required = tools.getUnboundParams().filter((param) => !param.hasDefault && !param.variadic);
  if (required.length > 0) {
    const names = required.map((param) => param.name).join(", ");
    throw new TypeError(
      `setHiddenTools: ${tools.name} still needs ${names}. Bind them first with .partial(...).`,
    );
  }
  currentRun().threads.getOrCreateActive().hiddenToolsFunction = tools;
}

/** Backs `std::thread.offeredToolNames`: the tools offered by the request
 *  of the innermost tool call this code runs in, or none outside one. */
export function _offeredToolNames(): string[] {
  const frame = currentRunOrNone();
  return frame ? (currentToolCall(frame)?.offered ?? []) : [];
}

/** Backs `std::thread.hiddenToolNames`: the hidden catalog of the thread
 *  of the innermost tool call this code runs in, or none outside one. */
export function _hiddenToolNames(): string[] {
  const frame = currentRunOrNone();
  return frame ? (currentToolCall(frame)?.hidden ?? []) : [];
}

/** Backs `std::thread.endTurn`. Marks the current tool invocation so the
 *  tool loop ends the caller's llm() call when the tool returns. Same
 *  contract as _attachToReply: outside a tool invocation there is no
 *  tool loop to read the mark, so it is dropped with a statelog error,
 *  never a throw. See docs/dev/language/handoff-functions.md. */
export function _endTurn(scope: TurnScope): void {
  const stack = toolInvocationStack("endTurn", "mark dropped");
  stack?.markTurn(scope);
}

/** Backs `std::thread.handBack`. Records the message a handoff hands
 *  control back with. Same contract as _endTurn. */
export function _handBack(message: string): void {
  const stack = toolInvocationStack("handBack", "message dropped");
  stack?.setHandBack(message);
}

/** The branch stack of the tool invocation this code runs in, read from
 *  the frame slot the tool loop sets (not the innermost stack, which
 *  inside a parallel or async branch of the body would be the branch's
 *  own), or null with a statelog error when there is none. */
function toolInvocationStack(functionName: string, dropped: string): StateStack | null {
  const frame = currentRunOrNone();
  if (!frame?.stack) {
    return null;
  }
  if (frame.toolInvocationStack === undefined) {
    frame.log?.error({
      errorType: "toolError",
      message: `${functionName} called outside a tool invocation; ${dropped}`,
      functionName,
    });
    return null;
  }
  return frame.toolInvocationStack;
}

/** True while a tool invocation is on the stack. attachToReply is a
 *  no-op outside one, and viewFile must not report success there. */
export function _insideToolCall(): boolean {
  const frame = currentRunOrNone();
  return frame?.ctx?.isInsideToolCall() === true;
}

/** Backs `std::thread.viewFile`. Runs before the interrupt, so it may
 *  only look at the name and the stat, never the bytes. `realPath` was
 *  already resolved through the host's files by the wrapper. */
export async function _viewFilePrecheck(realPath: string): Promise<{ kind: "image" | "pdf" }> {
  const host = currentHost();
  const ext = path.extname(realPath).toLowerCase();
  const mime = MIME_TYPES[ext];
  if (mime === undefined) {
    const accepted = Object.keys(MIME_TYPES).join(", ");
    const what = ext === "" ? "file without an extension" : ext;
    throw new Error(`viewFile cannot show a ${what}. Accepted: ${accepted}.`);
  }
  const located = await host.files.wholePath(realPath);
  const info = await host.files.stat(located.root, located.target);
  if (info === null) {
    throw new Error(`viewFile: file not found: ${realPath}`);
  }
  if (info.kind !== "file") {
    throw new Error(`viewFile: not a regular file: ${realPath}`);
  }
  if (info.size > MAX_REPLY_ATTACHMENT_BYTES) {
    const limitMb = Math.round(MAX_REPLY_ATTACHMENT_BYTES / (1024 * 1024));
    throw new Error(`viewFile: ${realPath} is over the ${limitMb} MB attachment limit.`);
  }
  return { kind: mime === "application/pdf" ? "pdf" : "image" };
}

/** The approved file as an attachment that holds its bytes, so nothing after
 *  this opens the path again. Checks the same things `_viewFilePrecheck`
 *  did, since the file may have changed while the question was open. */
export async function _approvedAttachment(
  spelling: string,
): Promise<ImageAttachment | FileAttachment> {
  const host = currentHost();
  const mimeType = MIME_TYPES[path.extname(spelling).toLowerCase()];
  if (mimeType === undefined) {
    throw new Error(`cannot attach ${spelling}. Accepted: ${Object.keys(MIME_TYPES).join(", ")}.`);
  }
  const bytes = await approvedFileBytes(host, spelling, MAX_REPLY_ATTACHMENT_BYTES);
  return _base64Attachment(encodeBase64(bytes), mimeType, basename(spelling));
}

export async function __internal_getCost(
  _ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
): Promise<number> {
  return stack.localCost;
}

/** ALS-reading replacement for `__internal_getCost`. */
export async function _getCost(): Promise<number> {
  const { stack } = currentRun();
  return stack.localCost;
}

export async function __internal_getTokens(
  _ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
): Promise<number> {
  return stack.localTokens;
}

/** ALS-reading replacement for `__internal_getTokens`. */
export async function _getTokens(): Promise<number> {
  const { stack } = currentRun();
  return stack.localTokens;
}

/** True when the active message thread has no messages yet. Stdlib agents
 * use this to send their system prompt exactly once per thread: a fresh
 * thread has no messages, while a resumed session already carries its
 * prompt. */
export async function _threadIsNew(): Promise<boolean> {
  const { threads } = currentRun();
  const activeId = threads.activeId();
  if (activeId === undefined) {
    return true;
  }
  return threads.get(activeId).messages.length === 0;
}

/** True when the active thread already holds a system message with
 *  exactly this content. Reads the messages in place; nothing is copied. */
export async function _threadHasSystemMessage(content: string): Promise<boolean> {
  const { threads } = currentRun();
  const active = threads.active();
  if (active === undefined) {
    return false;
  }
  return active.messages.some(
    (message) => message.role === "system" && message.content === content,
  );
}

export type ReplyUsage = { inputTokens: number; outputTokens: number };

/** One generated token and the log of its probability, as `lastReply()`
 *  hands it back. `top` holds the likeliest alternatives at that position,
 *  or an empty array when the call did not ask for them. */
export type ReplyTokenLogprob = {
  token: string;
  logprob: number;
  top: TokenAlternative[];
};

/** What the last assistant message on the active thread carried beyond its
 *  text. `answers` is a decision model's answer per question, null for any
 *  other reply. `rawData` is whatever the provider attached, untouched.
 *  Null fields mean the reply carried nothing of that kind. */
export type ReplyRecord = {
  content: string;
  thinkingBlocks: ThinkingBlock[];
  logprobs: ReplyTokenLogprob[];
  usage: ReplyUsage | null;
  cost: number | null;
  answers: Record<string, DecisionAnswer> | null;
  rawData: unknown;
};

function replyUsage(usage: TokenUsage | undefined): ReplyUsage | null {
  if (usage === undefined) {
    return null;
  }
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
}

/** The decision answers in a reply's rawData, or null when the reply did
 *  not come from a decision model. The runtime's own decision dispatch is
 *  the only thing that puts a `DecideResult` there, so the check is on the
 *  one field it always has; smoltalk exports no schema for the shape. */
function decisionAnswers(rawData: unknown): Record<string, DecisionAnswer> | null {
  const hasAnswers = typeof rawData === "object" && rawData !== null && "answers" in rawData;
  if (!hasAnswers) {
    return null;
  }
  // Guard the value, not just the key: another provider could put a non-object
  // `answers` on its rawData, and handing that back as a Record would crash a
  // caller reading `reply.answers.answer`. We do not validate each answer
  // variant — smoltalk exports no schema for it, and the runtime's own decision
  // dispatch is the only thing that writes a real DecideResult here.
  const answers = (rawData as { answers: unknown }).answers;
  if (typeof answers !== "object" || answers === null) {
    return null;
  }
  return answers as DecideResult["answers"];
}

/** The active thread's last assistant message as a `ReplyRecord`, or null
 *  when no assistant has replied on it yet. Reads the messages in place, so
 *  after a resume it sees what the checkpoint restored. */
export async function _lastReply(): Promise<ReplyRecord | null> {
  const { threads } = currentRun();
  const messages = threads.active()?.messages ?? [];
  const replies = messages.filter(
    (message): message is smoltalk.AssistantMessage => message.role === "assistant",
  );
  const last = replies[replies.length - 1];
  if (last === undefined) {
    return null;
  }
  return {
    content: last.content,
    thinkingBlocks: last.thinkingBlocks ?? [],
    logprobs: (last.logprobs ?? []).map((entry) => ({
      token: entry.token,
      logprob: entry.logprob,
      top: entry.top ?? [],
    })),
    usage: replyUsage(last.usage),
    cost: last.cost?.totalCost ?? null,
    answers: decisionAnswers(last.rawData),
    rawData: last.rawData ?? null,
  };
}

export type ModelCost = ModelUsage & { kind: UsageKind };

function toModelCost(entry: UsageEntry): ModelCost {
  return {
    kind: entry.kind,
    model: entry.model,
    inputTokens: entry.tokens.inputTokens,
    outputTokens: entry.tokens.outputTokens,
    cachedInputTokens: entry.tokens.cachedInputTokens,
    cacheCreationInputTokens: entry.tokens.cacheCreationInputTokens,
    cost: entry.cost.totalCost,
  };
}

/**
 * What the run has spent since it began, one row per kind and model, from the
 * same meter the run result's `usage.entries` comes from. It covers every
 * branch, subagent and tool, and a resumed run's earlier spend. Sorted by cost
 * descending, model name as the tiebreak.
 */
export async function _getModelCosts(): Promise<ModelCost[]> {
  const { ctx } = currentRun();
  const entries: UsageEntry[] = ctx?.invocationUsage?.snapshot().entries ?? [];
  return entries
    .map(toModelCost)
    .sort((first, second) => second.cost - first.cost || first.model.localeCompare(second.model));
}

/**
 * Open 0..2 guard scopes on the caller's stack, depending on which
 * limits were passed. Returns the count actually pushed so the
 * surrounding `guard` stdlib function knows how many to pop. Either
 * argument may be `null` (meaning "no limit on this dimension"); at
 * least one must be non-null.
 *
 * When both cost and time are set, both guards trip independently —
 * whichever exceeds its limit first throws GuardExceededError. They
 * are pushed in order [cost, time] so popping LIFO returns the time
 * guard first (uninstall ordering doesn't matter for correctness, but
 * matters for the structured guard.uninstall stack-mutation cleanup).
 *
 * See lib/runtime/guard.ts.
 */
function pushGuardImpl(
  stack: StateStack,
  clock: Clock,
  costLimit: number | null,
  timeLimit: number | null,
  label?: string | null,
): string[] {
  if (costLimit == null && timeLimit == null) {
    throw new Error("guard() requires at least one of: cost, time");
  }
  // Return the pushed guards' ids (innermost-last) so the caller can scope a
  // `try` to convert ONLY its own guards' trips (C2 ownedGuardIds). The array
  // length also drives the LIFO pop, replacing the old count.
  // A null OR negative limit disables that dimension: no guard is pushed,
  // so the block runs unmetered for it. Negative-as-disabled lets callers
  // with an optional cap (e.g. run()'s maxCost) keep a single guarded call
  // site instead of branching on "no limit".
  const ids: string[] = [];
  if (costLimit != null && costLimit >= 0) {
    const g = new CostGuard(costLimit, label ?? undefined);
    stack.pushGuard(g);
    ids.push(g.guardId);
  }
  // Time: a NON-POSITIVE limit disables (0 would otherwise trip instantly and
  // has no useful meaning). Cost differs on purpose: cost 0 is a real limit
  // meaning "no paid spend" (local-models-only), since check() trips on
  // spent > limit (strict).
  if (timeLimit != null && timeLimit > 0) {
    const g = new TimeGuard(timeLimit, label ?? undefined, clock);
    stack.pushGuard(g);
    ids.push(g.guardId);
  }
  // Stamp every member with the whole scope: one Agency-level guard()
  // call IS this id array (a cost+time guard is two runtime objects),
  // and either member must be able to find its sibling — the trip
  // interrupt carries the scope, and approve resolves it by these ids.
  // Serialized with each guard; TimeGuard.cloneForBranch hand-copies it.
  for (const g of stack.guards) {
    if (ids.includes(g.guardId)) g.scopeIds = ids;
  }
  // Held until _runGuarded starts the block. See StateStack.holdGuards.
  stack.holdGuards(ids);
  return ids;
}

export async function __internal_pushGuard(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
  costLimit: number | null,
  timeLimit: number | null,
): Promise<string[]> {
  return pushGuardImpl(stack, ctx.clock, costLimit, timeLimit);
}

/** ALS-reading replacement for `__internal_pushGuard`. */
export async function _pushGuard(
  costLimit: number | null,
  timeLimit: number | null,
  label: string | null = null,
): Promise<string[]> {
  const { ctx, stack } = currentRun();
  return pushGuardImpl(stack, ctx.clock, costLimit, timeLimit, label);
}

/**
 * Close the guard scope whose guards are `ids`, the array `pushGuard`
 * returned. A guard above them belongs to a scope an abort ended before that
 * scope could pop it, so it goes too. Left on the stack it would stay held,
 * and the run could never pause again.
 */
function popGuardImpl(stack: StateStack, ids: string[]): void {
  while (stack.guards.some((guard) => ids.includes(guard.guardId))) {
    stack.popGuard();
  }
}

export async function __internal_popGuard(
  _ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
  ids: string[],
): Promise<void> {
  popGuardImpl(stack, ids);
}

/** ALS-reading replacement for `__internal_popGuard`. */
export async function _popGuard(ids: string[]): Promise<void> {
  const { stack } = currentRun();
  popGuardImpl(stack, ids);
}

/** Impl of the Agency `saveDraft(value)` builtin. All the real logic —
 *  which frame owns the draft, cloning, the global-scope rejection —
 *  lives in `StateStack.setSavedDraft`. */
export async function _saveDraft(value: unknown): Promise<void> {
  const { stack } = currentRun();
  stack.setSavedDraft(value);
}

/**
 * Run the guarded block under a `try` that owns exactly the guards in `ids`,
 * so a `guardTrip` is converted to a Failure ONLY when it belongs to one of
 * THIS guard()'s guards (an outer guard's trip re-throws past it).
 *
 * WHY THIS IS TS AND NOT AGENCY: the routing is `__tryCall(..., {
 * ownedGuardIds })`, and the agency `try block()` expression has no syntax to
 * pass `ownedGuardIds` into its `__tryCall` (it lowers to a fixed
 * `{ checkpoint, functionName, args }` — see processTryExpression in
 * lib/backends/typescriptBuilder.ts). Stashing the owned ids on the stack
 * frame for `__tryCall` to read globally is NOT an option either: a plain
 * `try` nested inside the guarded block must own NOTHING (so it re-throws the
 * guard's trip rather than swallowing it — see the fixture
 * guard-trip-not-swallowed-by-inner-try), so the owned set has to be scoped to
 * THIS specific `try` boundary, not read from the frame. Hence this small TS
 * seam. (The alternative is to extend the `try` codegen to carry
 * owned-guard-ids — a larger codegen change.)
 *
 * Because this replaces the stdlib `guard`'s former agency-level `try block()`,
 * it MUST forward the same FailureOpts that `try` injected ({ checkpoint,
 * functionName, args }) so a guard failure keeps its checkpoint / functionName
 * / args (retry + reporting depend on them) — only `ownedGuardIds` is added.
 */
export async function _runGuarded(ids: string[], block: unknown): Promise<ResultValue> {
  const run = currentRun();
  const { ctx, stack } = run;
  stack.releaseGuards(ids);
  let result: ResultValue;
  try {
    // Invoke the block through __call (NOT a plain block()) so it runs through
    // the same Agency call machinery the codegen `try block()` used — that is
    // what lets a guard trip inside the block surface as an AgencyAbort with its
    // guardTrip cause instead of a generic error. `stack.lastFrame()` is
    // guard()'s own frame here (a TS call pushes no agency frame), so `.args`
    // matches what the codegen `try block()` captured via `__stack.args`.
    result = await __tryCall(run.log, () => __call(run, block, { type: "positional", args: [] }), {
      ownedGuardIds: ids,
      checkpoint: ctx.getResultCheckpoint(),
      functionName: "guard",
      args: stack.lastFrame()?.args,
    });
  } catch (error) {
    popGuardImpl(stack, ids);
    throw error;
  }
  // An outer guard's trip or a cancel. It stops `_guard` here, so its
  // _popGuard statement never runs.
  if (isAborted(result)) {
    popGuardImpl(stack, ids);
    return result;
  }
  // The block has exited and the Result is this guard()'s answer, whatever
  // it is. Between here and _popGuard there is exactly one more runner step,
  // and the owned guards must not be able to trip during it: a clock crossing
  // its limit AFTER the work concluded would raise a question about nothing
  // (approve grants time to work that is already done) or, via a late timer
  // fire, flip a computed success into a failure. The guards are popped at
  // the very next step. A hold is never serialized, so no checkpoint to
  // resume from may be taken at that step: a pause and a debugger stop both
  // wait until the guards are popped (Runner.canStopHere).
  stack.holdGuards(ids);
  return result;
}
