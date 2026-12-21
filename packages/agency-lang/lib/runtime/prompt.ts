import { requireCapabilities } from "../host/host.js";
import { forgetSpan } from "../statelog/spanSlot.js";
import * as smoltalk from "smoltalk";
import { UserContentInput } from "smoltalk";
import { AgencyFunction } from "./agencyFunction.js";
import type { Run } from "./asyncContext.js";
import { harvestReplyAttachments, appendReplyMarker } from "./replyAttachments.js";
import {
  runInitialBoundary,
  runRoundBoundary,
  runGateAndFeedback,
  runHandoffGate,
  type BoundaryContext,
} from "./turnBoundary.js";
import { AgencyCancelledError, describeAbortCause, isAbortError, readCause } from "./errors.js";
import { type ProviderUsageKind } from "./invocationUsage.js";
import { decideValidationRetry, resolveRetryPolicy } from "./llmRetry.js";
import type { FinalReplyRetryReason, RetryConfig } from "./llmRetry.js";
import {
  advanceRetryAttempt,
  finalReplyDecision,
  pushRetryNote,
  RETRY_ERROR_TYPE,
  removeRetriedReply,
  type FinalReplyFrame,
} from "./finalReplyRetry.js";
import { mergeFields, withLocalDefaults, type ReplyLimits } from "./localDefaults.js";
import { roundWarningSettings, type WarnAtRoundsLeft } from "./roundWarning.js";
// See docs/dev/agents/promptRunner.md — the dispatch + retry driver lives next door.
import { armCallTimeout, runWithRetry } from "./llmDispatch.js";
import { redactMessagesForLog } from "./promptEvents.js";
import { markThreadCancelled, needsThreadRepair, restoreThreadForResume } from "./threadRepair.js";
import { isGuardExceededError } from "./guard.js";
import { callHook, invokeCallbacks } from "./hooks.js";
import { hasInterrupts, isRejected } from "./interrupts.js";
import { withHostKeys } from "./llmClient.js";
import type { CallConfig } from "./llmConfig.js";
import { callTarget, providerOf } from "./modelIdentity.js";
import { setupFunction } from "./node.js";
// See docs/dev/agents/promptRunner.md for the control-flow abstraction used here.
import {
  BranchRunner,
  PromptBailout,
  PromptRunner,
  llmCallKey,
  type WhichLlmCall,
} from "./promptRunner.js";
import { withCallDepth } from "./callDepth.js";
import { partitionIntrinsicCalls, runIntrinsicCall } from "./intrinsicTools.js";
import { recordToolCall } from "./toolCallRecord.js";
import { callOnBranch } from "./branchCall.js";
import type { RunBatchResult } from "./runBatch.js";
import { warnOnOversizedToolSchemas } from "./toolSchemaSize.js";
import { assertNoHiddenNameClash, checkToolList, type CheckedToolList } from "./toolList.js";
import {
  declaredHiddenTools,
  NO_CATALOG,
  readHiddenCatalog,
  syncShownTools,
} from "./hiddenTools.js";
import {
  computeGateVerdict,
  gateInput,
  DEFAULT_MAX_REPEATED_TOOL_CALLS,
  isRepeatedTooOften,
  loopFailure,
  nextBadArgumentRounds,
  noteRepeat,
  refusalMessage,
  runnableHandoffs,
  repeatKey,
  repeatedCallMessage,
  repeatsBefore,
  resetRepeat,
  configOffered,
  roundCap,
  toolsOffered,
  type CallingReply,
  type GateState,
  type GateVerdict,
  type RepeatStreak,
  resultCap,
} from "./toolLoopGuards.js";
import { GuardTripRetry, raiseGuardTripsUntilClear } from "./guardTripInterrupt.js";
import { initLoopFrame } from "./loopFrame.js";
import { failure, isFailure, markDestructiveWork, runtimeFailure } from "./result.js";
import type { SourceLocationOpts } from "./state/checkpointStore.js";
import type { RuntimeContext } from "./state/context.js";
import type { LlmDefaults } from "../stdlib/llm.js";
import {
  closeHandoff,
  dropHandoffToolCall,
  handoffNotStartedMessage,
  handoffOutcomeFor,
  handoffScopeKey,
  recordTurnMark,
  runEndTurnStep,
  stripHandoffSystemMessages,
  type DeferredHandBack,
  type TurnEnded,
  type TurnMarks,
} from "./handoff.js";
import { isAborted } from "./abortedResult.js";
import {
  dropNullDefaultedArgs,
  failureTier,
  invokeOnFreshThreadStore,
  invokeOnThread,
  MAX_TOOL_FAILURES,
  MAX_TOOL_REJECTIONS,
  rejectionReply,
  removedByRejections,
  runAsToolInvocation,
  stringifyToolResult,
  TIER_SUFFIX,
  unwrapToolResultForLlm,
  callFromOutside,
  spillSettings,
  toolResultCapper,
} from "./toolInvocation.js";
import { MessageThread, type MessageThreadJSON } from "./state/messageThread.js";
import { EMPTY_TURN_MARKS, StateStack, claimFrameForScope } from "./state/stateStack.js";
import { GraphState } from "./types.js";
import { extractStructuredResponse } from "./utils.js";
import { _runPrompt, ctxLogger, type Tool } from "./promptRequest.js";
export type { RunPromptResult, Tool } from "./promptRequest.js";

/** Flatten a prompt (a string, or an array of text/attachment parts) to plain
 *  text for consumers that require a string — e.g. memory recall and log
 *  previews. Attachments are dropped. Statelog does NOT use this: it keeps the
 *  structured prompt, redacted (see `redactMessagesForLog`). */
export function promptText(p: string | UserContentInput): string {
  if (typeof p === "string") return p;
  return p
    .map((x) => (typeof x === "string" ? x : x.type === "text" ? x.text : null))
    .filter((s): s is string => s !== null)
    .join(" ");
}

/** Test-only surface for the pure tool-result-cap helpers. Not part of
 *  the supported runtime API. */
/** For prompt.test.ts. */
export const _internal = {
  armCallTimeout,
  runWithRetry,
  dropNullDefaultedArgs,
};

type RunPromptArgs = {
  prompt: string | UserContentInput;
  messages: MessageThread;
  responseFormat?: any;
  /** Provider-shaped config (model/temperature/...). Retry fields may also
   *  appear here when the Agency-source `llm()` codegen passes through a
   *  user-written options object verbatim; they are extracted below and
   *  stripped before the config is forwarded to the LLM client. Direct TS
   *  callers (e.g. `agency.llm`) should use the dedicated `retryConfig`
   *  parameter instead. */
  clientConfig: CallConfig & RetryConfig & { tools?: any[] };
  /** Per-call resilience policy. Takes precedence over any retry fields
   *  piggybacked on `clientConfig`. */
  retryConfig?: RetryConfig;
  maxToolCallRounds?: number;
  removedTools?: string[];
  /** The CALLING function's locals object, threaded in by the `llm()` codegen
   *  as `destructiveSink: __activation` (the function's own `__self`, under
   *  the name a block argument does not shadow). The codegen passes the whole
   *  object, but
   *  runPrompt only ever writes ONE key on it, `__destructiveRan`, so the type
   *  narrows to exactly that field. When a tool does destructive work,
   *  decision 8 sets `destructiveSink.__destructiveRan = true`, and the
   *  caller's exit stamp reads it back. Passed by reference — the same
   *  by-reference trick `removedTools` uses. Absent for direct TS callers
   *  (e.g. `agency.llm`), so the mark is a no-op there. */
  destructiveSink?: { __destructiveRan?: boolean };
  /** Zod schema for the saveDraft tool's `value` param, threaded by the
   *  llm() codegen from the enclosing def's declared return type.
   *  Consulted only when the tools array contains the stdlib saveDraft
   *  (see intrinsicTools.ts). */
  draftSchema?: unknown;
  checkpointInfo?: SourceLocationOpts;
};

export async function runPrompt(run: Run, args: RunPromptArgs): Promise<any> {
  const { prompt } = args;

  // bail early on empty strings
  // they cause local models to spiral
  if (
    prompt === undefined ||
    prompt === null ||
    (typeof prompt === "string" && prompt.trim() === "")
  ) {
    return "";
  }

  if (Array.isArray(prompt) && prompt.length === 0) {
    return "";
  }

  if (
    Array.isArray(prompt) &&
    prompt.length === 1 &&
    typeof prompt[0] === "string" &&
    prompt[0].trim() === ""
  ) {
    return "";
  }

  // The loop is one call deeper than the statement that called `llm()`,
  // and a tool it calls is one deeper again. The debugger's stepping
  // reads this depth: `next` at the statement runs the whole call, `next`
  // at one of the loop's own stops runs over a tool's body to the loop's
  // next stop, and `step out` from inside a tool lands on that stop.
  return withCallDepth(run, "llm", (loopRun) => runToolLoop(loopRun, args));
}

// eslint-disable-next-line max-lines-per-function -- core prompt execution loop; refactor tracked separately
async function runToolLoop(run: Run, args: RunPromptArgs): Promise<any> {
  const { prompt, responseFormat, maxToolCallRounds = 10, checkpointInfo } = args;

  // A model call needs the `llm` capability, and calls no host function
  // that would check it, so it is checked here. A host built without it
  // refuses before anything is sent or recorded.
  requireCapabilities(run.ctx.host, ["llm"], "llm");

  // `run` is the run the `llm()` call site runs under. Everything in this
  // function outside a tool-call branch runs under it. Each tool call gets
  // its own branch run from `pr.parallel`.
  const ctx = run.ctx as RuntimeContext<GraphState>;

  // Push a frame onto the state stack — runPrompt participates like any other
  // function. `setupFunction` also checks that `run` is the current run.
  const { stateStack, stack } = setupFunction(run);
  // Hand-written claim (generated code claims in its preambles; runPrompt
  // is TypeScript). runPrompt's frame was the victim in the motivating
  // desync: a replayed helper stole it and runPrompt restarted blank.
  claimFrameForScope(stack, "runPrompt", "", run.log);
  const self = stack.locals;
  const finalReplyFrame = self as FinalReplyFrame;

  // Frame-backed locals (survive checkpoint/restore)
  initLoopFrame(self, args);

  const removedTools: string[] = self.removedTools;
  const toolErrorCounts: Record<string, number> = self.toolErrorCounts;
  // Rebuilt on every entry: a checkpoint taken before these slots existed
  // restores without them, and a restore revives plain-prototype objects.
  // Null-prototype because tool names are author-chosen and may collide
  // with Object.prototype keys (a def named `constructor`).
  self.rejectedCalls ??= [];
  self.rejectionCounts = Object.assign(Object.create(null), self.rejectionCounts);
  /** repeatKeys of calls rejected in THIS llm() call. An identical retry
   *  is refused before it can re-raise the interrupt. */
  const rejectedCalls: string[] = self.rejectedCalls;
  /** Consecutive rejections per tool (reset by an approved call). At
   *  `maxToolRejections` (default MAX_TOOL_REJECTIONS) the tool joins
   *  removedTools. */
  const rejectionCounts: Record<string, number> = self.rejectionCounts;
  const repeatStreak: RepeatStreak = self.repeatStreak;
  const intrinsicRepeatStreak: RepeatStreak = self.intrinsicRepeatStreak;
  // The calling function's locals, for decision 8. Read from `args` (not the
  // frame) because it belongs to the CALLER, not to runPrompt's own frame.
  const destructiveSink: { __destructiveRan?: boolean } | undefined = args.destructiveSink;

  // `tools:` is a list, or a function the loop calls for the list before
  // the first request and after each round. The three values below are
  // the current round's list; `useToolList` is the only place that sets
  // them. See docs/dev/runtime/tool-lists.md.
  const toolsOption: unknown = args.clientConfig?.tools;
  const listFunction = AgencyFunction.isAgencyFunction(toolsOption) ? toolsOption : null;
  const toolArray: unknown[] = listFunction === null ? ((toolsOption as unknown[]) ?? []) : [];
  /** Every function in the list, removed ones included. `handlerFor` looks
   *  a call's function up here. */
  let agencyFunctions: AgencyFunction[] = [];
  /** The functions still offered. */
  let toolFunctions: AgencyFunction[] = [];
  /** The definitions sent to the provider. */
  let tools: Tool[] = [];
  // True when the round a request's tool calls would run as is past the
  // cap, which allows rounds 0 to roundLimit - 1; such a request offers no
  // hosted tools (toolsOffered, configOffered). The first request and a
  // validation retry lead to round toolCallRound.
  const atRoundCap = (nextRound: number = self.toolCallRound) => nextRound >= roundLimit;

  // Remove agency-only / runtime-only keys from clientConfig before passing
  // to smoltalk. `tools` is consumed above. `memory` is a runtime directive
  // smoltalk doesn't understand. `retries` / `timeout` / `backoff` are the
  // resilience policy (resolved below); if the codegen forwarded them on
  // `clientConfig` they'd otherwise hit the LLM client as foreign options.
  // `label` is an observability-only debug tag — stripping it here is what
  // keeps it off the provider wire.
  const {
    tools: _extractedTools,
    memory: memoryOption,
    maxToolResultChars: callMaxToolResultChars,
    spillToolResultsOver: callSpillOver,
    maxRepeatedToolCalls: ccMaxRepeatedToolCalls,
    maxToolRejections: ccMaxToolRejections,
    retryRejectedCalls: ccRetryRejectedCalls,
    maxToolCallRounds: ccMaxToolCallRounds,
    warnAtRoundsLeft: ccWarnAtRoundsLeft,
    retries: ccRetries,
    timeout: ccTimeout,
    backoff: ccBackoff,
    validationRetries: ccValidationRetries,
    label: ccLabel,
    messages: seedMessages,
    ...restClientConfig
  } = (args.clientConfig || {}) as Partial<smoltalk.SmolConfig> &
    RetryConfig & {
      tools?: any[];
      messages?: smoltalk.MessageJSON[];
      memory?: boolean | { model?: string };
      replyLimits?: ReplyLimits;
      maxToolResultChars?: number;
      spillToolResultsOver?: number;
      maxRepeatedToolCalls?: number;
      maxToolRejections?: number;
      retryRejectedCalls?: boolean;
      maxToolCallRounds?: number;
      warnAtRoundsLeft?: WarnAtRoundsLeft;
      label?: string;
    };

  /** This llm() call's debug label, or null when unlabeled. Stamps the
   *  call's promptStart event and the messages it appends. */
  const callLabel: string | null = ccLabel || null;

  // Resolve the resilience policy. Precedence:
  //   1. `args.retryConfig` (preferred — what `agency.llm` passes directly)
  //   2. retry fields piggybacked on `args.clientConfig` (the codegen path —
  //      the Agency `llm()` compiler forwards the user options object
  //      verbatim as `clientConfig`, which may include retry/timeout/backoff)
  //   3. branch defaults (`stack.other.llmDefaults`, set by `setLlmOptions`)
  //   4. built-in defaults
  // Known limitation: when a direct TS caller passes `args.retryConfig`,
  // only the fields that caller sets apply (same as retries/timeout/backoff
  // have always behaved on that path).
  const perCallRetry: RetryConfig = args.retryConfig ?? {
    retries: ccRetries,
    timeout: ccTimeout,
    backoff: ccBackoff,
    validationRetries: ccValidationRetries,
  };
  const branchRetryDefaults = (stateStack?.other?.llmDefaults as RetryConfig | undefined) ?? {};
  const retryPolicy = resolveRetryPolicy(perCallRetry, branchRetryDefaults);

  // Run-wide LLM defaults set at runtime via `std::llm`
  // (setLlmOptions/setModel) live on the ACTIVE branch stack's
  // `other.llmDefaults` (branch-scoped, serialized; seeded from the
  // parent at fork time). Layer them BETWEEN the baked
  // `smoltalkDefaults` and the per-call options, so precedence is
  // baked agency.json < stack defaults < per-call `llm({...})`.
  const stackDefaults: Partial<LlmDefaults> = stateStack?.other?.llmDefaults ?? {};
  const {
    maxToolResultChars: stackMaxToolResultChars,
    maxToolCallRounds: stackMaxToolCallRounds,
    maxRepeatedToolCalls: stackMaxRepeatedToolCalls,
    maxToolRejections: stackMaxToolRejections,
    retryRejectedCalls: stackRetryRejectedCalls,
    warnAtRoundsLeft: stackWarnAtRoundsLeft,
    ...stackSmolDefaults
  } = stackDefaults;
  const maxRepeatedToolCalls =
    ccMaxRepeatedToolCalls ?? stackMaxRepeatedToolCalls ?? DEFAULT_MAX_REPEATED_TOOL_CALLS;
  // Kept out of stackSmolDefaults too: not a smoltalk field.
  const maxToolRejections = ccMaxToolRejections ?? stackMaxToolRejections ?? MAX_TOOL_REJECTIONS;
  const retryRejectedCalls = ccRetryRejectedCalls ?? stackRetryRejectedCalls ?? false;
  // maxToolCallRounds is kept out of stackSmolDefaults above: not a
  // smoltalk field. See roundCap for how the three sources combine.
  const roundLimit = roundCap(ccMaxToolCallRounds, stackMaxToolCallRounds, maxToolCallRounds);
  // Kept out of stackSmolDefaults for the same reason. Field by field,
  // like the reply limits.
  const roundWarning = roundWarningSettings(ccWarnAtRoundsLeft, stackWarnAtRoundsLeft);
  // A local model gets the choices a hosted provider makes on its own
  // (the temperature, and how the thinking option reaches the server).
  // The reply limits combine field by field across the branch default and
  // the call, where every other option is replaced whole.
  const replyLimits = mergeFields(stackSmolDefaults.replyLimits, restClientConfig.replyLimits);
  const merged = ctx.getSmoltalkConfig(stackSmolDefaults, {
    ...restClientConfig,
    ...(replyLimits === undefined ? {} : { replyLimits }),
  });
  // The host's API keys go under everything else, so a key from agency.json
  // or the call wins. See `withHostKeys`.
  const hosted = withLocalDefaults(merged, ctx.getSmoltalkConfig().model);
  const clientConfig = withHostKeys(ctx.host.settings, hosted);

  const toolResultCap = resultCap(callMaxToolResultChars, stackMaxToolResultChars, ctx);
  // Throws before the first request, so nothing reaches smoltalk.
  const spill = spillSettings(run, callSpillOver, stackDefaults);
  const capForLlm = toolResultCapper(toolResultCap, spill);

  // Restore or initialize messages.
  //
  // On resume we need `messages` to stay aliased to `args.messages` (the
  // caller's shared thread). Otherwise, mutations during the resumed run
  // (pushing tool responses, the final assistant message) won't propagate
  // back to the caller's thread. Then any subsequent reader — another
  // `llm()` call in a loop, a `thread {}` block, a debug hook — sees a
  // stale snapshot from the original interrupt time, missing everything
  // that was appended after resume.
  //
  // See restoreThreadForResume for how the alias is preserved and when a
  // restore is refused (a snapshot that predates a thread repair).
  //
  // The `messages` option seeds the conversation: its messages are appended
  // to the thread ahead of the prompt. They join the thread rather than
  // replacing it, so a system message pushed earlier is still sent and the
  // seed stays readable after the call.
  let messages: MessageThread;
  if (self.messagesJSON) {
    messages = restoreThreadForResume(self.messagesJSON, args.messages, run.log);
  } else {
    messages = args.messages ?? new MessageThread();
    for (const seeded of MessageThread.fromJSON(seedMessages ?? []).getMessages()) {
      messages.push(seeded);
    }
  }

  // The thread's hidden tools, from the function setHiddenTools gave it.
  // A plain call, on every entry, a resume included; never saved. See
  // readHiddenCatalog for why it is not a step and not a branch.
  // A call with no tools can never use the catalog, so it does not pay for
  // reading it. A function in `tools:` may return tools, so it reads it.
  const offersTools = listFunction !== null || toolArray.length > 0;
  let hiddenCatalog = offersTools
    ? await readHiddenCatalog(run, messages, removedTools, args.draftSchema)
    : NO_CATALOG;

  /** `entries` checked, with no name shared with a different hidden tool. */
  const checkedList = (entries: unknown[]): CheckedToolList => {
    const checked = checkToolList(entries, removedTools, args.draftSchema);
    assertNoHiddenNameClash(checked.offered, hiddenCatalog.offered);
    return checked;
  };
  /** Make `entries` the list the loop offers and dispatches from. */
  const useToolList = (entries: unknown[]): void => {
    const checked = checkedList(entries);
    agencyFunctions = checked.all;
    toolFunctions = checked.offered;
    tools = checked.definitions;
    warnOnOversizedToolSchemas(ctx, run.log, tools);
  };
  /** The list the current round's request was sent with. For the function
   *  form it is saved on the frame, so a resume reads the same list. */
  const currentToolList = (): unknown[] =>
    listFunction === null ? toolArray : (self.toolList ?? []);
  useToolList(currentToolList());

  /** The ONE way this function snapshots the thread for checkpoint/resume.
   *
   *  Every bailout path — the PromptRunner callback, the tool loop, the
   *  reply-attachment injection, the validation retries — stores what this
   *  returns into `self.messagesJSON`, so the shape decision is made once
   *  rather than at each site.
   *
   *  That shape is the FULL `MessageThreadJSON`, not just `.messages`: a
   *  bare array revives through `fromJSON`'s legacy branch, which has no
   *  labels to read, so snapshotting only the messages loses every debug
   *  label across interrupt/resume. Older checkpoints still hold a bare
   *  array and keep reviving through that legacy branch, so this stays
   *  back-compatible.
   *
   *  Reads the `messages` binding at call time, so reassignments below
   *  (e.g. `messages = result.messages`) are observed. */
  const snapshotThread = (): MessageThreadJSON => messages.toJSON();

  // Resumable-step + checkpoint-on-interrupt helper. See
  // docs/superpowers/plans/2026-05-22-prompt-runner.md.
  const pr = new PromptRunner({
    self,
    ctx,
    run,
    log: run.log,
    stateStack,
    checkpointInfo,
    snapshotMessages: snapshotThread,
  });

  // Any checkpoint built while this call runs, from any stack, carries
  // the thread as it is at that moment. The debugger's rolling checkpoint
  // inside a tool is one: without this, a sibling tool that had already
  // finished would be marked done in the checkpoint but its reply missing
  // from the thread, and a rewind would send the model a call with no
  // reply. Registered for the life of the call; the `finally` below
  // removes it.
  const refreshMessages = () => {
    self.messagesJSON = snapshotThread();
  };
  ctx.beforeCheckpoint.push(refreshMessages);

  // One llmCall span covers the WHOLE `llm()` call — every tool-loop
  // round plus the tool executions they trigger. So all rounds'
  // promptCompletion events and all toolExecution spans nest under a
  // single llmCall span, matching the
  // agentRun > nodeExecution > llmCall > toolExecution hierarchy and
  // the "one llmCall span == one llm() call" model the viewer renders.
  // Opened once below (outside `pr.step` so resume re-opens it on
  // re-entry) and closed once in `finally`.

  // Tool calls: on resume, restore from frame; otherwise start at [] and
  // let the initialLlmCall step populate it.
  let toolCalls: smoltalk.ToolCallJSON[] = self.pendingToolCalls ?? [];

  let lastUsageKind: ProviderUsageKind | undefined;

  let shouldRelease = true;
  // Open the single llmCall span before the round-trip loop. Done here
  // (not inside the idempotent `initialLlmCall` step) so a resumed run,
  // which skips completed steps, still opens the span the tool loop
  // expects to be active. The id lives in this frame's locals, so a
  // resume reopens the same span and its events join the paused run's;
  // the frame pop on completion or throw is what forgets it.
  const llmSpanId = run.log.reopenSpan("llmCall", self, "llmCall");
  // Guard-trip gate: settle every pending cost trip in an idempotent
  // step of its own, before/after the request steps. The gate loops
  // until the stack is clear (approving an inner guard can leave an
  // outer one over ITS limit, and each budget is owed its own
  // question); an unanswered trip returns Interrupt[] and
  // PromptRunner.step's machinery (message snapshot, checkpoint,
  // PromptBailout) surfaces it. Living OUTSIDE the llm-call steps is
  // what makes resume sound: the gate body is idempotent (re-detect,
  // apply the recorded answer), while the llm-call bodies are not
  // (they push messages). See lib/runtime/guardTripInterrupt.ts.
  const guardGate = () => raiseGuardTripsUntilClear(run, stateStack);

  // Message delivery at turn boundaries (attachments, guard feedback,
  // queueMessage entries, the round warning) lives in turnBoundary.ts.
  // Built fresh at each boundary call: `messages` is reassigned every
  // round, so a captured reference would go stale after round 1. Only a
  // round boundary passes its round, which is where a warning can be due.
  const boundaryCtx = (round: number | null = null): BoundaryContext => ({
    step: (key, body) => pr.step(key, body),
    guardGate,
    messages,
    runnerState: self.runnerState,
    stateStack,
    roundWarning:
      round === null
        ? null
        : { settings: roundWarning, limit: roundLimit, round, callKey: self.llmCallKey },
    snapshot: (thread) => {
      self.messagesJSON = thread.toJSON();
    },
  });

  // A REQUEST step wrapped in the time-trip retry loop (resumable-guards
  // PR 3). When the timer kills the in-flight request, _runPrompt's
  // cancellation classifier throws GuardTripRetry; the loop raises the
  // trip at a gate step (idempotent — approve applies in-process or
  // across a checkpoint) and re-issues the request from the current
  // thread state. The pre-body PROBE is what makes resume sound: a
  // restored over-budget guard is detected and its recorded answer
  // applied BEFORE the request body re-runs, so the replay never
  // re-issues into the throwing pre-call backstop. Request bodies must
  // be re-issue-safe: no un-compensated thread pushes (the prompt push
  // lives in its own step; injected recall facts are removed in a
  // finally).
  const requestStepWithTripRetry = async (
    which: WhichLlmCall,
    body: () => Promise<void>,
  ): Promise<void> => {
    const key = llmCallKey(which);
    let gateAttempt = 0;
    while (true) {
      if (stateStack.firstRaisableTrip() !== null) {
        // An approve at THIS gate may have queued feedback; it belongs
        // in the re-issued request, so drain before the body re-runs.
        // Retries are the SAME turn re-sent, so this is deliberately
        // NOT a queuedMessages delivery point.
        await runGateAndFeedback(
          `${key}.retryGate.${gateAttempt}`,
          `${key}.retryFeedback.${gateAttempt}`,
          boundaryCtx(),
        );
        gateAttempt += 1;
        continue; // re-probe: each budget is owed its own question
      }
      try {
        await pr.llmCall(which, body);
        return;
      } catch (e) {
        if (!(e instanceof GuardTripRetry)) throw e;
        // Loop: the probe above raises it at the next gate step.
      }
    }
  };
  /** Send the thread to the model and keep what it returned. `definitions`
   *  is the list the request offers: the current round's, unless the
   *  request after a round sends the next round's. */
  const sendRequest = async (atCap: boolean, definitions: Tool[] = tools): Promise<void> => {
    const offered = toolsOffered(definitions, atCap);
    // Switch on the offered catalog tools, and leave out of the request a
    // catalog tool that is on and not offered. See hiddenTools.ts.
    const offeredNames = offered.map((tool) => tool.name);
    const catalogNames = hiddenCatalog.definitions.map((tool) => tool.name);
    if (syncShownTools(messages, offeredNames, catalogNames)) {
      self.messagesJSON = snapshotThread();
    }
    const result = await _runPrompt({
      run,
      messages,
      tools: offered,
      hiddenTools: declaredHiddenTools(messages, offeredNames, hiddenCatalog.definitions),
      prompt,
      responseFormat,
      clientConfig: configOffered(clientConfig, atCap),
      stateStack,
      retryPolicy,
      callLabel,
    });
    messages = result.messages;
    toolCalls = result.toolCalls;
    self.lastStopReason = result.stopReason ?? null;
    self.lastRequestOfferedTools = offered.length > 0;
    lastUsageKind = result.usageKind;
  };

  /** Call the list function on the branch `key` and hand its list to
   *  `save`. It is called the way the tool batch is called, with no step
   *  around it: a step whose body returns interrupts makes a checkpoint of
   *  its own, beside the one `runBatch` makes for the same pause. A saved
   *  list, or a saved failure, is what says the call finished. Returns
   *  `stop` with what runToolLoop returns when the call paused or failed. */
  const fetchToolList = async (
    fn: AgencyFunction,
    key: string,
    save: (list: unknown[]) => void,
  ): Promise<{ stop: false } | { stop: true; value: unknown }> => {
    if (self.runnerState.toolListFailure === undefined) {
      const outcome = await callOnBranch({ runner: pr, run, stack, key, fn });
      if (outcome.kind === "interrupts") {
        shouldRelease = false;
        return { stop: true, value: outcome.interrupts };
      }
      if (!isFailure(outcome.value)) {
        if (!Array.isArray(outcome.value)) {
          throw new TypeError(
            `The tools function ${fn.name} returned ${typeof outcome.value}, not a list of tools.`,
          );
        }
        checkedList(outcome.value);
        save(outcome.value);
        return { stop: false };
      }
      self.runnerState.toolListFailure = outcome.value;
    }
    // The last request's charge may have crossed a limit, and this call
    // has no next round to raise it at.
    await pr.step("guardGate.final", guardGate);
    return { stop: true, value: self.runnerState.toolListFailure };
  };

  /** The key of the messages that expire when this request returns. */
  const requestExpiryKey = (which: WhichLlmCall): string =>
    `${self.llmCallKey}:${llmCallKey(which)}`;

  /** Re-send the current request: edit the thread once, run the guard gate,
   *  then send the request and advance its counter, each as a durable step.
   *  `pushForRequest` adds messages that last for exactly this request. It
   *  runs inside the request body, so a guard trip that sends the body again
   *  pushes them again, and the `finally` removes them after every attempt. */
  const resendRequest = async (
    which: { validationRetry: number } | { cutOffRetry: number },
    editThread: () => Promise<void>,
    advanceCounter: () => void,
    pushForRequest?: () => Promise<void>,
  ): Promise<void> => {
    const prefix =
      "validationRetry" in which
        ? `validation.${which.validationRetry}`
        : `cutOff.${which.cutOffRetry}`;
    await pr.step(`${prefix}.feedback`, async () => {
      await editThread();
      self.messagesJSON = snapshotThread();
    });
    // A re-sent request is the same turn: gate and feedback only,
    // deliberately NOT a queuedMessages delivery point.
    await runGateAndFeedback(`${prefix}.guardGate`, `${prefix}.guardFeedback`, boundaryCtx());
    const expiryKey = requestExpiryKey(which);
    await requestStepWithTripRetry(which, async () => {
      try {
        await pushForRequest?.();
        await sendRequest(atRoundCap());
      } finally {
        messages.expire("request", expiryKey);
      }
      // Advance ONLY here, like nextLlmCall advances toolCallRound: a
      // bailout before this step completes leaves the counter unchanged,
      // so resume re-enters the SAME attempt with the same step keys.
      advanceCounter();
      self.messagesJSON = snapshotThread();
      self.pendingToolCalls = toolCalls.length > 0 ? toolCalls : null;
    });
  };
  /** Recall memory facts for the prompt and push them to expire with the
   *  request that `expiryKey` names. Only the first request of a call gets
   *  them, and a cut-off retry that replaces the first request. */
  const pushRecalledFacts = async (expiryKey: string): Promise<void> => {
    const recallManager = ctx.getActiveMemoryManager(run.stack);
    if (!memoryOption || !recallManager) {
      return;
    }
    try {
      const facts = await recallManager.recallForInjection(run, promptText(prompt));
      if (facts) {
        messages.push(smoltalk.systemMessage(`Relevant context from memory:\n${facts}`), null, {
          at: "request",
          key: expiryKey,
        });
      }
    } catch (err) {
      // Guard trips are signals, not best-effort failures — let
      // them bubble to the surrounding `withCostGuard` scope.
      if (isGuardExceededError(err)) throw err;
      ctxLogger(ctx).warn(`[memory] recall injection failed: ${(err as Error).message}`);
    }
  };

  /** Remove the reply that cannot be the answer (cut off empty, or with
   *  its tool call lost) and send the request again, with a note that
   *  lasts for that one request. */
  const retryFinalReply = async (reason: FinalReplyRetryReason): Promise<void> => {
    const attempt: number = self.cutOffPending ?? self.cutOffAttempt;
    const which = { cutOffRetry: attempt };
    const expiryKey = requestExpiryKey(which);
    // No tool round has run, so this retry replaces the first request.
    const replacesFirstRequest = self.toolCallRound === 0;
    await resendRequest(
      which,
      () =>
        removeRetriedReply(run, {
          thread: messages,
          frame: finalReplyFrame,
          attempt,
          reason,
          target: callTarget(clientConfig),
        }),
      () => advanceRetryAttempt(finalReplyFrame, attempt),
      async () => {
        if (replacesFirstRequest) {
          await pushRecalledFacts(expiryKey);
        }
        pushRetryNote(messages, expiryKey, reason);
      },
    );
  };

  try {
    // The call-entry boundary: queueMessage entries queued before this
    // llm() call, then the gate, then feedback queued by the gate or by
    // an earlier step-boundary approve anywhere on this branch. All land
    // ahead of the new prompt: they review PAST work.
    await runInitialBoundary(boundaryCtx());
    // The prompt push is its OWN idempotent step so the request step
    // below is re-issue-safe: an in-process trip retry (or a resumed
    // replay) re-runs the request body without duplicating the user
    // message.
    // A catalog the model cannot use costs a cache miss with no other
    // sign, so say so once per llm() call.
    await pr.step("hiddenTools.unused", async () => {
      if (hiddenCatalog.definitions.length > 0 && !smoltalk.supportsHiddenTools(clientConfig)) {
        void run.log.warn({
          warnType: "hiddenToolsUnused",
          message: `This thread declares hidden tools, but ${JSON.stringify(clientConfig.model)} cannot use them. The tools are sent as ordinary tools, so changing them misses the prompt cache.`,
        });
      }
    });
    await pr.step("pushPrompt", async () => {
      // Messages Agency code pushed to expire with "the next llm() call"
      // belong to this one. Inside the step, so a resume does not claim
      // again.
      messages.claimUnkeyed("llmCall", self.llmCallKey);
      messages.push(smoltalk.userMessage(prompt), callLabel);
      self.messagesJSON = snapshotThread();
    });
    // The function form's first list. Once saved, a resume reads it from
    // the frame and does not call the function again.
    if (listFunction !== null && self.toolList === null) {
      const fetched = await fetchToolList(listFunction, "toolList.initial", (list) => {
        self.toolList = list;
        self.toolNames = checkedList(list).all.map((fn) => fn.name);
      });
      if (fetched.stop) {
        return fetched.value;
      }
      useToolList(currentToolList());
    }
    // The initial request is a step so it is idempotent on resume
    // (re-entries after a later tool-batch bailout skip it).
    await requestStepWithTripRetry({ first: true }, async () => {
      // The recalled facts expire with this one request.
      const factsKey = requestExpiryKey({ first: true });
      await pushRecalledFacts(factsKey);
      // The llmCall span is already open (before the loop). On error,
      // the outer `finally` closes it. The injected-facts removal is a
      // finally so a GuardTripRetry unwind cannot leave the recall
      // message in the thread and duplicate it on re-issue.
      try {
        await sendRequest(atRoundCap());
      } finally {
        messages.expire("request", factsKey);
      }
      self.messagesJSON = snapshotThread();
      self.pendingToolCalls = toolCalls.length > 0 ? toolCalls : null;
    });

    // Inner helper for the per-branch tool invocation. Extracted from
    // the pr.parallel branchFn so that arrow stays within the
    // max-lines-per-function lint budget. Closes over `ctx`, `messages`,
    // `stack`, `removedTools`, and `toolErrorCounts` — all of which it
    // mutates in place. Returns the outcome so the caller can update its
    // own `toolResult` / `invokeOutcome` locals (which are then read by
    // the surrounding tool-call branch code).
    // One invoked call, as the outcome recorders below see it: what the
    // dispatch resolved plus the tool's result and drained marks.
    type InvokedCall = {
      handler: AgencyFunction;
      toolCall: smoltalk.ToolCallJSON;
      namedArgs: Record<string, unknown>;
      /** The logger of the tool call's branch. */
      log: Run["log"];
      callKey: string;
      branchKey: string;
      marks: TurnMarks;
      toolResult: any;
    };

    // A rejection — a handler, policy, or user said no — arrives either
    // as a Failure the interrupt codegen marked `rejected` (compiled
    // Agency tools) or as a raw InterruptResponse returned by a TS tool
    // (agency.interrupt). It is not a tool error: no toolErrorCounts
    // increment, no toolError statelog event (the handler chain already
    // emitted interruptResolved).
    const recordRejection = (
      call: InvokedCall,
      reason: string,
    ): { toolResult: any; invokeOutcome: "rejected" } => {
      const { handler, toolCall, namedArgs, log, callKey, branchKey, marks, toolResult } = call;
      const capped = String(capForLlm(reason, handler, namedArgs));
      // With `retryRejectedCalls` on the call is not remembered, so an
      // identical retry reaches the tool and its interrupt again.
      if (!retryRejectedCalls && !rejectedCalls.includes(callKey)) {
        rejectedCalls.push(callKey);
      }
      rejectionCounts[handler.name] = (rejectionCounts[handler.name] || 0) + 1;
      const removed = removedByRejections(rejectionCounts[handler.name], maxToolRejections);
      if (removed) {
        removedTools.push(handler.name);
      }
      pushToolReply({
        content: rejectionReply(capped, { removed, mayRetry: retryRejectedCalls }),
        toolCall,
        handler,
        log,
        marks,
        rejected: true,
      });
      stack.setResultOnBranch(branchKey, toolResult);
      return { toolResult, invokeOutcome: "rejected" };
    };

    // A failure: count it, log it, answer the model by tier, and remove the
    // tool when the tier or the count says so.
    const recordFailure = (
      call: InvokedCall,
      failed: { error: string; neverStarted?: boolean; destructiveRan?: boolean },
    ): { toolResult: any; invokeOutcome: "failed" } => {
      const { handler, toolCall, namedArgs, log, branchKey, marks, toolResult } = call;
      const errorMessage = failed.error;
      // Cap only what the LLM sees; statelog keeps the full message.
      const cappedError = String(capForLlm(errorMessage, handler, namedArgs));
      toolErrorCounts[handler.name] = (toolErrorCounts[handler.name] || 0) + 1;
      log.error({
        errorType: "toolError",
        message: errorMessage,
        functionName: handler.name,
        neverStarted: !!failed.neverStarted,
        destructiveRan: !!failed.destructiveRan,
      });
      const tier = failureTier(failed, handler.markers);
      const pushMessage = (suffix: string) => {
        pushToolReply({
          content: `Error: ${cappedError}. ${suffix}`,
          toolCall,
          handler,
          log,
          marks,
          stoppedReason: cappedError,
        });
      };
      if (tier === "destructive") {
        pushMessage(TIER_SUFFIX.destructive);
        removedTools.push(handler.name);
      } else if (toolErrorCounts[handler.name] >= MAX_TOOL_FAILURES) {
        pushMessage("This tool has failed too many times and can no longer be called.");
        removedTools.push(handler.name);
      } else {
        pushMessage(TIER_SUFFIX[tier]);
      }
      stack.setResultOnBranch(branchKey, toolResult);
      return { toolResult, invokeOutcome: "failed" };
    };

    const runInvokeStep = async (args: {
      /** The run of the tool call's branch. */
      run: Run;
      handler: AgencyFunction;
      toolCall: smoltalk.ToolCallJSON;
      namedArgs: Record<string, any>;
      /** repeatKey of this call, computed BEFORE invocation: the tool may
       *  mutate nested argument objects (namedArgs is a shallow copy), and
       *  a key digested after the fact would not match the model's retry
       *  of the same call. */
      callKey: string;
      branchKey: string;
      branchStack: StateStack;
      round: number;
      /** The call's position among the round's dispatched calls. */
      invocationIndex: number;
    }): Promise<{
      toolResult: any;
      invokeOutcome: "success" | "failed" | "rejected" | "interrupted" | "crashed";
      interrupts?: any[];
    }> => {
      const { handler, toolCall, namedArgs, callKey, branchKey, branchStack, round } = args;
      let toolResult: any;
      ctx.enterToolCall();
      try {
        // Which function the model called, the conversation the result goes
        // to, and the names offered and hidden, for the fetch cache,
        // `offeredToolNames`, and `hiddenToolNames`. The body runs on a
        // thread store of its own and cannot see them, so the loop records
        // them on the stack the body reads as `run.toolInvocationStack`.
        recordToolCall(branchStack, {
          conversation: args.run.threads.lineageOf(messages),
          tool: handler,
          offered: tools.map((tool) => tool.name),
          hidden: hiddenCatalog.definitions.map((tool) => tool.name),
        });
        const invokeAsTool = (threadRun: Run) =>
          runAsToolInvocation(threadRun, branchStack, (toolRun) =>
            handler.invoke(toolRun, callFromOutside(namedArgs)),
          );
        // A handoff continues this prompt's conversation: the body's llm()
        // calls append to `messages`, the thread that carries the marker.
        // That is usually the active thread, but an async prompt runs on a
        // subthread, so bind the body to `messages` rather than to whatever
        // is active.
        // Every other tool gets a fresh store.
        const continuesCallerThread = !!handler.markers?.handoff;
        if (continuesCallerThread) {
          toolResult = await invokeOnThread(
            args.run,
            messages,
            handoffScopeKey(messages, handler.name, toolCall.id),
            invokeAsTool,
          );
        } else {
          toolResult = await invokeOnFreshThreadStore(args.run, invokeAsTool);
        }
      } catch (error: unknown) {
        // A cancellation (user pressed Esc, race-loser, timeout) is not a
        // tool crash. Let it propagate so the turn unwinds cleanly —
        // logging it as an error and feeding a bogus failure message back
        // to the model (as the crash path below does) would both spam
        // "Tool call X crashed" for every tool on the stack and corrupt
        // the thread. Mirrors the function/node catch re-throws. A
        // cancelled handoff never reaches finishHandoff, so its body's
        // system messages are removed here.
        if (isAbortError(error)) {
          if (handler.markers?.handoff) {
            stripHandoffSystemMessages(
              messages,
              handoffScopeKey(messages, handler.name, toolCall.id),
            );
          }
          stack.deleteBranch(branchKey);
          throw error;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        // Keep the crash visible in the terminal, then convert to a failure
        // and fall through to the unified failure branch below. The tool
        // STAYS callable (the old remove-on-crash policy is abolished): a
        // pre-execution tag (argument binding failed → body never ran) maps
        // to the neverStarted tier; any other crash is neutral.
        console.error(`Tool call "${handler.name}" crashed: ${errorMessage}`);
        const preExecution = !!(error as { preExecution?: boolean })?.preExecution;
        toolResult = runtimeFailure(errorMessage, { neverStarted: preExecution });
      } finally {
        ctx.exitToolCall();
      }

      // endTurn() and handBack() marks: drained here, once, and handed to
      // every outcome path as data, so no path can skip the drain. A result
      // that carries interrupts keeps its marks on the (serialized) stack
      // for the invoke step's re-run on resume.
      const marks: TurnMarks = hasInterrupts(toolResult)
        ? EMPTY_TURN_MARKS
        : branchStack.drainTurnMarks();

      // Decision 8: destructive work performed via a tool inside an llm()
      // call must propagate to the CALLING function's activation, so a later
      // failure THERE reports destructiveRan.
      //
      // Mirror the codegen assignment-flip EXACTLY (`isFailure(r) ?
      // r.destructiveRan : true` for a destructive callee): a FAILURE carries
      // precisely whether destructive work ran, so trust that bit rather than
      // the marker. A destructive tool that failed pre-execution
      // (neverStarted) or cleanly refused (returned a failure before its
      // effectful work) has destructiveRan === false and must NOT poison the
      // caller — otherwise a later failure in an enclosing agent-as-tool would
      // wrongly report destructiveRan. A SUCCESS of a destructive-marked tool
      // is taken to have done its work (successes carry no destructiveRan bit).
      const toolDidDestructiveWork = isFailure(toolResult)
        ? toolResult.destructiveRan
        : !!handler.markers?.destructive;
      if (toolDidDestructiveWork && destructiveSink) {
        // Mark the CALLER's activation (threaded in as `destructiveSink`), NOT
        // `stack` — `stack` is runPrompt's own frame from setupFunction(),
        // which is thrown away when runPrompt returns, so the caller would
        // never see it. The caller's exit stamp reads
        // `destructiveSink.__destructiveRan`, the slot markDestructiveWork
        // writes. Sticky: only ever set to true, so repeated llm() calls in
        // one function accumulate correctly.
        markDestructiveWork({ locals: destructiveSink });
      }

      // Only a CLEAN rejection takes the rejection path. One stamped
      // destructiveRan means the tool entered a destructive region before
      // its gate — partial work may exist — so it falls through to the
      // failure tiers, where the destructive tier removes the tool
      // immediately. (Stdlib tools gate BEFORE their destructive regions,
      // so their rejections are always clean.)
      const call: InvokedCall = {
        handler,
        toolCall,
        namedArgs,
        log: args.run.log,
        callKey,
        branchKey,
        marks,
        toolResult,
      };
      if (isFailure(toolResult) && toolResult.rejected && !toolResult.destructiveRan) {
        return recordRejection(call, toolResult.error);
      }

      if (isFailure(toolResult)) {
        return recordFailure(call, toolResult);
      }

      if (isRejected(toolResult)) {
        // `reject(reason)` takes a string, so the reason goes straight to the
        // model. Only a reasonless rejection gets the generic message.
        return recordRejection(
          call,
          toolResult.value == null ? "Tool call rejected by policy" : String(toolResult.value),
        );
      }

      if (hasInterrupts(toolResult)) {
        stack.setInterruptOnBranch(
          branchKey,
          toolResult[0].interruptId,
          toolResult[0].interruptData,
          toolResult[0].checkpoint,
        );
        return {
          toolResult,
          invokeOutcome: "interrupted",
          interrupts: toolResult,
        };
      }

      // Success: cache the result, push tool message (extracted helper
      // keeps this arrow inside the max-lines-per-function budget). The
      // branch cache keeps the FULL value (Agency code may match on a
      // Result); the model-facing message gets the unwrapped success
      // value via unwrapToolResultForLlm inside the push helper.
      // Nullish, NOT ||: legitimate falsy returns (false, 0, "") must
      // reach the model and the branch cache as-is.
      // The answer endTurn() would give is the value BEFORE this placeholder.
      const rawToolResult = toolResult;
      toolResult = toolResult ?? `${handler.name} ran successfully but did not return a value`;
      // An approved call is evidence the tool is not blanket-refused:
      // only CONSECUTIVE rejections remove it. The same goes for failures:
      // a call that worked is evidence the tool is not broken.
      rejectionCounts[handler.name] = 0;
      toolErrorCounts[handler.name] = 0;
      stack.setResultOnBranch(branchKey, toolResult);
      if (isAborted(toolResult) && toolResult.cause.kind === "guardTrip") {
        // An outer guard stopped the tool mid-flight. The aborted value
        // still unwinds this loop; the thread records why the call
        // stopped rather than a success carrying raw JSON. A cancel
        // (Esc, a race loser) keeps its own path.
        const reason = describeAbortCause(toolResult.cause);
        pushToolReply({
          content: `Error: ${reason}.`,
          toolCall,
          handler,
          log: args.run.log,
          marks,
          stoppedReason: reason,
        });
        return { toolResult, invokeOutcome: "failed" };
      }
      pushSuccessToolMessage({
        toolResult,
        rawToolResult,
        toolCall,
        handler,
        namedArgs,
        branchStack,
        log: args.run.log,
        marks,
        round,
        invocationIndex: args.invocationIndex,
      });
      return { toolResult, invokeOutcome: "success" };
    };

    // Push a plain notice ToolMessage for one call — the refusal gates
    // (unhandled, round cap, removed, markup, repeat, prior rejection,
    // too many handoffs) all answer the model this way. A refusal happens
    // before the .handoffDropCall step, so the assistant message is intact
    // and the notice pairs with its tool_use even for a handoff.
    const pushToolMessage = (content: any, toolCall: smoltalk.ToolCallJSON): void => {
      messages.push(
        smoltalk.toolMessage(content, { tool_call_id: toolCall.id, name: toolCall.name }),
      );
    };
    const pushToolNotice = (text: string, toolCall: smoltalk.ToolCallJSON): void => {
      pushToolMessage(text, toolCall);
    };

    // Every endTurn()/handBack() warning goes to the statelog under one
    // type, so a tool that marks the turn and never gets it shows in traces.
    // `log` is the logger of the branch the warning comes from.
    const warnEndTurn = (log: Run["log"], message: string): void =>
      void log.warn({ warnType: "endTurn", message });

    // Answer the model for one invoked call. An ordinary tool gets a
    // tool message paired with its tool_use. A handoff has no tool_use
    // (the .handoffDropCall step removed it), so closeHandoff gives it
    // the user-role hand-back message instead, after the body's system
    // messages are stripped, or defers that message when the handoff
    // asked to end the turn. `content` may be structured; the hand-back
    // needs text. `stoppedReason` is set when the call failed or was
    // aborted, `rejected` when a handler said no; a handoff's message
    // then points at the work already on this thread instead of carrying
    // the error text an ordinary tool gets. Returns the deferred hand-back
    // for the caller to record, or null.
    const pushToolReply = (args: {
      content: any;
      toolCall: smoltalk.ToolCallJSON;
      handler: AgencyFunction;
      log: Run["log"];
      marks: TurnMarks;
      stoppedReason?: string;
      rejected?: boolean;
    }): DeferredHandBack | null => {
      const { content, toolCall, handler, log, marks, stoppedReason, rejected } = args;
      const finished = stoppedReason === undefined && !rejected;
      if (!finished && marks.endTurn) {
        warnEndTurn(log, `${handler.name}: endTurn ignored; the tool did not finish`);
      }
      if (handler.markers?.handoff) {
        return closeHandoff({
          thread: messages,
          scopeKey: handoffScopeKey(messages, handler.name, toolCall.id),
          toolName: handler.name,
          outcome: handoffOutcomeFor(stringifyToolResult(content), stoppedReason, rejected),
          marks,
          warn: (message) => warnEndTurn(log, message),
        });
      }
      pushToolMessage(content, toolCall);
      return null;
    };

    // Push the success ToolMessage for one invocation, with any reply-
    // attachment marker appended. Reply attachments: drain what this
    // invocation queued via attachToReply (branch-local, so parallel
    // tools cannot mix), gate and id it, and append the model-facing
    // marker to THIS tool's result. Called from inside the idempotent
    // invoke b.step, so it fires exactly once per tool call across
    // interrupt/resume. Survivors land in self.runnerState (serialized
    // per-llm()-call) and are injected after the round completes.
    //
    // `clientConfig.model` passes through unmodified — smoltalk's own
    // send-time gate calls modelSupportsInputModality(config.model, ...)
    // with the same value, so this pre-check is bug-for-bug identical
    // with send. Do NOT extract/stringify the model here.
    const pushSuccessToolMessage = (args: {
      toolResult: any;
      /** The value before the "ran successfully" placeholder: what endTurn answers with. */
      rawToolResult: unknown;
      toolCall: smoltalk.ToolCallJSON;
      handler: AgencyFunction;
      namedArgs: Record<string, unknown>;
      branchStack: StateStack;
      log: Run["log"];
      marks: TurnMarks;
      round: number;
      invocationIndex: number;
    }): void => {
      const { toolResult, toolCall, handler, namedArgs, branchStack, log, marks } = args;
      const replyMarker = harvestReplyAttachments({
        queued: branchStack.drainPendingReplyAttachments(),
        runnerState: self.runnerState,
        model: clientConfig.model,
        toolName: handler.name,
      });
      const content = appendReplyMarker(
        capForLlm(unwrapToolResultForLlm(toolResult, handler.name), handler, namedArgs),
        replyMarker,
        stringifyToolResult,
      );
      const deferredHandBack = pushToolReply({ content, toolCall, handler, log, marks });
      recordTurnMark({
        runnerState: self.runnerState,
        round: args.round,
        callIndex: args.invocationIndex,
        toolName: handler.name,
        isHandoff: !!handler.markers?.handoff,
        marks,
        rawToolResult: args.rawToolResult,
        deferredHandBack,
      });
    };

    // Validation-retry outer loop: each iteration drains tool calls, then
    // validates the final assistant message when a responseFormat is set.
    // A "retry" decision pushes the validation error back to the model as
    // a user message, dispatches one more round, and loops. Bounded by
    // retryPolicy.validationRetries via decideValidationRetry.
    while (true) {
      // Handle tool calls
      while (toolCalls.length > 0) {
        if (ctx.isCancelled(stateStack)) throw new AgencyCancelledError();
        // Capture round BEFORE incrementing so pr.step keys are stable
        // across resume. The actual increment happens inside the
        // `nextLlmCall` step body, after a successful LLM round — that
        // way bailout from a per-tool callback leaves the counter
        // unchanged and resume re-enters this iteration with the same
        // `round` value, so completedSteps keys match.
        const round = self.toolCallRound;

        // Resolved from the STABLE full list, not toolFunctions: on
        // resume, runPrompt entry rebuilds toolFunctions without the
        // names in removedTools, and a call that legitimately started
        // before its tool was removed must still find its handler.
        // Fresh calls to a removed tool never get here — the removed
        // verdict refuses them first.
        const handlerFor = (toolCall: smoltalk.ToolCallJSON): AgencyFunction | null =>
          agencyFunctions.find((fn) => fn.name === toolCall.name) ?? null;
        const reply: CallingReply = {
          stopReason: self.lastStopReason,
          provider: providerOf(clientConfig),
          toolCalls,
        };
        const gateInputFor = (toolCall: smoltalk.ToolCallJSON) =>
          gateInput(toolCall, handlerFor(toolCall), reply);

        // Partition the round once: intrinsic calls handle inline (in
        // order, below); everything else dispatches concurrently. Past
        // the cap every call dispatches, so the gate refuses it, and so
        // does a call whose arguments did not arrive.
        const { intrinsicCalls, dispatchCalls } = partitionIntrinsicCalls(
          toolCalls,
          toolFunctions,
          (toolCall) => round >= roundLimit || gateInputFor(toolCall).fault !== null,
        );

        const gateState = (): GateState => ({
          // What the round's request offered: nothing at the cap. A refusal
          // that named tools there would send the model to a call the cap
          // refuses, and a second refused round fails the llm() call.
          offeredTools: toolsOffered(tools, atRoundCap()).map((tool) => tool.name),
          removedTools,
          rejectedCalls,
          repeatStreak,
          toolCallRound: self.toolCallRound,
          maxToolCallRounds: roundLimit,
          maxRepeatedToolCalls,
        });

        // Ordered interception (partials-ergonomics spec Part 2):
        // intrinsic calls run inline at their call-list position, so
        // two saves in one round apply in list order BY CONSTRUCTION
        // (`for...of`, not `forEach` — async forEach callbacks are not
        // awaited in order). The stack here is [..., owner, runPrompt]
        // (setupFunction pushed our frame), so setSavedDraft's
        // callerFrame() write lands on the owner, same as the def
        // path. Below the cap, intrinsics deliberately ignore
        // maxToolCallRounds and removedTools. They get the same check for
        // repeated calls as every other tool, with a streak of their own.
        // The ack rides the LIVE thread; the next
        // interrupt-path checkpoint's snapshotMessages() captures it —
        // do NOT add a redundant snapshot here. (A lost ack would be a
        // dangling tool_use, which real providers reject.)
        for (const { toolCall, callIndex, intrinsic } of intrinsicCalls) {
          const callSlug = `${callIndex}_${toolCall.id}`;
          const invocationKey = `round.${round}.tool.${callSlug}.intrinsic`;
          const { callKey } = gateInputFor(toolCall);
          // Decided once and saved, like the gate's verdicts below: the
          // streak changes as calls run, so a resumed pass could decide
          // differently.
          self.runnerState.repeatedIntrinsics ??= {};
          self.runnerState.repeatedIntrinsics[invocationKey] ??= isRepeatedTooOften(
            { repeatStreak: intrinsicRepeatStreak, maxRepeatedToolCalls },
            callKey,
          );
          if (self.runnerState.repeatedIntrinsics[invocationKey]) {
            await pr.step(`${invocationKey}.repeated`, async () => {
              const repeats = repeatsBefore(intrinsicRepeatStreak, callKey);
              pushToolNotice(repeatedCallMessage(toolCall.name, repeats), toolCall);
              resetRepeat(intrinsicRepeatStreak);
            });
            continue;
          }
          await pr.beforeToolCall(`round.${round}.tool.${callSlug}`, toolCall);
          // The run and its count are one step, so a resume repeats neither.
          await pr.step(invocationKey, async () => {
            const ack = await runIntrinsicCall({
              run,
              intrinsic,
              toolCall,
              stateStack,
              draftSchema: args.draftSchema,
              statelogClient: run.log,
              ctx,
              model: clientConfig.model,
              messages,
              round,
            });
            noteRepeat(intrinsicRepeatStreak, callKey, ack);
          });
        }

        // Tool calls in one round run concurrently via pr.parallel. Each
        // tool gets its own BranchRunner. If any branch's `step` returns
        // interrupts, sibling branches still run to completion; pr.parallel
        // batches the collected interrupts, stamps ONE shared checkpoint,
        // and throws PromptBailout — bailout is caught at the outer try.
        //
        // `removedTools` and `toolErrorCounts` use eventually-consistent
        // semantics across branches (strategy B in the plan): same-round
        // removal is best-effort and removals always take effect from the
        // NEXT round (the .filter() after this parallel call). The
        // rejection counters share these semantics: outcomes apply in
        // branch-completion order, so a same-round mix of rejections and
        // approvals of ONE tool near the removal limit is best-effort too.

        await pr.step(`round.${round}.runnableHandoffs`, async () => {
          self.runnerState.runnableHandoffs ??= {};
          self.runnerState.runnableHandoffs[round] = runnableHandoffs(
            gateState(),
            dispatchCalls.map(gateInputFor),
          );
        });
        const roundHandoffs: string[] = self.runnerState.runnableHandoffs[round];
        const dispatchItems = dispatchCalls.map((toolCall, index) => ({ toolCall, index }));
        type DispatchItem = (typeof dispatchItems)[number];
        const gateCallFor = (item: DispatchItem) => ({
          ...gateInputFor(item.toolCall),
          runnableHandoffs: roundHandoffs,
        });
        // MUST match the branchKey the body uses below
        // (`stack.getOrCreateBranch(branchKey)`) so runBatch and the body
        // operate on the same branch. Keyed by the tool call's POSITION in
        // the round, not its id: some providers (notably Google Gemini)
        // return tool calls with no id — Gemini matches responses to calls
        // by function name + position, so smoltalk defaults the missing id
        // to "". Two id-less parallel calls would otherwise collide on the
        // branch key ("tool_") and trip `runBatch: duplicate child key`.
        // The id is folded in after the index only for readability; the
        // index alone guarantees uniqueness within the round.
        const branchKeyFor = (item: DispatchItem): string =>
          `tool_${item.index}_${item.toolCall.id}`;
        const invocationKeyFor = (item: DispatchItem): string =>
          `round.${round}.tool.${item.index}_${item.toolCall.id}`;

        // The gate verdicts of the round, decided in order before any call
        // starts, from the state as it is now. They decide from MUTABLE
        // frame state (removedTools, rejectedCalls, repeatStreak), which
        // sibling branches change as they complete, so they are made once
        // inside a step, persisted in runnerState, and read back on every
        // later pass. See docs/dev/agents/promptRunner.md. The debugger's
        // stops before the calls read them too, so a refused call gets no
        // stop. A branch that finds no verdict (a checkpoint from before
        // this step) decides its own in `dispatchToolCall`.
        self.runnerState.gateVerdicts ??= {};
        await pr.step(`round.${round}.gateVerdicts`, async () => {
          for (const item of dispatchItems) {
            self.runnerState.gateVerdicts[invocationKeyFor(item)] ??= computeGateVerdict(
              gateState(),
              gateCallFor(item),
            );
          }
          // Counted in this step so that a resume does not count it twice.
          self.badArgumentRounds = nextBadArgumentRounds(self.badArgumentRounds, {
            ranInline: intrinsicCalls.length,
            verdicts: dispatchItems.map((i) => self.runnerState.gateVerdicts[invocationKeyFor(i)]),
          });
        });
        const proceeds = (item: DispatchItem): boolean =>
          self.runnerState.gateVerdicts[invocationKeyFor(item)] === "proceed";

        const dispatchToolCall = async (
          branchRun: Run,
          toolCall: smoltalk.ToolCallJSON,
          b: BranchRunner,
          index: number,
          batch: "first" | "handoff",
        ): Promise<void> => {
          if (ctx.isCancelled(stateStack)) throw new AgencyCancelledError();

          // Per-call slug used for the branch key, every resume-idempotency
          // step path, and the per-tool timing key below. Position-based so
          // it stays unique even when `toolCall.id` is "" (see branchKeyFor). Must
          // NOT leak into message `tool_call_id` fields — those keep the
          // real (possibly empty) id so provider pairing / threadRepair are
          // byte-for-byte unchanged.
          const callSlug = `${index}_${toolCall.id}`;

          // The refusal gates below (removed, priorRejected, repeated)
          // decide from MUTABLE frame state: removedTools,
          // rejectedCalls, and repeatStreak change as sibling branches
          // and later rounds complete. Plain code between steps re-runs
          // on resume, so an inline `if` on that state could steer a
          // replayed call down a path it never took: a gate firing late
          // would push a second tool message for the same tool_call_id,
          // and a sibling's fifth rejection would refuse a paused call
          // the user just approved. So the verdict is durable: computed
          // once inside its own step, persisted in runnerState, and
          // read back on every later pass. See
          // docs/dev/agents/promptRunner.md.
          self.runnerState.gateVerdicts ??= {};
          self.runnerState.invokeOutcomes ??= {};
          // Keyed by round + slug, NOT slug alone: the slug is unique
          // only within a round (providers like Gemini return empty
          // tool-call ids, so index-0 calls in every round share "0_"),
          // and a cross-round collision would hand a fresh call a
          // stale verdict.
          const invocationKey = invocationKeyFor({ toolCall, index });

          const { handler, namedArgs, argCorrections, callKey } = gateInputFor(toolCall);
          const gateCall = gateCallFor({ toolCall, index });
          await b.step(`${invocationKey}.gate`, async () => {
            self.runnerState.gateVerdicts[invocationKey] ??= computeGateVerdict(
              gateState(),
              gateCall,
            );
          });
          const verdict: GateVerdict = self.runnerState.gateVerdicts[invocationKey];

          // A refused call never reaches the tool: no start/end hooks,
          // no failure count, one notice message in its own step (the
          // step key matches the verdict, e.g. `.removed`).
          if (verdict !== "proceed") {
            await b.step(`${invocationKey}.${verdict}`, async () => {
              const notice = refusalMessage(gateState(), verdict, gateCall);
              if (verdict === "unhandled") {
                console.error(
                  `No handler found for tool call: ${toolCall.name}. This error will be sent back to the LLM.`,
                );
              }
              if (verdict === "repeated") {
                resetRepeat(repeatStreak);
              }
              pushToolNotice(notice, toolCall);
            });
            return;
          }
          if (handler === null) {
            // Unreachable: a missing handler yields the "unhandled" verdict.
            return;
          }

          // A handoff that passed its gate waits for the second batch.
          if (handler.markers?.handoff && batch === "first") {
            return;
          }

          // A handoff drops the tool call from the assistant message
          // that carried it, so the body's messages can follow. The
          // rewritten thread is in the checkpoint, so a resumed pass
          // does not rewrite again.
          if (handler.markers?.handoff) {
            await b.step(`${invocationKey}.handoffDropCall`, async () => {
              dropHandoffToolCall(messages, {
                index: toolCalls.indexOf(toolCall),
                id: toolCall.id,
                name: toolCall.name,
              });
            });
          }

          const branchKey = `tool_${callSlug}`;
          // Note: a "cached result" short-circuit used to live here for
          // resume after a sibling interrupt; idempotency is now handled
          // uniformly by completedSteps inside b.step (start/invoke/end
          // each get marked done on success and skipped on resume).
          const branchStack = stack.getOrCreateBranch(branchKey).stack;

          await b.step(`round.${round}.tool.${callSlug}.start`, async () => {
            // Pass `branchStack` so scoped callbacks registered inside
            // the branch's frame chain are discovered by
            // `gatherCallbacks`. Callback bodies cannot interrupt
            // (typechecker-enforced), so this is purely about scope
            // discovery, not interrupt routing.
            await invokeCallbacks(branchRun, {
              name: "onToolCallStart",
              data: {
                toolName: handler.name,
                toolCallId: toolCall.id || undefined,
                args: namedArgs,
              },
              stateStack: branchStack,
            });
          });
          if (b.interrupts) return;

          // Saved in runnerState beside toolTimings, under this invocation's
          // key, so a resumed invoke step logs its toolCall under the span
          // that logged its toolCallStart. Forgotten once the tool is done.
          const spanId = branchRun.log.reopenSpan("toolExecution", self.runnerState, invocationKey);
          let toolResult: any;

          // Persist the measured tool execution duration in
          // self.runnerState so resume (where the invoke step is
          // skipped) doesn't report ~0ms to onToolCallEnd /
          // statelogClient.toolCall. Keyed by invocationKey, like
          // invokeOutcomes: each pass adds to the total, so a key reused
          // across rounds (Gemini's empty ids) would add up unrelated
          // calls. Rides along with completedSteps on the same frame.
          self.runnerState.toolTimings ??= {};
          // IMPORTANT: keep the toolExecution span open across the
          // invoke + end-hook + log steps so the toolCall event inherits
          // the toolExecution span_id (logsViewer aggregates tool
          // duration off that). try/finally guarantees we close it even
          // on bailout / unexpected throw.
          try {
            const toolCallStartTime = performance.now();
            // Emit toolCallStart inside the same toolExecution span as
            // the (later) toolCall end event so consumers can pair the
            // two by span_id. Wrap in b.step so resume-replay doesn't
            // duplicate the event. Designed to leave a trace of every
            // tool that began even when the run is killed before it
            // completes (the matching toolCall event won't fire).
            await b.step(`round.${round}.tool.${callSlug}.logStart`, async () => {
              branchRun.log.toolCallStart({
                toolName: handler.name,
                args: namedArgs,
                argCorrections,
                model: JSON.stringify(clientConfig.model),
                threadId: branchRun.threads.activeId() ?? null,
                toolCallId: toolCall.id,
                round,
              });
            });
            // Invoke step: returns the interrupts when the tool halts
            // with them so BranchRunner.step can collect. All other
            // outcomes (success, failure, reject, crash) update outer
            // state in place via runInvokeStep; the step completes
            // (returns void unless interrupted) and is marked done so
            // resume skips this whole block.
            const call = {
              run: branchRun,
              handler,
              toolCall,
              namedArgs,
              callKey,
              branchKey,
              branchStack,
              round,
              invocationIndex: index,
            };
            await pr.invokeTool(b, `round.${round}.tool.${callSlug}.invoke`, call, async () => {
              const outcome = await runInvokeStep(call);
              toolResult = outcome.toolResult;
              // Every pass adds its own time, so a call that pauses for an
              // approval partway through (a subagent asking about an edit)
              // keeps the work it did before the pause. The wait itself is
              // between passes and never counted. An interrupted pass
              // writes before its checkpoint is taken, so the next pass
              // starts from its total.
              self.runnerState.toolTimings[invocationKey] =
                (self.runnerState.toolTimings[invocationKey] ?? 0) +
                (performance.now() - toolCallStartTime);
              // Inside the idempotent invoke step, so a resume does not
              // count the same run twice. Interrupted calls keep this
              // step pending until they resume and settle.
              if (outcome.invokeOutcome !== "interrupted") {
                noteRepeat(repeatStreak, callKey, stringifyToolResult(toolResult));
                self.runnerState.invokeOutcomes[invocationKey] = outcome.invokeOutcome;
              }
              return outcome.interrupts;
            });

            if (b.interrupts) {
              return;
            }

            // On resume after an end-hook bailout, the `invoke` step is
            // skipped and `toolResult` is undefined. Restore it from the
            // per-branch result that `setResultOnBranch` persisted before
            // the bailout, so the end-hook sees the actual tool output.
            if (toolResult === undefined) {
              toolResult = stack.getBranch(branchKey)?.result?.result;
            }
            // A guard abort is still unwinding to its owner, not a
            // completed call. Thrown cancellations already bypass this path.
            if (isAborted(toolResult)) {
              return;
            }

            // Reuse the persisted duration so onToolCallEnd /
            // statelogClient.toolCall always report the real exec time,
            // not the resume pass's overhead.
            const timeTaken: number = self.runnerState.toolTimings[invocationKey] ?? 0;
            await b.step(`round.${round}.tool.${callSlug}.end`, async () => {
              // Same scope-discovery rationale as the .start hook.
              await invokeCallbacks(branchRun, {
                name: "onToolCallEnd",
                data: {
                  toolName: handler.name,
                  toolCallId: toolCall.id || undefined,
                  args: namedArgs,
                  result: toolResult,
                  timeTaken,
                },
                stateStack: branchStack,
              });
            });
            // Failures and rejections already wrote their own log/reply in
            // the invoke step. Read its persisted outcome so replay follows
            // the same path. Only successes write the toolCall event.
            if (self.runnerState.invokeOutcomes[invocationKey] !== "success") {
              return;
            }
            // Wrap the toolCall log in its own b.step so it's idempotent
            // when pr.parallel re-runs a fully-completed branch on resume
            // (e.g. after a later `nextLlmCall` step bails). Without this
            // guard, every re-entry would emit a duplicate toolCall event.
            await b.step(`round.${round}.tool.${callSlug}.log`, async () => {
              branchRun.log.toolCall({
                toolName: handler.name,
                args: namedArgs,
                argCorrections,
                output: toolResult,
                model: JSON.stringify(clientConfig.model),
                timeTaken,
                threadId: branchRun.threads.activeId() ?? null,
                toolCallId: toolCall.id,
                round,
              });
            });
          } finally {
            branchRun.log.endSpan(spanId);
            // A pause keeps the id for the resume; anything else is final.
            if (!b.interrupts) {
              forgetSpan(self.runnerState, invocationKey);
            }
          }
        };

        // Run one batch of dispatched calls. An empty batch (an
        // all-intrinsic round) has nothing to dispatch, so it returns no
        // interrupts instead of running runBatch over zero children.
        const runDispatchBatch = async (
          key: string,
          items: DispatchItem[],
          batch: "first" | "handoff",
        ): Promise<RunBatchResult<void>> => {
          if (items.length === 0) {
            return { kind: "values", values: [] };
          }
          return pr.parallel(run, key, items, branchKeyFor, (item, b, _index, branchRun) =>
            dispatchToolCall(branchRun, item.toolCall, b, item.index, batch),
          );
        };

        // pr.parallel returns a RunBatchResult tagged union; if any tool
        // branch surfaced interrupts, runBatch already stamped the shared
        // checkpoint. Bail out of runPrompt with the merged batch — the
        // outer caller checkpoints / propagates as usual. (Replaces the
        // former PromptBailout throw with an explicit return so runBatch's
        // no-throw-Interrupt contract is preserved.)
        //
        // A finished first batch is recorded and never re-run. A resume
        // that re-ran it would pop every branch on this frame when it
        // finished (runBatch does that on success), including the branch
        // of a handoff body paused in the second batch.
        self.runnerState.finishedFirstBatches ??= [];
        if (!self.runnerState.finishedFirstBatches.includes(round)) {
          // The debugger's stop before each call that will run in this
          // batch, one per call in order, on this frame rather than inside
          // the call's branch: a stop inside each branch would raise one
          // debug interrupt per call in a single batch, which the driver
          // shows one of. A handoff's body runs in the second batch, so
          // its stop comes before that one.
          const runsInFirstBatch = (item: DispatchItem): boolean =>
            proceeds(item) && !handlerFor(item.toolCall)?.markers?.handoff;
          for (const item of dispatchItems.filter(runsInFirstBatch)) {
            await pr.beforeToolCall(invocationKeyFor(item), item.toolCall, branchKeyFor(item));
          }
          const firstResult = await runDispatchBatch(
            `round.${round}.tools`,
            dispatchItems,
            "first",
          );
          if (firstResult.kind === "interrupts") {
            shouldRelease = false;
            return firstResult.interrupts;
          }
          // All tool calls complete — runBatch already popped branches on the
          // no-interrupt success path, but call again defensively in case any
          // branchFn-level cleanup added new branches mid-flight.
          stack.popBranches();
          self.runnerState.finishedFirstBatches.push(round);
        }

        // A handoff call runs in a second batch of its own, after the
        // first batch has put every other call's tool result on the
        // thread. Its body writes to this conversation, and those
        // messages may only follow the tool results. In the first batch
        // the handoff only takes its gate verdict (a refused handoff
        // answers the model there). Between the batches the guard gate
        // and the approver's feedback run, so a tripped guard stops the
        // round before the body spends more, and the feedback reaches the
        // body. See docs/dev/language/handoff-functions.md.
        const handoffItem = dispatchItems.find(
          (item) => handlerFor(item.toolCall)?.markers?.handoff && proceeds(item),
        );
        // A finished handoff batch is recorded and never re-run, like the
        // first batch: on a resume that re-ran it, its success would pop
        // every branch on this frame, the branch of a `tools:` function
        // paused after this round included.
        self.runnerState.finishedHandoffBatches ??= [];
        if (handoffItem !== undefined && !self.runnerState.finishedHandoffBatches.includes(round)) {
          await runHandoffGate(round, boundaryCtx(), (reason) =>
            pushToolNotice(
              handoffNotStartedMessage(handoffItem.toolCall.name, reason),
              handoffItem.toolCall,
            ),
          );
          await pr.beforeToolCall(
            invocationKeyFor(handoffItem),
            handoffItem.toolCall,
            branchKeyFor(handoffItem),
          );
          const handoffResult = await runDispatchBatch(
            `round.${round}.handoff`,
            [handoffItem],
            "handoff",
          );
          if (handoffResult.kind === "interrupts") {
            shouldRelease = false;
            return handoffResult.interrupts;
          }
          stack.popBranches();
          self.runnerState.finishedHandoffBatches.push(round);
        }

        // Did a tool end the turn? Decided once every call has run, from
        // runnerState alone, inside its own step, and recorded there, so a
        // resumed pass reads the record instead of deciding again. See
        // docs/dev/language/handoff-functions.md.
        await pr.step(`round.${round}.endTurn`, async () => {
          runEndTurnStep({
            runnerState: self.runnerState,
            round,
            ranCallIndexes: dispatchItems
              .filter(
                (item) => self.runnerState.invokeOutcomes[invocationKeyFor(item)] !== undefined,
              )
              .map((item) => item.index),
            responseFormat,
            thread: messages,
            enclosingStack: run.toolInvocationStack ?? null,
            warn: (message) => warnEndTurn(run.log, message),
          });
          self.messagesJSON = snapshotThread();
        });
        const turnEnded: TurnEnded = self.runnerState.turnEnded[round];
        if (turnEnded.ended) {
          // The last request's charge may have crossed a limit, and this
          // call has no next round to raise it at. See guardGate.initial.
          await pr.step("guardGate.final", guardGate);
          return turnEnded.returnValue;
        }
        const ending = loopFailure({
          round,
          roundLimit,
          badArgumentRounds: self.badArgumentRounds,
          stopReason: self.lastStopReason,
        });
        if (ending !== null) {
          // This round's calls are already refused and answered, so the
          // thread has no dangling tool call.
          await pr.step("guardGate.final", guardGate);
          run.log.error(ending);
          return failure(ending.message);
        }
        // The function form's list for the next request, computed once
        // every call of this round has finished and saved beside this
        // round's list. This round's list stays current until the next
        // request has gone out: a resume before then walks this round's
        // calls again, and they must find their handlers. Skipped at the
        // cap, where the next request offers no tools.
        if (listFunction !== null && !atRoundCap(round + 1) && self.nextToolList === null) {
          // A tool the round added (a learn) may be in the catalog now, so
          // read the catalog again: then it is sent hidden, not at the
          // front. Not saved; a resume reads it at entry.
          hiddenCatalog = await readHiddenCatalog(run, messages, removedTools, args.draftSchema);
          const fetched = await fetchToolList(listFunction, `round.${round}.toolList`, (list) => {
            self.nextToolList = list;
          });
          if (fetched.stop) {
            return fetched.value;
          }
        }
        // Tools removed during the round leave what is offered.
        useToolList(currentToolList());

        // The round boundary: after ALL tool results (provider adjacency
        // rules require the assistant's tool calls to be answered by
        // every tool result before any other message), deliver reply
        // attachments, then queueMessage entries, then raise any tripped
        // guard before more money is spent, then deliver the approver's
        // feedback as the last word before the next request. Delivery
        // discipline (idempotent steps, buffer-clear inside the step,
        // messagesJSON refresh) is owned by turnBoundary.ts — see its
        // module header for the resume-safety argument.
        await runRoundBoundary(round, boundaryCtx(round));
        // Next LLM call wrapped in pr.step for resume idempotency. Once
        // marked done, resume re-entries skip the LLM call. The llmCall
        // span stays open across rounds (one span per llm() call), so we
        // do NOT close/reopen it here — this round's promptCompletion
        // nests under the same span as the first round's.
        await requestStepWithTripRetry({ afterToolRound: round }, async () => {
          const next: unknown[] | null = self.nextToolList;
          await sendRequest(
            atRoundCap(round + 1),
            next === null ? tools : checkedList(next).definitions,
          );
          // The request went out with the next list, so it is now the
          // current one. At the cap no next list was made, and the
          // current list stays.
          if (next !== null) {
            self.toolList = next;
            self.nextToolList = null;
            self.toolNames = checkedList(next).all.map((fn) => fn.name);
            useToolList(next);
          }
          // Increment the round counter only after a successful LLM round,
          // so resume after a tool-batch interrupt re-enters the SAME round.
          self.toolCallRound = round + 1;
          self.messagesJSON = snapshotThread();
          self.pendingToolCalls = toolCalls.length > 0 ? toolCalls : null;
        });
      }
      // Tool calls are drained. An empty reply the output limit cut off, or
      // a reply whose tool call was lost, is retried before anything reads
      // it, so validation never sees one.
      const finalReply = finalReplyDecision(finalReplyFrame, messages);
      if (finalReply.kind === "retry") {
        await retryFinalReply(finalReply.reason);
        continue;
      }
      if (finalReply.kind === "surfaceFailure") {
        await pr.step("guardGate.final", guardGate);
        run.log.error({
          errorType: RETRY_ERROR_TYPE[finalReply.reason],
          message: finalReply.message,
        });
        return failure(finalReply.message);
      }
      if (finalReply.kind === "warn") {
        await pr.step("cutOff.warning", async () => {
          void run.log.warn({ warnType: "replyCutOff", message: finalReply.message });
        });
      }
      // No schema means nothing to validate; the
      // plain-content return after the finally handles it — but first,
      // the final guard-trip gate: the last request's charge may have
      // crossed a limit, and there is no next round to raise it at. See
      // guardGate.initial.
      if (!responseFormat) {
        await pr.step("guardGate.final", guardGate);
        break;
      }

      // Validate the last ASSISTANT message, not the last message: a
      // resume that replays past a completed feedback step arrives here
      // with our own feedback user message at the tail, and a string
      // schema would happily "validate" it via envelope-skip recovery.
      const lastAssistant = [...messages.getMessages()]
        .reverse()
        .find((m) => m.role === "assistant");
      const validationExtract = extractStructuredResponse(lastAssistant?.content, responseFormat);
      const validationAttempt = self.validationAttempt as number;
      // A decision model cannot act on feedback text: re-asking would send
      // the feedback as the question. Its first validation miss is final.
      const validationPolicy =
        lastUsageKind === "decision" ? { ...retryPolicy, validationRetries: 0 } : retryPolicy;
      const decision = decideValidationRetry(
        validationExtract,
        lastAssistant?.content,
        validationAttempt,
        validationPolicy,
        self.lastStopReason ?? undefined,
      );

      if (decision.kind === "accept") {
        // The last request's charge may have crossed a limit, and this
        // call has no next round to raise it at.
        await pr.step("guardGate.final", guardGate);
        return decision.value;
      }
      if (decision.kind === "surfaceFailure") {
        await pr.step("guardGate.final", guardGate);
        // Strict contract (issue #494): schema-constrained output either
        // validates or comes back as a failure Result, never raw content.
        // Loud in the statelog too, so a rotting integration is visible
        // even when the caller swallows the failure. Fires with the
        // llmCall span still open; pairing consumers ignore error events.
        run.log.error({
          errorType: decision.errorType,
          message: decision.message,
        });
        return failure(decision.message);
      }

      // decision.kind === "retry". Keys derive from the PERSISTED counter,
      // and the counter only advances inside the request step, so a resume
      // re-entry recomputes identical keys and skips completed steps instead
      // of double-pushing feedback or double-counting the attempt.
      await resendRequest(
        { validationRetry: validationAttempt },
        async () => {
          // Same hook transport retries fire (the agent renders it as a
          // "retrying" line). Inside the step so a resume replay does not
          // re-emit it. No backoff sleep: the provider is healthy, the
          // content was just wrong.
          await callHook(run, {
            name: "onLLMRetry",
            data: {
              ...callTarget(clientConfig),
              attempt: validationAttempt + 1,
              maxRetries: retryPolicy.validationRetries,
              delayMs: 0,
              reason: decision.reason,
              detail: decision.detail,
            },
          });
          messages.push(smoltalk.userMessage(decision.feedback));
        },
        () => {
          self.validationAttempt = validationAttempt + 1;
        },
      );
      // Loop: the retry response may itself contain tool calls; the inner
      // loop drains them before validation runs again.
    }
  } catch (error) {
    if (error instanceof PromptBailout) {
      shouldRelease = false;
      return error.interrupts;
    }
    if (isAbortError(error)) {
      // Hard cancel (e.g. user pressed Esc): repair the live thread so the
      // next turn starts from a clean, role-valid state, then re-throw so
      // the cancellation still propagates to the caller / REPL. Only a
      // user-initiated cancel warrants repair — a guard trip or race-loser
      // abort wants the in-flight turn left intact for its Failure path.
      if (needsThreadRepair(readCause(error))) markThreadCancelled(messages);
      throw error;
    }
    throw error;
  } finally {
    // Close any open llmCall span. This covers normal completion,
    // thrown errors, and early returns when tool calls interrupted
    // (the resumed run reopens the same span from its saved id).
    // endSpan is a no-op when no span is open.
    run.log.endSpan(llmSpanId);
    ctx.beforeCheckpoint = ctx.beforeCheckpoint.filter((refresh) => refresh !== refreshMessages);
    // Every exit but a pause ends the call: a return, an endTurn, a cancel,
    // a failure. A paused call is resumed later and still needs its
    // messages, so they expire only here. The frame is released, so nothing
    // replays this. It is released by identity: a handler run for a
    // subprocess's interrupt may have pushed its own frame above this one
    // (StateStack.release).
    if (shouldRelease) {
      messages.expire("llmCall", self.llmCallKey);
      stateStack.release(stack);
    }
  }

  const responseMessage = messages.getMessages().at(-1);

  if (!responseMessage) {
    throw new Error(
      `No response message found after running prompt! This shouldn't happen. Messages: ${JSON.stringify(
        messages.getMessages(),
      )}`,
    );
  }

  // Only the no-schema path reaches here; schema-constrained calls return
  // from inside the validation-retry loop above (issue #494).
  return responseMessage.content;
}
