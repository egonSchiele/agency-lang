import type {
  CostEstimate,
  MessageJSON,
  PromptResult,
  TokenUsage,
  ToolCallJSON,
  UserContentInput,
} from "smoltalk";
import {
  TYPESCRIPT_ONLY_CALLBACKS,
  type CallbackName,
  type TypescriptOnlyCallback,
} from "../types/function.js";
import type { LLMRetryReason } from "./llmRetry.js";
import { isAborted } from "./abortedResult.js";
import { AgencyFunction } from "./agencyFunction.js";
import { assertUsable, callPlain, RunInUseError, withChildRun, type Run } from "./asyncContext.js";
import { CALLBACK_PAYLOAD_LIMIT, sendCallbackToParent } from "./callbackForwarding.js";
import { parentOf } from "./runParent.js";
import { AgencyAbort, RunControlSignal, type LLMCallErrorData } from "./errors.js";
import type { UsageEntry } from "./invocationUsage.js";
import type { LLMCallTarget } from "./modelIdentity.js";
import { uncountedCalls } from "./state/calledFrom.js";
import type { RuntimeContext } from "./state/context.js";
import type { StateStack } from "./state/stateStack.js";
import type { CheckpointJSON, TraceEvent } from "./trace/types.js";
import type { RunNodeResult } from "./types.js";

/** What a call that gives up reports: its `data`, which its Failure also
 *  carries, and the message it fails with. */
export type LLMGiveUp = LLMCallErrorData & { message: string };

/** What `onLLMError` gets: the failure, and the model and provider the
 *  call asked for. A program that sends calls to several providers needs
 *  them to tell whose failure this is. The Failure's `data` has neither
 *  field. */
export type LLMErrorEvent = LLMGiveUp & LLMCallTarget;

/** Where a streamed chunk came from. `callId` is new for each streaming
 *  model call, a retry included. `threadId` is the call's thread in the
 *  form `currentThreadId()` gives (`"t0"`), or null when there is none.
 *  A tool call's threads are numbered from 0 again, so that id is unique
 *  only within one thread store. `threadIdentity` is the same thread as
 *  `currentThreadIdentity()` gives it, and is unique in the run. See
 *  callback-hooks.md. */
export type StreamSource = {
  callId: string;
  threadId: string | null;
  threadIdentity: string | null;
};

/** What a streamed chunk carries. */
export type StreamEvent =
  | { type: "text"; text: string }
  /** Text of a progress note the model writes before its answer, between a
   *  provider's own web searches. OpenAI's Responses API only. */
  | { type: "commentary"; text: string }
  | { type: "tool_call"; toolCall: ToolCallJSON }
  | { type: "done"; result: PromptResult }
  | { type: "error"; error: any };

/** One paid piece of work. `entry` is the type a run's `usage.entries` has.
 *  `priced` is false when the provider gave no price: a price of 0 is a
 *  price. `provider` is the one a text or decision call asked for. It is
 *  undefined when the call named none, and for every other kind of charge.
 *  `entry` doesn't hold it: entries are totals, one for each kind and
 *  model, and checkpoints save them. */
export type UsageEvent = { entry: UsageEntry; priced: boolean; provider?: string };

/** One event of a run's log, as the line a log file would hold, with no
 *  line break at its end. `traceId` is the run's that logged it. */
export type LogLineEvent = { traceId: string; line: string };

export type CallbackMap = {
  onAgentStart: {
    nodeName: string;
    args: Record<string, any>;
    messages: MessageJSON[];
    cancel: (reason?: string) => void;
  };
  onAgentEnd: { nodeName: string; result: RunNodeResult<any> };
  onNodeStart: { nodeName: string };
  onNodeEnd: { nodeName: string; data: any };
  onLLMCallStart: LLMCallTarget & {
    // A string, or an array of text/attachment parts (redacted for logging).
    prompt: string | UserContentInput;
    tools: { name: string; description?: string; schema: any }[];
    messages: MessageJSON[];
  };
  onLLMCallEnd: {
    model: string;
    /** The provider the call asked for, or undefined when it named none. */
    provider?: string;
    result: PromptResult;
    usage: TokenUsage | undefined;
    cost: CostEstimate | undefined;
    timeTaken: number;
    messages: MessageJSON[];
  };
  onFunctionStart: {
    functionName: string;
    args: Record<string, any>;
    moduleId: string;
  };
  onFunctionEnd: { functionName: string; timeTaken: number };
  onToolCallStart: {
    toolName: string;
    /** The model's id for this call, the same at its start and its end,
     *  also when the run paused in between. Undefined when the model gave
     *  none, which Gemini can do. Unique only within one model reply: a
     *  subagent's call can have the id of the call that is running the
     *  subagent. So match an end to its start by `toolName`, `toolCallId`
     *  and `args` together. */
    toolCallId?: string;
    args: Record<string, unknown>;
  };
  onToolCallEnd: {
    toolName: string;
    /** The same id `onToolCallStart` got. */
    toolCallId?: string;
    /** The call's named arguments, the same object `onToolCallStart` got. */
    args: Record<string, unknown>;
    result: any;
    timeTaken: number;
  };
  onLLMRetry: LLMCallTarget & {
    attempt: number; // 1-based retry number
    maxRetries: number; // the configured retry count
    delayMs: number;
    reason: LLMRetryReason;
    detail: string;
  };
  onLLMTimeout: LLMCallTarget & { limitMs: number; attempt: number };
  /** An LLM call gave up: the provider's error can't be retried, or the
   *  retries ran out. Not fired for a cancel. The call's Failure carries
   *  the same fields in `data`, except `model` and `provider`, which the
   *  code that made the call already knows; this is for an app that watches every call
   *  without changing its Agency code, such as for logs. Events are not
   *  tied to failures: when calls run at once, two events can't be matched
   *  to their two failures. To act on one call, read its Failure. */
  onLLMError: LLMErrorEvent;
  /** Something was paid for: a model call, an embedding, an image, speech,
   *  or a charge code added. Called as it is counted, before a guard it
   *  trips ends the run, and also for what a child process spent, or a
   *  connected agent that granted the `parent` scope. The events add up to
   *  what was paid. That is more than the run's `usage` when the run went
   *  back to a checkpoint, since `usage` goes back with it. Never
   *  forwarded: each run up the chain counts the spend itself. From
   *  TypeScript only. */
  onUsage: UsageEvent;
  /** A line was written to the run's log. Called only when logging is on,
   *  and also for the lines of a child process and of a connected agent
   *  that granted the `parent` scope. From TypeScript only. */
  onLog: LogLineEvent;
  onStream: StreamSource & StreamEvent;
  onTrace: TraceEvent;
  /** One statement checkpoint on the top-level stack, fired from `debugStep`
   *  whenever a consumer is registered. `checkpoint` is plain JSON (function
   *  refs encoded, as in a pause result); `{ type: "paused", checkpoint,
   *  runId }` resumes through `resumeFromCheckpoint`. Never forwarded from
   *  a subprocess. */
  onCheckpoint: { runId: string; checkpoint: CheckpointJSON };
  onOAuthRequired: {
    serverName: string;
    authUrl: string;
    complete: Promise<void>;
    cancel: () => void;
  };
  onEmit: unknown;
  onThreadStart: {
    threadId: string; // slug form ("t3")
    threadType: "thread" | "subthread";
    parentThreadId?: string; // slug form when present
    label?: string; // from thread(label: "...") {}
    isResumption?: boolean; // true when entered via continue/session
  };
  onThreadEnd: {
    threadId: string; // slug form
    label?: string;
    eagerSummarize: boolean; // from thread(summarize: true)
    messages: MessageJSON[]; // snapshot at close
  };
};

// Compile-time guard: ensures VALID_CALLBACK_NAMES stays in sync with CallbackMap.
type _AssertNamesMatchMap = CallbackName extends keyof CallbackMap
  ? keyof CallbackMap extends CallbackName
    ? true
    : false
  : false;
const _callbackNamesInSync: _AssertNamesMatchMap = true;

/** All callbacks (scoped + top-level + TS-passed) return `void`. Callback
 *  bodies cannot raise interrupts — that is enforced statically by the
 *  typechecker (see `checkCallbackBodyInterrupts`). A callback that
 *  throws a JS error is caught and logged by `fireWithGuard`. */
export type CallbackReturn<K extends keyof CallbackMap> = void;

export type AgencyCallbacks = {
  [K in keyof CallbackMap]?: (data: CallbackMap[K]) => void | Promise<void>;
};

/** Tells a listener TypeScript passed of something, at once and with no run.
 *  It waits for nothing, and nothing the listener does can fail the work
 *  that told it: what it throws or rejects with is a warning on the
 *  console, which names `name`. */
export function tellListener<T>(
  name: string,
  listener: ((data: T) => unknown) | undefined,
  data: T,
): void {
  if (listener === undefined) {
    return;
  }
  const warn = (error: unknown) =>
    console.warn(
      `[agency] ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  try {
    void Promise.resolve(listener(data)).catch(warn);
  } catch (error) {
    warn(error);
  }
}

/** Gives a new run the caller's `onUsage` and `onLog`. Called as soon as the
 *  run's context exists, before anything is logged or paid for: a resume
 *  logs its first lines before it restores, and a global variable can make
 *  a paid call. The caller's other callbacks are set once the globals are
 *  ready, so they never fire for the code that sets them up. */
export function setTypescriptOnlyCallbacks(
  ctx: RuntimeContext<any>,
  callbacks: AgencyCallbacks | undefined,
): void {
  for (const name of TYPESCRIPT_ONLY_CALLBACKS) {
    const listener = callbacks?.[name];
    if (listener !== undefined) {
      Object.assign(ctx.callbacks, { [name]: listener });
    }
  }
}

/** One callbacks object that calls `first`'s hook and then `second`'s for
 *  every event either has a hook for. An attached debugger uses it to add
 *  its own hooks to a caller's on a resume, which takes one object and
 *  would otherwise replace the caller's. */
export function composeCallbacks(
  first: AgencyCallbacks | undefined,
  second: AgencyCallbacks | undefined,
): AgencyCallbacks {
  const composed: Record<string, (data: unknown) => Promise<void>> = {};
  const names = [...Object.keys(first ?? {}), ...Object.keys(second ?? {})].filter(
    (name, index, all) => all.indexOf(name) === index,
  );
  for (const name of names) {
    const one = (first as Record<string, ((data: unknown) => unknown) | undefined>)?.[name];
    const two = (second as Record<string, ((data: unknown) => unknown) | undefined>)?.[name];
    composed[name] = async (data: unknown) => {
      await one?.(data);
      await two?.(data);
    };
  }
  return composed as AgencyCallbacks;
}

// Recursion guard: prevents a callback that triggers helper functions
// which re-fire the same hook from recursing into itself
// (tests/agency/callback-recursion).
//
// The callbacks running on this path are listed on the frame, in
// `activeCallbacks`. Each `fireWithGuard` call runs the callback in a new
// frame whose list is the inherited one plus the callback's own key. That
// frame follows the callback through `await`s and nested calls, so a
// re-fire of the same callback further down sees its key and is skipped.
//
// Concurrent sibling branches (e.g. `Promise.allSettled([fireA(),
// fireB()])`) each run in their OWN frame, so A's key is visible only
// inside A's continuation chain, not inside B's. That's why parallel
// fork/tool branches can each fire the same callback without dropping
// sibling invocations.
//
// Why the frame rather than a per-stack or module-level set:
//   - A module-level set dropped legitimate parallel-branch invocations,
//     because every branch shared it.
//   - A per-stack set didn't catch recursion: each runBatch call creates a
//     NEW branch stack, so the recursive fire (which happens on the new
//     stack) never sees the outer fire's entry.
//
// The list is never serialized. An entry is visible only inside the frame
// of its fire, which ends when the callback resolves, so a checkpoint can
// never capture a "stuck" entry.

/** True while a callback body is executing on this async path. The runner
 *  defers an external pause here, because a checkpoint taken inside a
 *  callback dispatch is not a place a resume can re-enter. */
export function isInsideCallback(run: Run): boolean {
  return run.activeCallbacks.length > 0;
}

// Global hook registry: allows external packages (e.g., @agency-lang/mcp) to
// register callbacks that fire alongside user-provided callbacks.
const _globalHooks: Partial<Record<keyof CallbackMap, Array<(data: any) => any>>> = {};

export function registerGlobalHook<K extends Exclude<keyof CallbackMap, TypescriptOnlyCallback>>(
  name: K,
  fn: (data: CallbackMap[K]) => void | Promise<void>,
): void {
  if (!_globalHooks[name]) {
    _globalHooks[name] = [];
  }
  _globalHooks[name]!.push(fn);
}

async function invokeCallback(
  run: Run,
  fn: any,
  data: unknown,
  stateStack?: StateStack,
): Promise<void> {
  if (AgencyFunction.isAgencyFunction(fn)) {
    // When `stateStack` is set, install an ALS frame overriding the
    // active stack so the callback body sees the branch's isolated
    // stack via `getRuntimeContext().stack`. This matters inside
    // parallel tool branches: scoped callbacks registered inside a
    // branch's frame chain must be discovered via the branch's stack.
    const af = fn as AgencyFunction;
    const desc = { type: "positional" as const, args: [data] };
    const result = stateStack
      ? await withChildRun(run, { stack: stateStack }, "a callback", (branchRun) =>
          af.invoke(branchRun, desc),
        )
      : await af.invoke(run, desc);
    // A callback's return value is ignored, except for this one. A compiled
    // body that a guard trip or a cancel stops returns an AbortedResult and
    // does not throw. The guard reports its trip once, so dropping it here
    // would let the run go on past its limit.
    if (isAborted(result)) {
      throw result.toError();
    }
    return;
  }
  // Plain JS callbacks (from AgencyCallbacks TS arg) — just async funcs.
  await callPlain(run, fn, [data]);
}

async function fireWithGuard(
  run: Run,
  fn: any,
  data: unknown,
  errorLabel: string,
  stateStack?: StateStack,
): Promise<void> {
  const key = fn as object;
  // Recursion guard scoped to the current frame. See the comment above
  // `isInsideCallback` for why the list lives on the frame.
  const frame = assertUsable(run, "fire a callback");
  if (frame.activeCallbacks.includes(key)) return;
  // A new list per fire, holding the inherited entries plus our own key, so
  // a deeper fire can re-enter without changing the outer list.
  const active = [...frame.activeCallbacks, key];
  try {
    await withChildRun(
      frame,
      { activeCallbacks: active, calls: uncountedCalls() },
      "a callback",
      (callbackRun) => invokeCallback(callbackRun, fn, data, stateStack),
    );
  } catch (error) {
    // Never swallow real control-flow exceptions used by the runtime.
    // AgencyAbort covers BOTH a cancellation and a guard trip — a guard trip
    // raised inside a callback must propagate to its owning guard, not be
    // logged + dropped as a stray JS error (it is not an AgencyCancelledError).
    if (error instanceof RunControlSignal) throw error;
    if (error instanceof AgencyAbort) throw error;
    // A wrong-run error is a mistake in the code that handed the run over,
    // not a crash in the callback. Dropping it here would hide the mistake:
    // the work it stopped would look like it had been skipped on purpose.
    if (error instanceof RunInUseError) throw error;
    // Real JS errors (e.g. a callback body crashed) are logged and dropped.
    // There is no interrupt to surface here. The typechecker keeps
    // `interrupt` out of callback bodies, and a guard trip that no handler
    // settles is thrown (isInCodeThatCannotPause).
    console.error(`[agency] ${errorLabel} callback error:`, error);
  }
}

/** Gather every callback registered for `name`, in fire order. `stack` is
 *  the stack to walk for scoped callbacks — pass `ctx.stateStack` from
 *  top-level call sites, or a branch's own stack from inside a fork branch
 *  (otherwise scoped callbacks registered inside the branch's frame chain
 *  are missed). */
export function gatherCallbacks<K extends keyof CallbackMap>(
  ctx: RuntimeContext<any>,
  name: K,
  stack: StateStack,
): any[] {
  // Order: innermost stack-frame scoped callbacks → outermost → top-level
  // (registered during module init) → TS-passed callback. Top-level comes
  // after stack-walked because conceptually they are "the outermost scope".
  const scoped = stack.collectScopedCallbacks(name);
  const topLevel = (ctx.topLevelCallbacks ?? [])
    .filter((cb) => cb.name === name)
    .map((cb) => cb.fn);
  const tsCb = ctx.callbacks[name];
  const out: any[] = [...scoped, ...topLevel];
  if (tsCb) out.push(tsCb);
  return out;
}

/** Whether any consumer is registered for `name` across all sources a fire
 *  would reach: global hooks, scoped callbacks on `stack`, top-level
 *  registrations, and a TS-passed callback. Mirrors what `invokeCallbacks`
 *  actually fires, so callers can branch on "is anyone listening?" without
 *  reaching into `ctx.callbacks` directly (which only sees the TS-passed
 *  slot — the bug that made streaming ignore `callback("onStream")`). */
export function hasCallbackConsumer<K extends keyof CallbackMap>(
  ctx: RuntimeContext<any>,
  name: K,
  stateStack?: StateStack,
): boolean {
  if ((_globalHooks[name]?.length ?? 0) > 0) return true;
  const walkStack = stateStack ?? ctx.stateStack;
  return gatherCallbacks(ctx, name, walkStack).length > 0;
}

/** Fire every callback registered for `name`, sequentially. When
 *  `stateStack` is supplied, callbacks run on that stack (so scoped
 *  callbacks registered inside a branch's frame chain are found). When
 *  `stateStack` is omitted, behaviour is identical to today's `callHook`:
 *  scoped callbacks are walked from `ctx.stateStack` and the callback
 *  frame pushes onto `ctx.stateStack`.
 *
 *  Used directly by sites that fire inside a fork/tool branch (e.g. the
 *  per-tool `onToolCallStart` / `onToolCallEnd` in `prompt.ts`). The
 *  public `callHook` is now a thin wrapper that omits `stateStack`.
 *
 *  The caller passes the run the callbacks fire under. `fireWithGuard`
 *  keeps its recursion guard on that run. */
export async function invokeCallbacks<K extends keyof CallbackMap>(
  run: Run,
  args: {
    name: K;
    data: CallbackMap[K];
    stateStack?: StateStack;
  },
): Promise<void> {
  const { name, data, stateStack } = args;

  const ctx = run.ctx;

  // Forward every event to the run's parent: the one its invocation named, or
  // the parent process when running inside a std::agency run() subprocess. So
  // the parent's registered callbacks fire for this run's events
  // (fire-and-forget; strips functions; no-op with no parent). Purely additive:
  // this run still fires its own callbacks below. When THIS run has a parent
  // and is itself a parent, this re-forwards relayed events upward -> automatic
  // nested relay.
  sendCallbackToParent(name, data, run.log, CALLBACK_PAYLOAD_LIMIT, parentOf(ctx));

  const walkStack = stateStack ?? ctx.stateStack;

  // Fire global hooks (from external packages) first. Order matches the
  // pre-refactor behaviour of callHook.
  for (const fn of _globalHooks[name] ?? []) {
    await fireWithGuard(run, fn, data, `global ${name}`, stateStack);
  }

  for (const fn of gatherCallbacks(ctx, name, walkStack)) {
    await fireWithGuard(run, fn, data, name, stateStack);
  }
}

/** Today's call sites that fire on the top-level stack. Thin wrapper over
 *  `invokeCallbacks` with no `stateStack` override. */
export async function callHook<K extends keyof CallbackMap>(
  run: Run,
  args: {
    name: K;
    data: CallbackMap[K];
  },
): Promise<void> {
  await invokeCallbacks(run, args);
}
