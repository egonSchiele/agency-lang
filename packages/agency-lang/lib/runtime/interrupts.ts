import * as smoltalk from "smoltalk";
import type { CheckpointEdit, StopAt } from "./state/checkpointPatch/index.js";
import { nanoid } from "nanoid";
import { z } from "zod";
import { approve, reject } from "./interruptResponse.js";
import type { InterruptApprove, InterruptReject, InterruptResponse } from "./interruptResponse.js";
import {
  assertUsable,
  callPlain,
  runInBootstrapFrame,
  withChildRun,
  type Run,
} from "./asyncContext.js";
import { exitProcess } from "./exitProcess.js";
import { setTypescriptOnlyCallbacks, type AgencyCallbacks } from "./hooks.js";
import {
  resolveInvocation,
  type InvocationOptions,
  type ResolvedInvocation,
} from "./invocationOptions.js";
import { HandlerRecursionError, PauseSignal, RestoreSignal } from "./errors.js";
import {
  withExternalSignals,
  withInvocationSignal,
  type ExternalSignals,
} from "./externalSignals.js";
import { pausedReturnObject, type PausedCheckpoint } from "./pause.js";
import { isAborted } from "./abortedResult.js";
import { throwIfNodeResultAborted } from "./abortBoundary.js";
import { mergeFor, mergeForIpc } from "./effectMerge.js";
import {
  applyRestoreSignal,
  restoreForResume,
  withResumeCallbacks,
  type ResumeMetadata,
  type ResumeOverrides,
} from "./resumeSetup.js";
import { Checkpoint } from "./state/checkpointStore.js";
import { RuntimeContext } from "./state/context.js";
import { GlobalStore, GlobalStoreJSON } from "./state/globalStore.js";
import { earlierCallThenRaiseMessage } from "./state/calledFrom.js";
import { StateStack, type State, StateStackJSON } from "./state/stateStack.js";
import { Approved, GraphState, Rejected, RunNodeCoreResult, RunNodeResult } from "./types.js";
import type { HandlerEntry, HandlerFn, RunHandlerFn } from "./types.js";
import { tokenStatsOf, unwrapWithUsage, type ServedInvocationOutcome } from "./invocationUsage.js";
import { attachFunctionsFor, isAttachedResume, settleStops } from "./attachedDebugger.js";
import { registerAttach } from "#platform";
import { fireAgentEnd, firesAgentEnd } from "./agentEnd.js";
import { currentRunOrNone, lineageOf, type Lineage } from "./asyncContext.js";
import { ThreadStore } from "./state/threadStore.js";
import { finishServedInvocation, type RawOutcome } from "./servedInvocationLifecycle.js";
import { createReturnObject, deepClone } from "./utils.js";
import { isIpcMode } from "./subprocessRunInfo.js";
import { hasInterrupts, isInterrupt } from "./isInterrupt.js";
import type { CheckpointInterrupt, InterruptSummary } from "../statelogClient.js";
import { sendInterruptOn } from "./ipcChild.js";
import { parentOf } from "./runParent.js";
import { alwaysScopeFor, type ScopedField } from "./alwaysScope.js";
import { runAsHandler, executingHandlers, insideHandlerFunction } from "./executingHandlers.js";
import { TRACE_ID_ENV } from "../config/config.js";
import { getSubprocessRunInfo } from "./subprocessRunInfo.js";

// The response API lives in the cycle-free `interruptResponse.ts` leaf (imported
// at the top of this file). Re-export so `import { approve, reject,
// InterruptResponse } from "./interrupts.js"` keeps resolving everywhere.
export { approve, reject };
export type { InterruptApprove, InterruptReject, InterruptResponse };

/** The minimal result shape the interrupt loop and its reporter operate over:
 *  a local `RunNodeResult` and the remote client's result both satisfy it. */
export type InterruptResult = { data: unknown };

/** Explicit "not my interrupt — ask the next handler." Identical in effect
 *  to a handler returning nothing, but usable in value position (a match
 *  arm must produce a value). Returning `undefined` keeps working; the
 *  chain normalizes it to this shape at the boundary. */
export function pass(): InterruptResponse {
  return { type: "pass" } as any;
}

export type InterruptData = {
  // messages that have been exchanged in the prompt function
  // up till this interrupt was triggered. This is needed to restore
  // the message history for this specific prompt
  messages?: smoltalk.MessageJSON[];

  // which tool call caused the interrupt?
  toolCall?: smoltalk.ToolCallJSON;
};

export type InterruptState = {
  stack: StateStackJSON;
  globals: GlobalStoreJSON;
};

export type Interrupt<T = any> = {
  type: "interrupt";
  effect: string; // e.g. "std::read", "unknown"
  message: string; // human-readable description
  origin: string; // compiler-injected module origin
  interruptId: string; // nanoid — globally unique
  data: T;
  debugger?: boolean;
  interruptData?: InterruptData;
  checkpointId?: number;
  checkpoint?: Checkpoint;
  state?: InterruptState; // kept for backward compat migration shim
  runId: string; // unique ID for the agent run, persists across interrupt pauses/resumes
  /** The id of the model's tool call this question came out of, so a caller
   *  can tell two questions of one call from questions of two. With a
   *  subagent, it is the subagent's own call. Absent when no model called
   *  the code, and on a question from another process or program. */
  toolCallId?: string;
  // True when the raise site ASSIGNS the approval value (`const x = raise …`):
  // whoever approves this interrupt is expected to provide a value, and a
  // plain approve resolves the variable to `true`. Set by the compiler; absent
  // (falsy) on statement-position raises.
  expectsValue?: boolean;
  /** The fields an "always approve when" rule pins for the effect, as the
   *  program that raised it declares them. Absent when it declares none.
   *  A prompt reads this only when `from` is set: for this program's own
   *  interrupt it reads the registry (`scopedFieldsFor`). */
  alwaysScope?: ScopedField[];
  /** Where the interrupt came from, when it was not raised by this
   *  program's own code. Absent on the program's own raises. */
  from?: InterruptSource;
  /** Set on an interrupt a paused child process handed back, by the
   *  runtime that received it (`surfacedFromChildProcess` in ipc.ts). The
   *  child cannot leave it off. A child process's own raise has no
   *  `from`, so without this mark it reads as this program's own raise.
   *  Policy rules do not read it. It is for code that must tell the two
   *  apart, such as the agent server, which never sends a child
   *  process's `std::callerTool` on to the caller. */
  fromChildProcess?: true;
};

/** Where an interrupt came from, when a child of this run raised it and
 *  not the program's own code. Set by the runtime that receives the
 *  child's message, from what it knows of the child itself (`ChildSession`
 *  in ipc.ts), and never taken from the message: a child is trusted less
 *  than its parent. */
export type InterruptSource = {
  /** The address this program connected to. Null when this program did
   *  not make the connection itself, as when the interrupt reached it
   *  through a child process. */
  address: string | null;
  /** The labels this program gave the connection. */
  groups: string[];
  /** The connection's id. Null as `address` is. */
  connection: string | null;
  /** What the agent calls itself. For display, never for a rule. */
  name: string;
  /** Names of agents further along a chain. For display. */
  via: string[];
};

/** The `interrupt` field of the handler and resolution events. */
export function interruptSummary(intr: InterruptSummary): InterruptSummary {
  return { effect: intr.effect, message: intr.message, data: intr.data };
}

/** What `checkpointCreated` records about the interrupts a run stopped for. */
export function checkpointInterrupts(interrupts: Interrupt[]): CheckpointInterrupt[] {
  return interrupts.map((intr) => ({
    interruptId: intr.interruptId,
    ...interruptSummary(intr),
    origin: intr.origin,
    ...(intr.debugger ? { debugger: true } : {}),
  }));
}

export function interrupt<T = any>(opts: {
  effect: string;
  message: string;
  data: T;
  origin: string;
  runId: string;
  interruptId?: string;
  expectsValue?: boolean;
  alwaysScope?: ScopedField[];
  from?: InterruptSource;
}): Interrupt<T> {
  return {
    type: "interrupt",
    effect: opts.effect,
    message: opts.message,
    origin: opts.origin,
    interruptId: opts.interruptId || nanoid(),
    data: opts.data,
    runId: opts.runId,
    ...(opts.expectsValue ? { expectsValue: true } : {}),
    ...(opts.alwaysScope?.length ? { alwaysScope: opts.alwaysScope } : {}),
    ...(opts.from ? { from: opts.from } : {}),
  };
}

export function createDebugInterrupt<T = any>(
  data: T,
  checkpointId: number,
  checkpoint: Checkpoint,
  runId: string,
): Interrupt<T> {
  return {
    type: "interrupt",
    effect: "debug",
    message: "",
    origin: "",
    interruptId: nanoid(),
    data,
    debugger: true,
    checkpointId,
    checkpoint,
    runId,
  };
}

export { isInterrupt, hasInterrupts };

/**
 * Called from the generated CLI bootstrap (the `argv[1] === import.meta.url`
 * block) AFTER a top-level node returns. When a node is run directly from the
 * command line and produces an interrupt that no handler caught, the interrupt
 * comes back as an `Interrupt[]` in `result.data` — and the bootstrap would
 * otherwise just exit silently, leaving the user with no output and no clue.
 *
 * This prints a helpful message pointing at the handlers guide and exits
 * non-zero. It only runs on direct CLI execution: when the compiled module is
 * imported and the node is called from TypeScript, the bootstrap guard is false
 * and this is never reached — there, the caller is expected to inspect
 * `result.data` / `respondToInterrupts` itself, so a returned interrupt is fine.
 */
export async function reportUnhandledInterrupts(result: InterruptResult): Promise<void> {
  if (!hasInterrupts(result.data)) return;
  for (const it of result.data) {
    console.error(
      `\nInterrupt "${it.effect}" was not handled:\n` +
        `${describeInterrupt(it)}\n\n` +
        `You need to handle your interrupts by wrapping them in a handler.\n` +
        `See the guide: https://agency-lang.com/guide/handlers.html`,
    );
  }
  await exitProcess(1);
}

/** What a REPL prints when a turn returns interrupts nothing answered: the
 *  turn stopped there, so its reply was never shown. */
export function escapedTurnText(interrupts: Interrupt[]): string {
  const each = interrupts.map((it) => `Interrupt "${it.effect}":\n${describeInterrupt(it)}`);
  return [
    "The turn stopped on an interrupt that no handler answered, so it has no reply.",
    ...each,
  ].join("\n");
}

function describeInterrupt(it: Interrupt): string {
  return `  ${it.message}\n  ${JSON.stringify(it.data)}`;
}

export function isDebugger(obj: any): obj is Interrupt {
  return isInterrupt(obj) === true && obj.debugger === true;
}

export function isRejected(obj: any): obj is Rejected {
  return obj && obj.type === "reject";
}

export function isApproved(obj: any): obj is Approved {
  return obj && obj.type === "approve";
}

export type HandlerChainOutcome =
  | { kind: "rejected"; value: any }
  | { kind: "approved"; value: any }
  | { kind: "propagated" }
  | { kind: "noResponse" };

/** The interrupt fields visible to handlers and relayed between processes:
 * everything identifying WHAT is being decided, without the per-dispatch
 * bookkeeping (ids, checkpoints) the origin process owns. */
export type InterruptInfo = {
  effect: string;
  message: string;
  data: any;
  origin: string;
  expectsValue?: boolean;
  /** What to reject with when no handler settles the interrupt, where it
   *  would otherwise surface and pause the run. A handler that would ask a
   *  person itself passes instead, so another handler may still approve. */
  unanswered?: string;
  /** Set only with `from`: the scope the other agent sent for its effect,
   *  not checked yet. `scopeSentByAgent` checks it where it is used. */
  alwaysScope?: ScopedField[];
  /** Where it came from, when a child of this run raised it. A handler
   *  reads it to tell another agent's interrupt from the program's own. */
  from?: InterruptSource;
};

/** The "always" fields to send on with an interrupt: this program's
 *  declaration for its own raise, and what the other agent sent for one of
 *  its. Never this program's declaration for another agent's effect, which
 *  may share only the name. */
function alwaysScopeOf(interruptObj: InterruptInfo): ScopedField[] | undefined {
  return interruptObj.from === undefined
    ? alwaysScopeFor(interruptObj.effect)
    : interruptObj.alwaysScope;
}

/** Maximum nested-dispatch depth for `runHandlerChain`. Each dispatch descends
 *  one level in the frame's `handlerChainDepth`; exceeding this limit throws
 *  `HandlerRecursionError`. Picked to be well above any plausible legitimate
 *  nesting (a handler that calls one nested handler-aware operation, that itself
 *  calls another, etc.) but small enough that a runaway recursion is caught
 *  immediately rather than after hundreds of leaked handlers. See the case study
 *  in https://ampcode.com/threads/T-019e7a80-0a51-75ce-840e-89b5f595da5c where
 *  the unguarded recursion grew to ~500 handlers before the user noticed the
 *  freeze. */
const MAX_HANDLER_CHAIN_DEPTH = 10;

/** Current handler-chain nesting depth for the *active async lineage*.
 *
 *  Recursion depth is a property of the async call tree, NOT a global count.
 *  Storing it on the frame (rather than a single counter on `ctx`) means
 *  concurrent dispatches — e.g. an LLM firing 15 tool calls in one round, each of
 *  which interrupts while its siblings are still in flight — each inherit the
 *  SAME parent depth and independently descend one level. Their breadth never
 *  accumulates, so a wide fan-out is no longer mistaken for recursion. Only a
 *  handler whose own body raises another interrupt runs INSIDE this scope, so
 *  genuine self-re-entry still climbs the depth until it trips the guard.
 *
 *  The frame is never serialized, so there is nothing to reset across
 *  checkpoints or resumes — each scope unwinds automatically when its dispatch
 *  returns or throws. The value is the frame's `handlerChainDepth` field. It is
 *  read with `requireFrame`, which throws when there is no frame: reading "no
 *  frame" as depth 0 would let a lost frame turn this limit off. */

/** True when `entry` was registered in a branch the raise is not part of:
 *  a sibling fork arm, a sibling tool call of the same model round, or a
 *  branch of either. Such a handler is skipped, silently, the way the
 *  `eligible` filter skips one.
 *
 *  The rule is "the two stacks sit in separate subtrees": the raising
 *  stack is not the entry's stack or a branch of it, AND the entry's
 *  stack is not a branch of the raising stack. The first half is what
 *  isolates siblings. The second half makes the rule fail closed: if a
 *  raise path ever passes an ancestor of the stack it really runs on, a
 *  handler registered on that real branch is still consulted, as it was
 *  before this check existed, instead of being skipped. A raiser can be
 *  an ancestor of a live handler's stack only through such a mistake,
 *  because a parent stack waits while its branches run.
 *
 *  Every caller passes the stack the raise runs on:
 *    - generated `interrupt` code: `run.stack`, which inside a fork arm or
 *      a tool call is the branch stack `runInBranchAlsFrame` installed;
 *    - the TypeScript `interrupt()` (agencyInterrupt.ts): the stack of the
 *      run it was handed;
 *    - guard trips (guardTripInterrupt.ts): the stack whose gate tripped;
 *    - a subprocess's forwarded interrupt (ipc.ts): the stack `_run` was
 *      called on, which is an ancestor of everything the child does.
 *  `StateStack.parent` is live-only, but `runBatch` sets it on every entry
 *  into a branch, including re-entry after a resume, before the branch
 *  runs any code, so a resumed raise sees the same ancestry. */
function inSiblingBranch(entry: HandlerEntry, stack: StateStack | undefined): boolean {
  if (entry.stack === null || stack === undefined) {
    return false;
  }
  return !stack.isWithin(entry.stack) && !entry.stack.isWithin(stack);
}

/** Run all registered handlers for an interrupt (top of the stack first).
 * Emits handlerDecision/interruptResolved events along the way and returns
 * a summary outcome the caller uses to decide whether to propagate. */
async function runHandlerChain(
  outerRun: Run,
  stack: StateStack | undefined,
  interruptId: string,
  interruptObj: InterruptInfo,
  eligible?: (entry: HandlerEntry) => boolean,
): Promise<HandlerChainOutcome> {
  // Descend one level in the CURRENT async lineage (see
  // `handlerChainDepth`). Concurrent sibling dispatches each read the same
  // inherited parent depth, so fan-out breadth never accumulates; only a
  // handler whose body re-enters the chain nests inside the `run(...)` scope
  // below and climbs the depth.
  const frame = outerRun;
  const ctx = frame.ctx;
  if ((ctx.handlers ?? []).length > 0 && !stack) {
    throw new Error(
      "Cannot run interrupt handlers: no StateStack was passed in. " +
        "While a handler runs, the runtime records it on the StateStack. " +
        "That record is what stops a guard trip inside the handler from " +
        "pausing the run. With no stack there is nowhere to record the " +
        "handler, so that protection would silently turn off. To fix " +
        "this, pass the current StateStack when calling " +
        "interruptWithHandlers or gatherChainOutcome.",
    );
  }
  const depth = frame.handlerChainDepth + 1;
  if (depth > MAX_HANDLER_CHAIN_DEPTH) {
    throw new HandlerRecursionError(interruptObj.effect, MAX_HANDLER_CHAIN_DEPTH);
  }
  return withChildRun(frame, { handlerChainDepth: depth }, "its handlers", async (run) => {
    // Approvals collect in chain-walk order (innermost handler first) and
    // are merged once at the end via the effect's merge (effectMerge.ts).
    // For effects with no specific merge the default reproduces the
    // historical behavior exactly: the outermost approval overwrites.
    const approvals: any[] = [];
    let hasPropagation = false;
    const executing = executingHandlers(run);
    const chainSpanId = run.log.startSpan("handlerChain");
    // Walk a copy of the list. A sibling branch can leave its `handle`
    // block while a handler here is awaiting, and `removeHandler` splices
    // that entry out of the live list. Indexing the live list would then
    // land on the handler that just ran and run it a second time.
    const chain = [...(ctx.handlers ?? [])];
    try {
      for (let i = chain.length - 1; i >= 0; i--) {
        if (ctx.isCancelled(stack)) throw ctx.cancelledError(stack);
        const entry = chain[i];
        // Ineligible handlers never see the interrupt — no invocation,
        // no statelog decision, exactly as if they were not registered.
        // Guard trips use this for the registration-site visibility rule.
        if (eligible && !eligible(entry)) continue;
        // A handler registered in a sibling branch never hears this raise.
        // See `inSiblingBranch` for the rule and why it fails closed.
        if (inSiblingBranch(entry, stack)) {
          continue;
        }
        // A handler never hears its own raises: an entry currently
        // executing in this lineage is skipped and the rest of the chain
        // decides. Per-LINEAGE (the ALS), not the per-branch stack mark:
        // concurrent sibling dispatches on one branch must still reach a
        // handler that another dispatch is executing — only a raise from
        // within the handler's own body is its own. The stack mark below
        // serves the pause refusals, which want the coarser fact.
        // Re-entering the raiser was the only source of the
        // handler recursion, and the raiser's vote was never load-bearing
        // — the same author writes the raise and the handler. Safety is
        // fail-closed: an excluded entry contributes nothing, so the raise
        // executes only if an OUTER handler (or an explicit `with
        // approve`) approves it, and is rejected otherwise.
        if (executing.includes(entry)) {
          continue;
        }
        // A handler runs under its REGISTRATION site's budget: every
        // guard that was not live when it registered is suspended on
        // this branch for the duration of the call — not gating, not
        // charging, clock paused (see HandlerEntry and
        // StateStack.beginHandlerSuspension). Per handler, not per
        // chain: each handler in the chain has its own registration
        // site and therefore its own hidden set.
        const suspensionToken = stack ? stack.beginSuspension(entry.liveGuardIds) : undefined;
        stack!.executingHandlerEntries.push(entry);
        // Treat handler execution as atomic for the debugger — same as LLM tool calls.
        ctx.enterToolCall();
        let result: any;
        try {
          result = await runAsHandler(run, entry, (handlerRun) =>
            entry.fn(handlerRun, interruptObj),
          );
        } finally {
          const idx = stack!.executingHandlerEntries.lastIndexOf(entry);
          if (idx !== -1) {
            stack!.executingHandlerEntries.splice(idx, 1);
          }
          ctx.exitToolCall();
          if (suspensionToken !== undefined) {
            stack!.endSuspension(suspensionToken);
          }
        }
        // A handler that is a compiled def returns an AbortedResult when
        // an abort stops it mid-run (compiled frames convert aborts to
        // values). The handler chain is runtime machinery — the exception
        // domain — so the abort resumes its exception life here, exactly
        // as a throwing handler behaved before the value transport. Without
        // this, the aborted value would hit the invalid-shape error below
        // and the abort's cause would be swallowed.
        if (isAborted(result)) {
          throw result.toError();
        }
        // A handler that returns nothing means "pass". Normalize here so
        // the loop, statelog, and merge logic never see two spellings of
        // the same verdict.
        if (result === undefined) {
          result = { type: "pass" };
        }
        // Pre-bind the interrupt summary once so all handlerDecision /
        // interruptResolved events from this dispatch carry the same
        // {effect, message, data} payload — lets log readers see *what*
        // is being approved/rejected without needing a separate
        // interruptThrown event (which doesn't fire for synchronously-
        // resolved interrupts like `with approve`).
        const summary = interruptSummary(interruptObj);
        if (result.type === "pass") {
          run.log.handlerDecision({
            interruptId,
            handlerIndex: i,
            decision: "pass",
            interrupt: summary,
          });
          continue;
        }
        if (result.type === "reject") {
          // Only the per-handler decision event here. interruptResolved
          // events come from the ORIGIN dispatch's renderVerdict (and the
          // user-resolution loop) — a relay hop (a parent process rejecting
          // a child's interrupt via gatherChainOutcome) must not emit
          // terminal events into the shared trace. An interrupt can carry
          // more than one interruptResolved (chain outcome, then a user
          // decision); the LAST is authoritative.
          run.log.handlerDecision({
            interruptId,
            handlerIndex: i,
            decision: "reject",
            value: result.value,
            interrupt: summary,
          });
          return { kind: "rejected", value: result.value };
        }
        if (result.type === "propagate") {
          run.log.handlerDecision({
            interruptId,
            handlerIndex: i,
            decision: "propagate",
            interrupt: summary,
          });
          hasPropagation = true;
          continue;
        }
        if (result.type === "approve") {
          run.log.handlerDecision({
            interruptId,
            handlerIndex: i,
            decision: "approve",
            value: result.value,
            interrupt: summary,
          });
          approvals.push(result.value);
          continue;
        }
        throw new Error(
          `Handler returned invalid result type: ${JSON.stringify(result)}. Expected "approve", "reject", "propagate", "pass", or undefined.`,
        );
      }
    } finally {
      run.log.endSpan(chainSpanId); // end handlerChain span
    }
    if (hasPropagation) return { kind: "propagated" };
    if (approvals.length > 0) {
      return {
        kind: "approved",
        value: approvals.reduce(mergeFor(interruptObj.effect)),
      };
    }
    return { kind: "noResponse" };
  });
}

/** Merge two chain-segment outcomes with single-process precedence:
 * reject > propagate > approve > noResponse. `inner` is the segment closer
 * to the interrupt (e.g. the child process), `outer` the segment farther
 * from it (e.g. the parent). A double-approve merges through the EFFECT's
 * approval merge (effectMerge.ts) — std::guard grants accumulate; every
 * other effect keeps the historical IPC default, where the outer value
 * wins but a VALUELESS outer approve defers to the inner value (the
 * outcome travels as JSON, which cannot distinguish an absent value from
 * an explicit undefined). */
export function mergeChainOutcomes(
  effect: string,
  inner: HandlerChainOutcome,
  outer: HandlerChainOutcome,
): HandlerChainOutcome {
  if (inner.kind === "rejected") return inner;
  if (outer.kind === "rejected") return outer;
  if (inner.kind === "propagated" || outer.kind === "propagated") {
    return { kind: "propagated" };
  }
  if (outer.kind === "approved") {
    const innerValue = inner.kind === "approved" ? inner.value : undefined;
    return {
      kind: "approved",
      value: mergeForIpc(effect)(innerValue, outer.value),
    };
  }
  if (inner.kind === "approved") return inner;
  return { kind: "noResponse" };
}

/** The distributed handler chain, evaluated from this process outward:
 * run the local chain; local reject is final (fail-fast, matching the
 * single-process short-circuit); otherwise, if this run has a parent
 * (`parentOf`: the one its invocation named, or the parent process when
 * this process is itself a subprocess), consult the parent and merge.
 * Nested subprocesses recurse through this same function on each hop.
 *
 * `interruptId`: the interrupt's id — the CHILD's id when relaying, or the
 * freshly-minted one at the origin dispatch — so every process's
 * handlerDecision/interruptResolved statelog events correlate with the
 * originating interrupt (ids are preserved verbatim end-to-end).
 *
 * `parentDecided` lets the origin caller (`interruptWithHandlers`)
 * attribute the verdict: it distinguishes a verdict the parent hop actually
 * participated in from one settled purely by local handlers (the
 * `resolvedBy: "ipc" | "handler"` tag). Neither this function nor
 * `runHandlerChain` emits terminal statelog events — the origin's
 * `renderVerdict` is the sole emitter, so relay hops (a parent process
 * evaluating a child's interrupt) contribute only handlerDecision events
 * to the shared trace. */
export async function gatherChainOutcome(
  run: Run,
  interruptObj: InterruptInfo,
  stack: StateStack | undefined,
  interruptId: string,
  eligible?: (entry: HandlerEntry) => boolean,
): Promise<{ outcome: HandlerChainOutcome; parentDecided: boolean }> {
  const local = await runHandlerChain(run, stack, interruptId, interruptObj, eligible);
  if (local.kind === "rejected") {
    // Local reject is final — fail-fast, the parent is never consulted.
    return { outcome: local, parentDecided: false };
  }
  const parent = parentOf(run.ctx);
  // A child process whose channel is gone still goes in, so the send throws
  // and this run does not decide alone.
  if (parent !== null || isIpcMode()) {
    const parentOutcome = await sendInterruptOn(
      parent,
      { ...interruptObj, alwaysScope: alwaysScopeOf(interruptObj) },
      interruptId,
    );
    return {
      outcome: mergeChainOutcomes(interruptObj.effect, local, parentOutcome),
      parentDecided: parentOutcome.kind !== "noResponse",
    };
  }
  return { outcome: local, parentDecided: false };
}

/** What a raise site is told when no handler and no policy rule answered
 *  and the run cannot pause to ask anyone. */
export function nobodyToAsk(effect: string): string {
  return `Nobody approved "${effect}", and this call cannot pause to ask.`;
}

/** The outcome a run that cannot pause reports for an interrupt its chain
 *  left unsettled: a rejection. Any other outcome is returned as it is.
 *
 *  This is for the parent side of a subprocess. A child's raise that the
 *  child's own chain did not settle is sent here, and this process reports
 *  its chain's outcome for the child to merge. "No answer" from both
 *  sides means the child pauses and hands its interrupts back, and a run
 *  that cannot pause has nowhere to put them. The same goes for a run that
 *  could pause and never be resumed. Reporting a rejection makes
 *  it final in the child, at the raise, which is what `renderVerdict` does
 *  for a raise in this process. */
export function outcomeForRunThatCannotPause(
  run: Run,
  effect: string,
  outcome: HandlerChainOutcome,
): HandlerChainOutcome {
  if (outcome.kind !== "noResponse" && outcome.kind !== "propagated") {
    return outcome;
  }
  const refusal = run.ctx.cannotPause
    ? nobodyToAsk(effect)
    : run.stack.whyPauseCannotResume(run.calls.frame);
  return refusal === null ? outcome : { kind: "rejected", value: refusal };
}

/** What a raise at the top level of a child program is told when the
 *  parent sent it on to a person. That code cannot pause to ask. */
export function topLevelOfChildRefusal(effect: string): string {
  return (
    `Nobody approved "${effect}" for code at the top level of a child ` +
    `program, which cannot pause to ask. The parent program sent it on to ` +
    `a person: a rule or handler of its own did, or it sends on whatever ` +
    `it has no answer for (sandbox.unansweredChildInterrupts). A ` +
    `\`with approve\` in the child does not change that. Add a rule for ` +
    `"${effect}" to the parent's policy.`
  );
}

/** Render a merged chain outcome into the shape `interruptWithHandlers`
 * returns, emitting the matching statelog event: approved/rejected resolve
 * in place; propagated/noResponse surface to the user as an Interrupt[].
 * Shared by the IPC and non-IPC decision paths so verdict rendering and
 * statelog dispatch live in exactly one place. */
function renderVerdict(
  run: Run,
  merged: HandlerChainOutcome,
  interruptId: string,
  interruptObj: InterruptInfo,
  resolvedBy: "ipc" | "handler",
  cannotResume: string | null,
): Interrupt[] | Approved | Rejected {
  const ctx = run.ctx;
  const { effect, message, data, origin } = interruptObj;
  const summary = interruptSummary(interruptObj);
  if (merged.kind === "rejected") {
    run.log.interruptResolved({
      interruptId,
      outcome: "rejected",
      resolvedBy,
      interrupt: summary,
    });
    return { type: "reject", value: merged.value };
  }
  if (merged.kind === "approved") {
    run.log.interruptResolved({
      interruptId,
      outcome: "approved",
      resolvedBy,
      interrupt: summary,
    });
    return { type: "approve", value: merged.value };
  }
  // The raise said what to do when nobody settles it. Every handler has
  // been asked by now: an approval or a rejection returned above.
  if (interruptObj.unanswered !== undefined) {
    run.log.interruptResolved({
      interruptId,
      outcome: "rejected",
      resolvedBy,
      interrupt: summary,
    });
    return { type: "reject", value: interruptObj.unanswered };
  }
  // An interrupt raised inside a handler function cannot surface: asking
  // the user means pausing, and a handler function has no step counters
  // to pause into. Refuse as a rejection rather than killing the run —
  // the raise site gets a failed Result explaining why, and the handler
  // carries on degraded.
  //
  // No resolvedBy gate: renderVerdict has exactly one call site (the
  // origin dispatch below) and resolvedBy is "ipc" whenever a PARENT
  // process decided — a subprocess handler's raise under a propagating
  // parent arrives here exactly that way, and gating on "handler" would
  // skip the refusal for it.
  //
  // The message must not suggest `with approve` as the fix: propagation
  // beats collected approvals in the merge (hasPropagation returns before
  // approvals are consulted), so under a propagating outer handler an
  // in-handler `with approve` does not prevent this refusal.
  if (insideHandlerFunction(run)) {
    run.log.interruptResolved({
      interruptId,
      outcome: "rejected",
      resolvedBy,
      interrupt: summary,
    });
    return {
      type: "reject",
      value:
        `Cannot ask the user about "${effect}" from inside a handler ` +
        `function: answering would require pausing, and a handler cannot ` +
        `pause. Have an outer handler approve or reject this effect ` +
        `instead.`,
    };
  }
  // Top-level code of a child program cannot pause either: it runs before
  // any node, so there is no checkpoint to take. The author is told to
  // write `with approve` there, and has. But a parent's "propagated" beats
  // that approval, so without this the raise would fail in
  // `Checkpoint.fromStateStack` with advice the author already followed.
  // Reject it and say what happened. Only when a parent took part
  // (`resolvedBy` is "ipc"): a raise at the top level of a program with no
  // parent keeps that error, whose advice is right there.
  if (resolvedBy === "ipc" && ctx.stateStack.currentNodeId() === undefined) {
    run.log.interruptResolved({
      interruptId,
      outcome: "rejected",
      resolvedBy,
      interrupt: summary,
    });
    return { type: "reject", value: topLevelOfChildRefusal(effect) };
  }
  // A served function call runs one time, with no node to pause at, so
  // there is nobody to surface this to. Reject it, as `agency run` rejects
  // an interrupt nobody answered when it has no approval flags. Every
  // handler and the root policy have been asked by now: an approval or a
  // rejection from any of them returned above.
  if (ctx.cannotPause) {
    run.log.interruptResolved({
      interruptId,
      outcome: "rejected",
      resolvedBy,
      interrupt: summary,
    });
    return { type: "reject", value: nobodyToAsk(effect) };
  }
  // A resume from here would stop with an error, so an approval could never
  // be used. Say so now, before a person is asked.
  if (cannotResume !== null) {
    run.log.interruptResolved({
      interruptId,
      outcome: "rejected",
      resolvedBy,
      interrupt: summary,
    });
    return { type: "reject", value: cannotResume };
  }
  // propagated or noResponse — surface to the user. The prompt runner, a
  // batch, and the guard gate log checkpointCreated with this interrupt when
  // they take the checkpoint. An `interrupt` statement's own checkpoint
  // (agencyInterrupt.ts, interruptReturn.mustache) logs nothing yet.
  const intr = interrupt({
    effect,
    message,
    data,
    origin,
    runId: ctx.getRunId(),
    interruptId,
    expectsValue: interruptObj.expectsValue,
    alwaysScope: alwaysScopeOf(interruptObj),
    from: interruptObj.from,
  });
  run.log.interruptThrown({
    interruptId: intr.interruptId,
    interruptData: data,
  });
  // Record what the handler chain concluded before the interrupt surfaces:
  // "propagated" (a handler sent it up) or "passed" (the chain finished
  // without deciding — every handler passed, or none existed). Without this,
  // a trace could not tell deliberate handler behavior from a run that died
  // mid-interrupt (#736). resolvedBy is null: nothing RESOLVED anything —
  // which handler propagated or passed is already on the handlerDecision
  // events, and claiming "handler" here would assert a handler was involved
  // even when the chain was empty. If the user later decides, a second
  // interruptResolved (resolvedBy "user") follows — consumers take the LAST
  // event for an interruptId as authoritative.
  run.log.interruptResolved({
    interruptId: intr.interruptId,
    outcome: merged.kind === "propagated" ? "propagated" : "passed",
    resolvedBy: null,
    interrupt: summary,
  });
  return [intr];
}

export async function interruptWithHandlers<T = any>(
  run: Run,
  effect: string,
  message: string,
  data: T,
  origin: string,
  // `expectsValue: true` marks an assignment-position raise (`const x = raise
  // …`): handlers and the surfaced Interrupt see that an approval value is
  // expected. `eligible` filters WHICH handlers may see this interrupt —
  // guard trips use it for the registration-site rule (a handler
  // registered inside the tripped guard cannot adjudicate it); skipped
  // handlers emit no statelog decision, exactly as if they were not
  // registered. `stack` is the stack the handlers are recorded on while
  // they run, and defaults to the run's own. `frame` is the frame that would
  // pause to ask, and defaults to the one whose step raises. `unanswered` is
  // `InterruptInfo.unanswered`. `stepRunsAgain` is set by a raise from
  // TypeScript: a resume runs the helper from its start to get back to the
  // raise. An `interrupt` statement looks for its answer before anything
  // else in its step, so a call in its message is not made again.
  opts?: {
    expectsValue?: boolean;
    unanswered?: string;
    eligible?: (entry: HandlerEntry) => boolean;
    stack?: StateStack;
    frame?: State;
    stepRunsAgain?: boolean;
  },
): Promise<Interrupt<T>[] | Approved | Rejected> {
  assertUsable(run, "raise an interrupt");
  const stack = opts?.stack ?? run.stack;
  const interruptObj: InterruptInfo = { effect, message, data, origin };
  if (opts?.expectsValue) interruptObj.expectsValue = true;
  if (opts?.unanswered !== undefined) interruptObj.unanswered = opts.unanswered;
  const interruptId = nanoid();
  // The origin dispatch of the distributed chain: gatherChainOutcome walks
  // the local segment and — in IPC mode — consults the parent and merges
  // (the same walk every relay hop performs in handleChildInterrupt).
  // The verdict is rendered LOCALLY: the parent reports, this process
  // decides. A propagated/noResponse merge renders as an Interrupt[] — in a
  // subprocess that is the pause path (the batch bubbles through the normal
  // propagate machinery and the bootstrap converts it into an `interrupted`
  // terminal message).
  const { outcome, parentDecided } = await gatherChainOutcome(
    run,
    interruptObj,
    stack,
    interruptId,
    opts?.eligible,
  );
  const finished = opts?.stepRunsAgain ? run.calls.finished : null;
  return renderVerdict(
    run,
    outcome,
    interruptId,
    interruptObj,
    parentDecided ? "ipc" : "handler",
    finished !== null
      ? earlierCallThenRaiseMessage(finished)
      : stack.whyPauseCannotResume(opts?.frame ?? run.calls.frame),
  );
}

// A resume batch, validated before it can reach interrupt-resume execution.
// The generated resume code acts only on `"approve"` and `"reject"`, so a
// malformed response would otherwise fall through and continue execution *past*
// the interrupt. The schema also enforces equal lengths and unique interrupt
// IDs — the response map is ID-keyed, so duplicates would silently overwrite.
// Each item schema keeps only the identity fields it gates on; interrupts and
// responses carry more fields, which parse harmlessly.
const ResumeBatchSchema = z
  .object({
    interrupts: z
      .array(z.object({ type: z.literal("interrupt"), interruptId: z.string().min(1) }))
      .min(1),
    responses: z.array(z.object({ type: z.enum(["approve", "reject"]) })),
  })
  .refine((batch) => batch.interrupts.length === batch.responses.length, {
    // Name the counts — this is the actionable message TS callers of
    // respondToInterrupts see, and a test pins that it mentions them.
    error: (issue) => {
      const batch = issue.input as { interrupts: unknown[]; responses: unknown[] };
      return `expected ${batch.interrupts.length} responses but got ${batch.responses.length}`;
    },
  })
  .refine(
    (batch) =>
      new Set(batch.interrupts.map((interrupt) => interrupt.interruptId)).size ===
      batch.interrupts.length,
    { message: "interrupt IDs must be unique" },
  );

/**
 * Validate a resume batch. Returns the first problem as a message, or `null`
 * when the batch is well-formed. `safeParse` never throws — a `null` or
 * primitive item is a validation error, not a crash.
 */
export function validateResumeBatch(interrupts: unknown, responses: unknown): string | null {
  const result = ResumeBatchSchema.safeParse({ interrupts, responses });
  return result.success ? null : result.error.issues[0].message;
}

/** Build the ID-keyed response map for `respondToInterrupts`. Extracted
 * to keep the main function under the structural lint limit. */
function buildResponseMap(
  interrupts: Interrupt[],
  responses: InterruptResponse[],
): Record<string, { response: InterruptResponse }> {
  // Defense in depth: non-HTTP callers (MCP, direct embedders) reach here
  // without the adapter's check, so the same validator gates this path too.
  const validationError = validateResumeBatch(interrupts, responses);
  if (validationError) {
    throw new Error(`respondToInterrupts: ${validationError}`);
  }
  // Null-prototype: interruptId comes from the (client-echoed) request, so an id
  // like "__proto__" must be a plain key, not a write to the map's prototype.
  const responseMap: Record<string, { response: InterruptResponse }> = Object.create(null);
  for (let i = 0; i < interrupts.length; i++) {
    responseMap[interrupts[i].interruptId] = {
      response: deepClone(responses[i]),
    };
  }
  return responseMap;
}

/** Inner resume loop: runs the graph and reacts to RestoreSignal until the
 * agent either returns or yields another batch of interrupts. */
async function runResumeLoop(
  execCtx: RuntimeContext<GraphState>,
  startNodeName: string,
  agentStartTime: number,
  /** Fire `onAgentEnd` when this leg ends with a value: the run began
   *  in `runNode`, and an attached debugger is running its last legs.
   *  `lineage` is the resume's, read before its first await. */
  agentEnd: { fire: boolean; lineage: Lineage } = { fire: false, lineage: lineageOf(undefined) },
): Promise<any> {
  let nodeName = startNodeName;
  while (true) {
    try {
      // Seed an ALS frame so stdlib helpers and `callHook` reads (which
      // post-ALS-migration look up `ctx` / `stack` / `threads` via
      // `getRuntimeContext()`) see the resumed run's context.
      //
      // This is a bootstrap frame: it only covers the small slice of
      // execution between entering `graph.run` and the first
      // `Runner.runInScope` inside the resumed node body — generated
      // node bodies re-install ALS with the actual per-node
      // `ThreadStore` (reconstituted by `setupNode` from
      // `stack.threads` JSON) on every step. So the threads slot here
      // is intentionally a `BootstrapThreadStore` — if anything inside
      // graph dispatch / setupNode tries to reach for it, the throw
      // surfaces the bug instead of letting a write silently land in
      // a discarded placeholder.
      const result = await runInBootstrapFrame(execCtx, (run) =>
        execCtx.graph.run(
          nodeName,
          { data: {}, ctx: execCtx, isResume: true, run },
          {
            onNodeEnter: (id) => execCtx.stateStack.nodesTraversed.push(id),
            statelogClient: execCtx.rootLogWithSpans,
            finalValueInAgentEnd: true,
          },
        ),
      );
      await throwIfNodeResultAborted(result, execCtx, { endsRun: true });
      const returnObject = createReturnObject({ result, globals: execCtx.globals });
      if (hasInterrupts(returnObject.data)) {
        await execCtx.pauseTraceWriter();
      } else {
        execCtx.rootLog.agentEnd({
          entryNode: nodeName,
          result: returnObject.data,
          timeTaken: performance.now() - agentStartTime,
          tokenStats: tokenStatsOf(execCtx.invocationUsage.snapshot()),
        });
        if (agentEnd.fire) {
          await fireAgentEnd(
            execCtx,
            nodeName,
            returnObject,
            result?.messages ?? ThreadStore.withDefaultActive(execCtx.rootLog),
            agentEnd.lineage,
          );
        }
        await execCtx.closeTraceWriter();
      }
      return returnObject;
    } catch (e) {
      if (e instanceof PauseSignal) {
        return await pausedReturnObject(execCtx, e);
      }
      if (e instanceof RestoreSignal) {
        nodeName = applyRestoreSignal(execCtx, e);
        continue;
      }
      throw e;
    }
  }
}

export type ResumeCliFromCheckpointArgs = {
  ctx: RuntimeContext<GraphState>;
  checkpoint: Checkpoint;
  overrides?: ResumeOverrides;
  edits?: CheckpointEdit[];
};

/** Resume a checkpoint as a complete CLI run, including lifecycle events and
 * trace finalization. Like `runNode`, the result carries the run's `usage`
 * and `traceId`. */
export async function resumeCliFromCheckpoint(args: ResumeCliFromCheckpointArgs): Promise<any> {
  // As `runNode` does for a fresh run: a resumed program can hold a
  // question too, and `agency attach` reaches it through this.
  registerAttach({
    ctx: args.ctx,
    nodeName: args.checkpoint.nodeId,
    host: args.ctx.host,
    functions: attachFunctionsFor(args.ctx),
  });
  const resolved = resolveInvocation({
    kind: "fresh",
    inheritedRunId: getSubprocessRunInfo().runId,
    environmentTraceId: args.ctx.host.settings.read(TRACE_ID_ENV) ?? undefined,
    checkpointTraceId: args.checkpoint.traceId,
  });
  const execCtx = await args.ctx.createExecutionContext(resolved);
  const agentStartTime = performance.now();
  let agentRunSpanId: ReturnType<typeof execCtx.rootLogWithSpans.startSpan> | undefined;
  let outcome: RawOutcome<RunNodeCoreResult<any>>;
  try {
    // The span opens before the restore so that the restore's own events
    // (checkpointRestored, the user's approval) land inside the run and not
    // at the trace root. Restoring replaces the state stack and globals but
    // never the span stack, so the span survives it.
    agentRunSpanId = execCtx.rootLogWithSpans.startSpan("agentRun");
    execCtx.rootLog.agentStart({ entryNode: args.checkpoint.nodeId, args: {} });
    const checkpoint = await restoreForResume(execCtx, {
      checkpoint: args.checkpoint,
      overrides: args.overrides,
      edits: args.edits,
    });
    execCtx.stateStack.markReentry();
    const value = await runResumeLoop(execCtx, checkpoint.nodeId, agentStartTime);
    outcome = { status: "returned", value };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    execCtx.rootLog.error({ errorType: "runtimeError", message: errorMessage });
    execCtx.rootLog.agentEnd({
      entryNode: args.checkpoint.nodeId,
      timeTaken: performance.now() - agentStartTime,
      tokenStats: tokenStatsOf(execCtx.invocationUsage.snapshot()),
    });
    outcome = { status: "threw", error };
  } finally {
    if (agentRunSpanId !== undefined) {
      execCtx.rootLogWithSpans.endSpan(agentRunSpanId);
    }
  }
  const failed = outcome.status === "threw";
  const served = await finishServedInvocation(execCtx, outcome, async () => {
    // Remote statelog POSTs are not awaited here; see finalizeExecCtx.
    try {
      // A run that returned has already closed or paused its trace.
      if (failed) {
        await execCtx.closeTraceWriter();
      }
    } finally {
      execCtx.cleanup();
    }
  });
  return unwrapWithUsage(await settleStops(args.ctx, served, {}));
}

type RespondToInterruptsArgs = {
  ctx: RuntimeContext<GraphState>;
  interrupts: Interrupt[];
  responses: InterruptResponse[];
  overrides?: Record<string, unknown>;
  /** Edits proper, applied after the overrides; `at` is the stop they
   *  are made at, when the caller has a stop record. */
  edits?: CheckpointEdit[];
  at?: StopAt;
  metadata?: Record<string, any>;
  /** The caller's callbacks for this resume leg. A checkpoint cannot hold
   *  functions, so the ones the node call took do not carry over. */
  callbacks?: AgencyCallbacks;
  // Per-invocation config override for this resume leg. The resolver keeps the
  // original interrupt.runId and ignores any supplied traceId; only the config
  // projection is applied.
  invocation?: InvocationOptions;
  // The caller's cancel and pause handles for this resume leg.
  abortSignal?: AbortSignal;
  pauseSignal?: AbortSignal;
};

async function respondToInterruptsCore(
  args: RespondToInterruptsArgs,
): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  const { ctx, interrupts, responses, metadata = {} } = args;
  const responseMap = buildResponseMap(interrupts, responses);

  // All interrupts share the same checkpoint — grab from first
  const interrupt = deepClone(interrupts[0]);
  const checkpoint =
    interrupt.checkpoint ??
    (interrupt.checkpointId !== undefined
      ? ctx.checkpoints?.get(interrupt.checkpointId)
      : undefined);
  if (!checkpoint) {
    throw new Error(
      "No checkpoint found for interrupt. The interrupt may have been created with an older format.",
    );
  }

  // Resume always keeps interrupt.runId; the resolver ignores any supplied
  // traceId and applies only the per-invocation config projection.
  const resolved = resolveInvocation({
    kind: "resume",
    options: args.invocation,
    runId: interrupt.runId,
  });
  return runResumeInvocation({
    ctx,
    resolved,
    checkpoint,
    overrides: { locals: args.overrides },
    edits: args.edits,
    at: args.at,
    metadata,
    signals: { abortSignal: args.abortSignal, pauseSignal: args.pauseSignal },
    afterCheckpointRestored: (execCtx) => {
      if (isIpcMode()) {
        return;
      }
      for (let i = 0; i < interrupts.length; i++) {
        const resolvedOutcome = responses[i].type === "approve" ? "approved" : "rejected";
        execCtx.rootLog.interruptResolved({
          interruptId: interrupts[i].interruptId,
          outcome: resolvedOutcome,
          resolvedBy: "user",
        });
      }
    },
    afterRestore: (execCtx) => {
      execCtx.setInterruptResponses(responseMap);
      execCtx.stateStack.markReentry();
    },
  });
}

type ResumeInvocationArgs = {
  ctx: RuntimeContext<GraphState>;
  resolved: ResolvedInvocation;
  checkpoint: Checkpoint;
  overrides?: ResumeOverrides;
  edits?: CheckpointEdit[];
  at?: StopAt;
  metadata?: ResumeMetadata;
  signals: ExternalSignals;
  afterCheckpointRestored?: (execCtx: RuntimeContext<GraphState>) => void;
  afterRestore?: (execCtx: RuntimeContext<GraphState>) => void;
};

/** The one resume lifecycle shared by interrupt response and checkpoint
 *  resume: a fresh execution context, restore, the agentRun span, the loop,
 *  error logging, and the served outcome. The two callers differ only in
 *  what they do around the restore, which the two callbacks carry.
 *
 *  A single lifecycle boundary covers all resume setup AND execution, so a
 *  setup failure still yields an outcome-with-usage and still runs cleanup. */
async function runResumeInvocation(
  args: ResumeInvocationArgs,
): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  const { ctx, resolved, checkpoint, metadata = {} } = args;
  // A resume does not remember the invocation's signal, so the caller of
  // this leg passed it again, and it cancels this leg as it did the first.
  const signals = withInvocationSignal(args.signals, resolved.signal);
  // run-read-ok: a root run, read before the first await for onAgentEnd.
  const lineage = lineageOf(currentRunOrNone());
  const execCtx = await ctx.createExecutionContext(resolved);
  setTypescriptOnlyCallbacks(execCtx, metadata.callbacks);
  const agentStartTime = performance.now();
  let agentRunSpanId: ReturnType<typeof execCtx.rootLogWithSpans.startSpan> | undefined;
  let outcome: RawOutcome<RunNodeCoreResult<any>>;
  try {
    // Opened before the restore, so checkpointRestored and the user's
    // approval sit inside this run's span (see resumeCliFromCheckpoint).
    agentRunSpanId = execCtx.rootLogWithSpans.startSpan("agentRun");
    execCtx.rootLog.agentStart({ entryNode: checkpoint.nodeId, args: {} });
    await restoreForResume(execCtx, {
      checkpoint,
      policy: resolved.policy,
      overrides: args.overrides,
      edits: args.edits,
      at: args.at,
      metadata,
      afterCheckpointRestored: () => args.afterCheckpointRestored?.(execCtx),
    });
    args.afterRestore?.(execCtx);

    const value = await withExternalSignals(execCtx, signals, () =>
      runResumeLoop(execCtx, checkpoint.nodeId, agentStartTime, {
        fire: firesAgentEnd(metadata),
        lineage,
      }),
    );
    outcome = { status: "returned", value };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    execCtx.rootLog.error({ errorType: "runtimeError", message: errorMessage });
    execCtx.rootLog.agentEnd({
      entryNode: checkpoint.nodeId,
      timeTaken: performance.now() - agentStartTime,
      tokenStats: tokenStatsOf(execCtx.invocationUsage.snapshot()),
    });
    outcome = { status: "threw", error };
  } finally {
    // Guarded: a setup failure before the span was opened leaves it undefined.
    if (agentRunSpanId !== undefined) {
      execCtx.rootLogWithSpans.endSpan(agentRunSpanId); // end agentRun span
    }
  }
  // Resume tears down with cleanup(); wrap it to match the cleanup shape.
  return finishServedInvocation(execCtx, outcome, async () => execCtx.cleanup());
}

export type ResumeFromCheckpointArgs = {
  ctx: RuntimeContext<GraphState>;
  paused: PausedCheckpoint;
  /** Edits to the paused checkpoint before it runs on. */
  edits?: CheckpointEdit[];
  metadata?: ResumeMetadata;
  /** The caller's callbacks for this resume leg, as on respondToInterrupts. */
  callbacks?: AgencyCallbacks;
  abortSignal?: AbortSignal;
  pauseSignal?: AbortSignal;
  // Per-invocation config and root policy for this resume leg, with the same
  // contract as respondToInterrupts: the paused runId is kept, and a host that
  // started the run with a policy passes the same one here.
  invocation?: InvocationOptions;
};

/** Continue a run that an external pause stopped. Keeps the paused run's id,
 *  checks code fingerprints, reinstalls the root policy and budget, and runs
 *  the same loop as an interrupt response, so the result can again be a
 *  value, interrupts, or another paused checkpoint. Takes edits, not the
 *  old overrides; a caller who wants to replay uses rewindFrom. */
export async function resumeFromCheckpoint(given: ResumeFromCheckpointArgs): Promise<any> {
  const args = { ...given, metadata: withResumeCallbacks(given.metadata, given.callbacks) };
  if (!args.paused.runId) {
    throw new Error("Cannot resume: the paused value has no run id");
  }
  const resolved = resolveInvocation({
    kind: "resume",
    options: args.invocation,
    runId: args.paused.runId,
  });
  const served = await runResumeInvocation({
    ctx: args.ctx,
    resolved,
    checkpoint: deepClone(args.paused.checkpoint),
    edits: args.edits,
    metadata: args.metadata,
    signals: { abortSignal: args.abortSignal, pauseSignal: args.pauseSignal },
    afterRestore: (execCtx) => execCtx.stateStack.markReentry(),
  });
  if (isAttachedResume(args.metadata)) {
    return unwrapWithUsage(served);
  }
  const settled = await settleStops(args.ctx, served, {
    invocation: args.invocation,
    callbacks: args.metadata?.callbacks,
    abortSignal: args.abortSignal,
    pauseSignal: args.pauseSignal,
  });
  return unwrapWithUsage(settled);
}

/** Public entry point — returns the resume result with its usage snapshot
 *  attached, or throws the identical original error. */
export async function respondToInterrupts(args: RespondToInterruptsArgs): Promise<any> {
  return unwrapWithUsage(await settledResume(args));
}

/** Serve-only entry point: hands the resume outcome (result/error + usage
 *  snapshot) to the serve adapter instead of unwrapping it. */
export async function respondToInterruptsForServe(
  args: RespondToInterruptsArgs,
): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  return settledResume(args);
}

/** The resume's outcome with its debug stops answered by an attached
 *  debugger (`settleStops`), unless the resume is the debugger's own. */
async function settledResume(
  given: RespondToInterruptsArgs,
): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  const args = { ...given, metadata: withResumeCallbacks(given.metadata, given.callbacks) };
  const outcome = await respondToInterruptsCore(args);
  if (isAttachedResume(args.metadata)) {
    return outcome;
  }
  return settleStops(args.ctx, outcome, {
    invocation: args.invocation,
    callbacks: args.metadata?.callbacks,
    abortSignal: args.abortSignal,
    pauseSignal: args.pauseSignal,
  });
}
