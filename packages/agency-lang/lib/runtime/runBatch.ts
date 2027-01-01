/**
 * `runBatch` — the single concurrent-interrupt primitive.
 *
 * Owns the boilerplate that every concurrent-interrupt site in the runtime
 * (`runForkAll`, `runRace`, `runPrompt`'s tool loop, the multi-callback hook
 * fire) used to hand-roll: per-child branch creation, abort-signal
 * composition, settle/collect, batch checkpoint stamping with shared
 * `intr.checkpoint`/`intr.checkpointId` overwrite, cost seed/propagate
 * hooks, cleanup on success.
 *
 * What `runBatch` does NOT change:
 *  - The leaf `interruptReturn` template still stamps a per-leaf checkpoint
 *    exactly as today (commit c72b9c1574 deliberately removed the older
 *    `isForked`-bypass approach because it broke nested-fork composition).
 *    `runBatch` reads the leaf's checkpoint off each surfaced `Interrupt`
 *    and writes it onto the BranchState via `setInterruptOnBranch` — the
 *    leaf's checkpoint is the vehicle that carries its pre-pop stack into
 *    `State.toJSON`'s branches walk.
 *  - Handler bookkeeping. Per-branch handler chains stay as today.
 *
 * The `intr.checkpoint` overwrite at the bottom is intentional: per commit
 * c72b9c1574, every interrupt batched together must share a single resume
 * point so resuming one resumes the whole batch.
 *
 * Invoke no-throw contract (audit when migrating call sites): every
 * `BatchChild.invoke` MUST RETURN `T | Interrupt[]` and never THROW an
 * `Interrupt[]`. Other JS errors may be thrown — in that case `runBatch`
 * rethrows the first one it sees and abandons any interrupts that sibling
 * branches successfully halted with (this matches today's
 * `runForkAll` / `runRace` behavior; callers that need both must catch
 * inside `invoke`). PromptBailout-style throws need to be converted to
 * returns at their call site before that site migrates to `runBatch`.
 *
 * Audit findings (2026-05-22, recorded at Task 4 step 1):
 *  - `lib/runtime/interrupts.ts` (`interruptWithHandlers`,
 *    `respondToInterrupts`, `runHandlerChain`): NO `Interrupt[]` throws.
 *    Errors thrown are `Error`s on contract violations or other
 *    bookkeeping bugs, never the interrupt array itself.
 *  - `lib/runtime/agencyFunction.ts` (`AgencyFunction.invoke`): NO
 *    `Interrupt[]` throws. Returns interrupts as values.
 *  - `lib/runtime/prompt.ts` (`runInvokeStep` and the tool loop body):
 *    NO `Interrupt[]` throws. Returns via `b.step`'s collector pattern.
 *  - `lib/runtime/promptRunner.ts`: `PromptBailout` IS thrown (twice).
 *    These are deliberate Error subclasses (not raw `Interrupt[]`) and
 *    are converted to returns in Task 4 before migration.
 *
 * Other adopters considering migration should re-run this audit on their
 * code path (`grep -nE "throw .*[Ii]nterrupt"`).
 *
 * Branch-result recording (see `recordBranchOutcomes`):
 *  - Default `true`: runBatch records the per-branch outcome via
 *    `setResultOnBranch` (success) or `setInterruptOnBranch` (interrupt).
 *    This is what fork/race need.
 *  - `false`: the caller's `invoke` is responsible for recording branch
 *    state itself (via `stack.setResultOnBranch` etc. inside the body).
 *    runBatch still stamps the shared checkpoint and overwrites
 *    `intr.checkpoint`/`checkpointId`, but does NOT touch BranchState
 *    fields. This is what runPrompt's tool loop needs because the tool
 *    body already records the real tool result on the branch before
 *    returning — letting runBatch then call `setResultOnBranch(key,
 *    undefined)` would overwrite the meaningful value with undefined.
 */
import { setTagsAt, shadow, type CallRecord, type TagRecord } from "./state/shadowMetadata.js";
import { freshState, lineageOf, withRun, type Run } from "./asyncContext.js";
import type { SpanContext, StatelogClient } from "../statelogClient.js";
import type { DecisionCollector, DecisionScope } from "./decision/collector.js";
import { AgencyCancelledError, makeAbortCause } from "./errors.js";
import { isAborted } from "./abortedResult.js";
import { hasInterrupts, type Interrupt } from "./interrupts.js";
import { countRootCalls } from "./state/calledFrom.js";
import type { RuntimeContext } from "./state/context.js";
import { GlobalStore } from "./state/globalStore.js";
import type { BranchState, State, StateStack } from "./state/stateStack.js";
import { TimeGuard } from "./guard.js";
import type { ThreadStore } from "./state/threadStore.js";

export type BatchChild<T> = {
  /** Stable per-child key. Used for `getOrCreateBranch`. Caller is
   * responsible for uniqueness within `parentFrame.branches`. */
  key: string;
  /** Invoked with the child's own `StateStack` (already seeded with abort
   * signal composed with parent) and that stack's abort signal. Must
   * return either a value `T` (success) or an `Interrupt[]` (halted with
   * interrupts). MUST NOT throw `Interrupt[]`. May throw other errors. */
  /** `run` is the branch's own run: its stack, its thread view, and its
   *  copy of the globals. */
  invoke: (run: Run, childStack: StateStack, abortSignal: AbortSignal) => Promise<T | Interrupt[]>;
  /** Per-child override of `RunBatchOpts.shareThreads`: this one child
   *  writes to the parent's active thread while its siblings get
   *  branch-local subthreads. The main arm of an `async` block uses it, so
   *  the reply it produces lands in the conversation. At most one child of
   *  a batch may set it: two children sharing one active stack would push
   *  and pop on it concurrently and corrupt the conversation. */
  shareThreads?: boolean;
};

export type BatchHooks = {
  seedBranchCost?: (childStack: StateStack, parentStack: StateStack) => void;
  /** Used by mode "all" / "sequential" only. The race adapter uses the
   * asymmetric pair below instead. */
  propagateBranchCost?: (branches: BranchState[], parentStack: StateStack) => void;
  /** Race mode only: propagate loser-branch cost at race-time (before the
   * losers are deleted). The winner's cost propagates separately on resume
   * via `propagateWinnerCost`. */
  propagateLoserCost?: (loserBranches: BranchState[], parentStack: StateStack) => void;
  /** Race mode only: propagate the winner's cost when the winner finally
   * completes (no-interrupt resume). */
  propagateWinnerCost?: (winnerBranch: BranchState, parentStack: StateStack) => void;
  /** Called once per branch start (statelog). */
  onBranchStart?: (key: string, index: number) => void;
  /** Called the moment one branch's body settles, fulfilled or rejected,
   *  and at once for a cached branch that never runs. Unlike
   *  `onBranchEnd`, this fires before the join, which a branch waiting
   *  on a sibling would otherwise hold up forever. */
  onBranchSettled?: (key: string, index: number) => void;
  /** Called once per branch end with its outcome and elapsed time in ms.
   *  On a `success` outcome `value` is the branch's return value; for
   *  every other outcome it is `undefined` (there is no value to report). */
  onBranchEnd?: (
    key: string,
    index: number,
    outcome: "success" | "interrupted" | "failure" | "aborted",
    timeMs: number,
    value?: unknown,
  ) => void;
  /** Called once immediately before `ctx.checkpoints.create` deep-clones
   * the parent frame. Use this to flush state that was mutated by
   * sibling branches during the batch into frame-backed locals that need
   * to survive the checkpoint. Concretely: runPrompt's tool loop pushes
   * `tool` messages onto the shared `MessageThread` from inside each
   * branch's body, but `self.messagesJSON` (the snapshot the checkpoint
   * captures) isn't refreshed by those pushes — the adapter uses this
   * hook to do `self.messagesJSON = snapshotMessages()` so the
   * deep-clone sees the up-to-date thread. Without this hook the
   * checkpoint would carry the pre-batch messages and successful
   * sibling tool responses would be silently lost on resume. */
  beforeCheckpoint?: () => void;
  /** Called once when the batch stamps its shared checkpoint, with the
   *  interrupts it was stamped for. */
  onCheckpoint?: (checkpointId: number, interrupts: Interrupt[]) => void;
};

export type RunBatchOpts<T> = {
  /** The run the batch was started under. Each branch gets a child of it. */
  run: Run;
  ctx: RuntimeContext<any>;
  /** The parent's local state stack — used as the capture stack for the
   * shared batch-level checkpoint. MUST be the local slice (e.g. the
   * branch stack if `runBatch` is itself called inside a child of an
   * outer `runBatch`), NOT `ctx.stateStack`. This is the one discipline
   * the caller of `runBatch` must observe. */
  parentStack: StateStack;
  /** The frame where branch state lives. Usually `parentStack.lastFrame()`. */
  parentFrame: State;
  /** Where the shared checkpoint records its location. Same fields the
   * existing call sites pass to `ctx.checkpoints.create`. */
  checkpointLocation: { moduleId: string; scopeName: string; stepPath: string };
  /** "all" → Promise.allSettled, concurrent; "sequential" → for...of,
   * each child after the previous (today's callHook semantics); "race"
   * → first to settle wins, others are aborted.
   *
   * IMPORTANT: do not use "all" for hook-callback batching — that would
   * change today's strictly-sequential `callHook` ordering. Use
   * "sequential". */
  mode: "all" | "sequential" | "race";
  children: BatchChild<T>[];
  /** Mode "race" only: the `parentFrame.locals` key under which the winner
   * index is persisted. The caller (race adapter) computes
   * `__race_winner_${id}` and passes it. */
  raceWinnerLocalKey?: string;
  /** When `true` (default), runBatch records the per-branch outcome on
   * `parentFrame.branches` via `setResultOnBranch` (success) or
   * `setInterruptOnBranch` (interrupt). When `false`, the caller's
   * `invoke` is responsible for managing branch state itself — runBatch
   * still stamps the shared checkpoint and overwrites
   * `intr.checkpoint`/`checkpointId`, but does NOT touch BranchState
   * fields. Used by runPrompt's tool loop where the body manages the
   * real tool result on the branch. */
  recordBranchOutcomes?: boolean;
  /** When `true`, the branch's ALS frame pointer-shares the parent's
   * `GlobalStore`. Writes inside the branch land on the parent's store;
   * siblings see them; the parent observes them after join. User
   * `fork(..., shared: true)` / `parallel(shared: true)` /
   * `race(..., shared: true)` opts into this. `runPrompt`'s tool-
   * dispatch loop also enables it (tool calls are conceptually
   * sequential function invocations and any global state should
   * persist across calls).
   *
   * When `false` (default), each branch gets a clone of the parent's
   * `GlobalStore` (via `GlobalStore.clone`). Writes stay branch-local
   * and are discarded at join. */
  shareGlobals?: boolean;
  /** When `true`, the branch's ALS frame pointer-shares the parent's
   * `ThreadStore` (and its `activeStack`). Reserved for
   * implementation-internal batching — most notably `runPrompt`'s
   * tool-dispatch loop, where multiple tool calls in one LLM round
   * must all write into the same active thread.
   *
   * When `false` (default), the branch gets a `forkBranchView` of the
   * parent's `ThreadStore` (shared registry, branch-local
   * `activeStack` seeded with a fresh subthread). User-facing
   * `shared: true` does NOT set this — concurrent branches pushing/
   * popping the same active thread would corrupt the conversation. */
  shareThreads?: boolean;
  /** The block's decision-call collector. Each branch's frame carries it
   * with the branch's own key as `decisions`. When absent, branches
   * inherit the outer frame's scope, so a nested batch inside an arm
   * (a tool-dispatch batch, say) keeps registering under that arm. */
  decisionCollector?: DecisionCollector;
  hooks?: BatchHooks;
};

export type RunBatchResult<T> =
  { kind: "values"; values: T[] } | { kind: "interrupts"; interrupts: Interrupt[] };

type Task<T> = {
  child: BatchChild<T>;
  branch: BranchState;
  startedAt: number;
  cached: boolean;
  /** The record of the branch's run, which the branch's `return` writes
   *  the tags of its value to (`CallRecord`). */
  callRecord?: CallRecord;
};

/** (Re)compose the branch's abort signal from the parent stack's signal
 * and the branch's own controller. Always overwrites `stack.abortSignal`
 * so that re-entries (e.g. race resume that reuses a deserialized
 * branch) don't carry a stale signal. The controller is created on
 * first use and persists for the life of the branch in this run; the
 * field is live-only on BranchState and not serialized, so resumes
 * start from a fresh controller. */
function composeBranchAbortSignal(branch: BranchState, parentStack: StateStack): AbortSignal {
  if (!branch.abortController) {
    branch.abortController = new AbortController();
  }
  const parentSig = parentStack.abortSignal;
  const composed = parentSig
    ? AbortSignal.any([parentSig, branch.abortController.signal])
    : branch.abortController.signal;
  branch.stack.abortSignal = composed;
  return composed;
}

/** Pause every guard on the parent stack for the duration of a batch
 * region. Time enforcement is delegated to the branches' remaining-
 * budget clones (`TimeGuard.cloneForBranch`); the parent is "waiting
 * on children", which is not working time on its own causal path.
 * `CostGuard.pause()` is a no-op, so cost enforcement is unaffected.
 * Idempotent — a paused guard stays paused. */
function pauseParentTimeGuards(parentStack: StateStack): void {
  parentStack.guards.forEach((g) => g.pause());
}

/** Bank a branch's working time and cancel its timers. Called when a
 * branch settles and on interrupted exits, so a dormant branch cannot
 * trip (or keep accruing) while a human thinks. */
function pauseBranchTimeGuards(branchStack: StateStack): void {
  branchStack.guards.forEach((g) => g.pause());
}

/** Advance each parent time guard by its branch clones' banked working
 * time and restart the parent clock. Clones are matched by guardId —
 * `TimeGuard.cloneForBranch` copies the parent's id. `mode: "sum"`
 * (sequential batches) adds the branch times because those branches
 * ARE one causal path; `mode: "max"` (parallel) takes the longest
 * branch, because concurrent time does not add along a path. Resuming
 * a parent that the charge pushed over budget arms a zero-delay timer
 * (`startWindow`), so the trip fires at the join — intended. Called on
 * every VALUE or THROW exit of a batch region; interrupted exits leave
 * the parent paused instead (the parent halts, and the single charge
 * happens at the eventual final join, so pause/resume cycles never
 * double-charge).
 *
 * The join rule (resumable-guards decision 15, "the grant follows the
 * budget"): the parent's limit is first extended by the grants of the
 * SAME branches whose time it is charged with — the charged branch in
 * "max" mode, every branch in "sum" mode. Time and grant must come
 * from the same branch: taking the max grant across branches instead
 * would let a short branch with a big grant widen the parent for time
 * nobody spent. Applied BEFORE addElapsed so an approved branch's
 * extra time cannot momentarily trip the parent at the join. Because
 * the extension goes through extendBudget, it records into the
 * parent's own grantedMs, so a grant deep in nested forks propagates
 * up one join at a time. Decision 16 holds by construction: only
 * clones sharing this guard's id are read, so a grant never crosses
 * into a different (enclosing) budget. */
function chargeAndResumeParentTimeGuards(
  parentStack: StateStack,
  branchStacks: StateStack[],
  mode: "sum" | "max",
): void {
  for (const parentGuard of parentStack.guards) {
    if (!(parentGuard instanceof TimeGuard)) continue;
    let chargedMs = 0;
    let grantedMs = 0;
    for (const branchStack of branchStacks) {
      for (const branchGuard of branchStack.guards) {
        if (branchGuard === parentGuard || !(branchGuard instanceof TimeGuard)) continue;
        if (branchGuard.guardId !== parentGuard.guardId) continue;
        const branchElapsedMs = branchGuard.snapshotElapsed();
        if (mode === "sum") {
          chargedMs += branchElapsedMs;
          grantedMs += branchGuard.grantedTotal();
        } else if (branchElapsedMs >= chargedMs) {
          chargedMs = branchElapsedMs;
          grantedMs = branchGuard.grantedTotal();
        }
      }
    }
    // Both gated on a real charge: a grant only follows time that is
    // actually billed, and extendBudget(0) would still reset the
    // tripped/consumed latches, re-arming a trip the parent already
    // delivered.
    if (chargedMs > 0) {
      if (grantedMs > 0) parentGuard.extendBudget(grantedMs);
      parentGuard.addElapsed(chargedMs);
    }
    parentGuard.resume(parentStack);
  }
}

/** Thin per-execution idempotency wrapper around
 *  `StateStack.rehydrateInheritedGuardsFrom`. The inner method handles
 *  the slice/prepend invariant and the resume validation; this wrapper
 *  ensures we only do it once per BranchState per execution (the flag
 *  is live-only — automatically reset on deserialize). Must run before
 *  any code reads `branch.stack.guards` or before the branch is
 *  `invoke`d. */
function rehydrateInheritedGuards(branch: BranchState, parentStack: StateStack, key: string): void {
  // Before the rehydration flag: the executing-handler snapshot must
  // track the parent's CURRENT list on every entry, not the list from
  // the branch's first rehydration. A branch started inside a handler
  // inherits its exclusion identity and the no-pause refusal (#616).
  branch.stack.adoptExecutingHandlersFrom(parentStack);
  // Also on every entry: the link to the parent stack is live state a
  // resumed stack does not carry.
  branch.stack.parent = { stack: parentStack, key };
  if (branch.guardsRehydrated) return;
  branch.stack.rehydrateInheritedGuardsFrom(parentStack);
  branch.guardsRehydrated = true;
}

/** Seed a fresh branch's `std::llm` defaults from the parent so the
 *  branch inherits the run-wide config, while its own later
 *  `setLlmOptions` stays branch-local. Fresh-branch detection mirrors
 *  `seedBranchCost`: a value-based check (resume-safe, it does not rely
 *  on a live-only flag) so a resumed branch, whose stack was restored
 *  from JSON with its own serialized state, is never re-seeded from the
 *  parent. */
function inheritBranchLlmDefaults(branchStack: StateStack, parentStack: StateStack): void {
  if (branchStack.other.llmDefaults !== undefined) return;
  branchStack.inheritLlmDefaultsFrom(parentStack);
}

/** Wire up a branch's AbortController + composed signal, seed cost, and
 * fire `onBranchStart`. Returns the child's `invoke` promise (or a
 * resolved promise for cached branches). Centralized so all three modes
 * use identical setup. */
function startInvoke<T>(
  opts: RunBatchOpts<T>,
  t: Task<T>,
  i: number,
  parentSpanStack: ReturnType<RuntimeContext<any>["statelogClient"]["snapshotStack"]>,
): Promise<T | Interrupt[]> {
  const { ctx, parentStack, hooks } = opts;
  if (t.cached) {
    hooks?.onBranchSettled?.(t.child.key, i);
    return Promise.resolve(t.branch.result!.result);
  }
  // Rehydrate inherited guards BEFORE composing the abort signal, and
  // arm them AFTER: a TimeGuard clone's resume() composes its own
  // controller into the branch signal, and composeBranchAbortSignal
  // overwrites `stack.abortSignal`, so the arming must come last. For
  // CostGuard, the child's stack.guards just holds a shared reference
  // to the parent's instance — no install plumbing involved.
  rehydrateInheritedGuards(t.branch, parentStack, t.child.key);
  inheritBranchLlmDefaults(t.branch.stack, parentStack);
  const signal = composeBranchAbortSignal(t.branch, parentStack);
  // Arm inherited time-guard clones NOW rather than lazily at the
  // branch's first Runner step: TS-only branches (the subprocess
  // adopter, parallel tool dispatch) never step a Runner on the branch
  // stack, and their wall time must accrue on the clone for the join
  // charge. resume() composes the clone's controller into the signal
  // composed above; CostGuard.resume() is a no-op. The trailing
  // finally banks the branch's working time the moment it settles —
  // also for race losers, whose promises settle after the join.
  t.branch.stack.guards.forEach((g) => g.resume(t.branch.stack));
  hooks?.seedBranchCost?.(t.branch.stack, parentStack);
  hooks?.onBranchStart?.(t.child.key, i);
  t.startedAt = performance.now();
  const shareGlobals = opts.shareGlobals ?? false;
  const shareThreads = t.child.shareThreads ?? opts.shareThreads ?? false;
  const decisions: DecisionScope | undefined =
    opts.decisionCollector === undefined
      ? undefined
      : { collector: opts.decisionCollector, armKey: t.child.key };
  return ctx.statelogClient
    .runInBranchContext(parentSpanStack, (spans) =>
      runInBranchAlsFrame(
        opts.run,
        { frame: opts.parentFrame, stack: opts.parentStack },
        t.branch,
        shareGlobals,
        shareThreads,
        decisions,
        spans,
        (branchRun) => {
          t.callRecord = branchRun.callRecord;
          return t.child.invoke(branchRun, t.branch.stack, signal);
        },
      ),
    )
    .then((value) => {
      // An aborted branch fulfills with an AbortedResult (its compiled
      // frames convert aborts to values). At the fork boundary that value
      // becomes a rejection again. Isolation is one reason: the branch's
      // partial stays in the branch (atForkBoundary drops it) — which
      // branch fails first is a race, and one branch's value has the
      // wrong shape for the fork. The other reason is the join protocol:
      // inside runBatch a branch failure IS a rejection (allSettled
      // status, the race's first-rejection seal, sequential's try/catch,
      // result caching). Converting at this single entry point keeps the
      // joins on one representation instead of teaching every path a
      // third settled state — compiled code speaks values, the join
      // machinery speaks settled promises, and this .then is the adapter
      // between them. It also makes caching an aborted value impossible.
      if (isAborted(value)) {
        throw value.atForkBoundary(opts.run.log).toError();
      }
      return value;
    })
    .finally(() => {
      pauseBranchTimeGuards(t.branch.stack);
      hooks?.onBranchSettled?.(t.child.key, i);
    });
}

/** Wrap `fn` in an `agencyStore.run` frame whose `stack` is the branch's
 *  stack (so stdlib helpers see the branch-local abort signal and cost
 *  accumulators) while inheriting `ctx` and `threads` from the
 *  surrounding parent frame. Called AFTER `composeBranchAbortSignal`
 *  has installed `branch.stack.abortSignal`, so a stdlib that reads
 *  `getRuntimeContext().stack.abortSignal` immediately observes the
 *  branch's signal — including for race losers that get aborted while
 *  in-flight. If no parent frame exists (e.g. runBatch invoked outside
 *  a runner-managed scope), we skip seeding and just invoke `fn()` —
 *  the generated function/node body inside the branch will install
 *  its own scoped frame via the Runner's per-step wrap. A stdlib
 *  helper that reads `getRuntimeContext()` directly between the branch
 *  start and that first Runner step would throw; in practice every
 *  runBatch call site today runs inside a Runner scope, so the
 *  fallback path is dead code for the migration's existing call sites
 *  and exists purely to keep `runBatch` usable from future contexts
 *  that haven't installed a top-level frame yet. */
/** The logger for a branch: the parent's client, bound to the branch's tag
 *  store and span stack. A test's stub client has no `forBranch`, and is
 *  used as it is. */
function branchLog(parent: Run, globals: GlobalStore, spans: SpanContext[]): StatelogClient {
  // The field, not `ctx.rootLogWithSpans`, for the reason given in `logOf`.
  const client = parent.ctx.statelogClient as StatelogClient;
  return typeof client?.forBranch === "function" ? client.forBranch(globals, spans) : client;
}

/** The store an isolated branch runs on: the one it already has in this
 *  process, or one built from the globals a restore gave it, or, for a
 *  branch that is starting, a copy of its parent's. */
function ownGlobalsOf(branch: BranchState, parentGlobals: GlobalStore): GlobalStore {
  if (branch.globals !== undefined) {
    return branch.globals;
  }
  if (branch.globalsJSON !== undefined) {
    return GlobalStore.fromJSON(branch.globalsJSON);
  }
  return parentGlobals.clone();
}

function runInBranchAlsFrame<T>(
  parent: Run,
  holder: { frame: State; stack: StateStack },
  branch: BranchState,
  shareGlobals: boolean,
  shareThreads: boolean,
  decisions: DecisionScope | undefined,
  spans: SpanContext[],
  fn: (run: Run) => Promise<T>,
): Promise<T> {
  // Build the per-branch globals + threads. Two independent dials:
  //   - `shareGlobals=false` (default): clone parent's GlobalStore,
  //     restore from `branch.globalsJSON` if present (resume after
  //     interrupt). `shareGlobals=true`: pointer-share parent's store.
  //   - `shareThreads=false` (default): build a `forkBranchView`,
  //     restore from `branch.activeStack` if present.
  //     `shareThreads=true`: pointer-share parent's ThreadStore
  //     (reserved for runPrompt tool dispatch — see opts docstring).
  //
  // User-facing `shared: true` sets `shareGlobals: true` ONLY. Threads
  // stay isolated regardless of `shared` — concurrent push/pop on a
  // shared activeStack would corrupt the conversation.
  const branchGlobals = shareGlobals ? parent.globals : ownGlobalsOf(branch, parent.globals);
  // A branch's own globals live in its store, not in the stack. The branch
  // keeps the store, and every checkpoint writes the globals from it
  // (`State.toJSON`), so a checkpoint taken while the branch runs (a rolling
  // checkpoint of a step inside it, a sibling's interrupt) holds the values
  // the branch has now. A copy made for the checkpoint would not do: its
  // objects would not be the ones the branch's frames hold.
  if (!shareGlobals) {
    branch.globals = branchGlobals;
  }
  // The branch's own logger: its tag store and its span stack.
  const log = branchLog(parent, branchGlobals, spans);
  // Each branch's thread store logs through the branch's logger. A branch
  // that shares the parent's threads gets the same store under that logger.
  // The subthread a new view starts with is made here, before the branch's
  // run exists: the branch's spans are current but the parent's tag store
  // still is, so that one event is logged with exactly that pair.
  const branchThreads: ThreadStore = shareThreads
    ? parent.threads.sharedView(log)
    : branch.activeStack
      ? parent.threads.restoreBranchView(branch.activeStack, log)
      : parent.threads.forkBranchView(log, branchLog(parent, parent.globals, spans));

  branch.stack.holder = holder;
  return withRun(
    {
      ctx: parent.ctx,
      stack: branch.stack,
      threads: branchThreads,
      globals: branchGlobals,
      toolInvocationStack: parent.toolInvocationStack,
      // The block's collector installs this branch's scope. A nested batch
      // that installs none (a tool-dispatch batch) inherits the outer
      // frame's scope, so its tools keep registering under this arm.
      decisions: decisions ?? parent.decisions,
      // A branch is not an Agency call, but its block returns a value like
      // one. Its run is made with a record of its own, which is where the
      // block's `return` writes the tags of that value (`Task.callRecord`).
      callRecord: {},
      // The branch's stack starts empty, so its first call has no caller on
      // it. The branch key is what brings a resume back to this stack.
      calls: countRootCalls(),
      log,
      state: freshState(),
      ...lineageOf(parent),
    },
    async (branchRun) => {
      let paused = false;
      try {
        // Capture-on-INTERRUPT discipline: keep the per-branch globals
        // and snapshot the active-thread pointer only when the body
        // settles as an `Interrupt[]`. Successful returns are discarded
        // at join, so writing their globals into every later checkpoint
        // is pure waste. Throws naturally skip the capture and propagate —
        // error-path branches are torn down rather than resumed.
        //
        // Only meaningful for the corresponding isolated dial.
        // Pointer-shared dials have nothing to snapshot.
        const value = await fn(branchRun);
        if (hasInterrupts(value)) {
          paused = true;
          if (!shareThreads) branch.activeStack = [...branchThreads.activeStack];
        }
        return value;
      } finally {
        if (!paused && !shareGlobals) {
          branch.globals = undefined;
        }
        // Durable object tags set inside the branch travel back on the
        // returned value (by reference), but the branch's presence flag
        // lives on its discarded cloned store. OR it into the parent so
        // the parent's statelog redaction gate still fires. In a `finally`
        // so value, interrupt, AND throw settles all propagate — a thrown
        // error can reference a branch-tagged object that the parent
        // catches and logs. (The snapshot above deliberately skips throws,
        // but that logic is about resume state; the monotonic flag has no
        // reason to skip.) One idempotent write; pointer-shared globals
        // need nothing (same store).
        if (!shareGlobals && branchGlobals.hasRedactedObjectFlag()) {
          parent.globals.setRedactedObjectFlag();
        }
        // Durable object tags travel back on the returned value by reference,
        // but a PRIMITIVE redaction (e.g. binary output marked in the branch)
        // lives only in the discarded cloned store. Copy those into the parent
        // so its forkBranchEnd serialization still redacts the branch's returned
        // value. Redaction is log-only metadata, so isolation is unaffected.
        if (!shareGlobals) {
          branchGlobals.copyPrimitiveRedactionsInto(parent.globals);
        }
      }
    },
  );
}

/** Stamp the shared batch-level checkpoint and overwrite every interrupt's
 * checkpoint+id so they all resume from the same point. */
function stampSharedCheckpoint<T>(opts: RunBatchOpts<T>, interrupts: Interrupt[]): void {
  const { ctx, parentStack, checkpointLocation, hooks } = opts;
  // Give the caller a last chance to mutate frame state that needs to
  // be visible in the deep-cloned checkpoint (see beforeCheckpoint
  // hook docstring). runPrompt's parallel-tool adapter uses this to
  // snapshot the per-tool `messages.push(...)`es that happened during
  // the batch into `self.messagesJSON` before the deep-clone fires.
  hooks?.beforeCheckpoint?.();
  parentStack.assertNoExecutingHandlers();
  const cpId = ctx.checkpoints.create(parentStack, ctx, checkpointLocation);
  const cp = ctx.checkpoints.get(cpId)!;
  for (const intr of interrupts) {
    intr.checkpoint = cp;
    intr.checkpointId = cpId;
  }
  hooks?.onCheckpoint?.(cpId, interrupts);
}

export async function runBatch<T>(opts: RunBatchOpts<T>): Promise<RunBatchResult<T>> {
  // The parent run waits for the batch, not for each branch. A race returns
  // while its losers are still running, and the parent is usable again from
  // that moment. Each loser keeps its own run until it stops.
  const state = opts.run.state;
  const previous = state.waitingFor;
  state.waiting++;
  state.waitingFor = "its branches";
  try {
    return await runBranches(opts);
  } finally {
    state.waiting--;
    state.waitingFor = previous;
  }
}

async function runBranches<T>(opts: RunBatchOpts<T>): Promise<RunBatchResult<T>> {
  const { ctx, parentStack, parentFrame, mode, children, hooks } = opts;

  // 0a. Cheap insurance against caller bugs.
  const seen = new Set<string>();
  for (const c of children) {
    if (seen.has(c.key)) {
      throw new Error(`runBatch: duplicate child key ${JSON.stringify(c.key)}`);
    }
    seen.add(c.key);
  }

  // 0b. Mode-flip defensive assert. If a previous run recorded a race
  // winner under `raceWinnerLocalKey` but the caller now passes a
  // non-race mode (or vice versa), that's a serious checkpoint/code
  // mismatch — fail loudly rather than produce subtly broken state.
  const raceKey = opts.raceWinnerLocalKey;
  const persistedWinner = raceKey !== undefined ? parentFrame.locals[raceKey] : undefined;
  if (persistedWinner !== undefined && typeof persistedWinner === "number") {
    if (mode !== "race") {
      throw new Error(
        `runBatch: checkpoint/mode mismatch — parentFrame.locals[${JSON.stringify(
          raceKey,
        )}] holds a race winner (${persistedWinner}) but mode is ${JSON.stringify(mode)}.`,
      );
    }
  }

  // Delegate time enforcement to the branch clones for the duration of
  // the region. Every exit path below either charge-and-resumes (value
  // joins, throws) or deliberately leaves the parent paused
  // (interrupted exits — the parent halts next, and the final join
  // charges once). Placed AFTER the 0a/0b defensive throws so a
  // caught assert cannot leave the parent's timers paused forever.
  pauseParentTimeGuards(parentStack);

  // 0c. Race resume short-circuit: if a winner is persisted, run only the
  // winner's child. Subsumes the old `resumeRaceWinner` so the caller
  // (`Runner.fork`) can unconditionally invoke `runBatch`.
  if (mode === "race" && raceKey !== undefined && typeof persistedWinner === "number") {
    return runRaceResume(opts, persistedWinner);
  }

  // 1. Set up tasks (branches). When `recordBranchOutcomes` is false the
  //    caller is responsible for setting branch.result, AND for idempotent
  //    re-execution of the body on resume — branch.result being set does
  //    NOT mean "the body is fully done" (it may only mean "the tool's
  //    invoke step succeeded; the .end + .log steps may still need to
  //    fire"). So skip the cached-branch short-circuit in that mode.
  const recordOutcomes = opts.recordBranchOutcomes !== false;
  const tasks: Task<T>[] = children.map((child) => {
    const branch = parentFrame.getOrCreateBranch(child.key);
    return {
      child,
      branch,
      startedAt: 0,
      cached: recordOutcomes && branch.result !== undefined,
    };
  });
  // The caller's own span stack. Inside a fork branch that is the branch's
  // stack, so a nested branch's spans sit under the nested fork's span. The
  // client's own stack is the root one, which every branch shares.
  const parentSpanStack = opts.run.log.snapshotStack();

  if (mode === "race") {
    return runRaceFirstTime(opts, tasks, parentSpanStack);
  }

  // 2. mode "all" or "sequential": settle every child.
  let settled: PromiseSettledResult<T | Interrupt[]>[];
  if (mode === "sequential") {
    settled = [];
    for (let i = 0; i < tasks.length; i++) {
      try {
        settled.push({
          status: "fulfilled",
          value: await startInvoke(opts, tasks[i], i, parentSpanStack),
        });
      } catch (reason) {
        settled.push({ status: "rejected", reason });
      }
    }
  } else {
    // mode "all" — parallel.
    settled = await Promise.allSettled(
      tasks.map((t, i) => startInvoke(opts, t, i, parentSpanStack)),
    );
  }

  // 3. Collect outcomes. Gate hooks on non-cached so cached branches don't
  // emit duplicate statelog events on resume cycles.
  const interrupts: Interrupt[] = [];
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i];
    const t = tasks[i];
    const { child, cached } = t;
    const timeMs = cached ? 0 : performance.now() - t.startedAt;
    if (s.status === "rejected") {
      if (!cached) hooks?.onBranchEnd?.(child.key, i, "failure", timeMs);
      // Charge-and-resume BEFORE the error reaches the guard boundary:
      // a branch's own time trip must both bill the parent and restart
      // its clock, or the parent stays paused forever after the
      // boundary converts the trip to a Failure.
      chargeAndResumeParentTimeGuards(
        parentStack,
        tasks.map((task) => task.branch.stack),
        mode === "sequential" ? "sum" : "max",
      );
      // Rethrow: any sibling interrupts collected are discarded (matches
      // today's runForkAll/runRace behavior; documented at top of file).
      throw s.reason;
    }
    const value = s.value;
    if (hasInterrupts(value)) {
      if (!cached) hooks?.onBranchEnd?.(child.key, i, "interrupted", timeMs);
      interrupts.push(...value);
      if (recordOutcomes) {
        parentFrame.setInterruptOnBranch(
          child.key,
          value[0].interruptId,
          value[0].interruptData,
          // The leaf's per-branch checkpoint goes here — it vehicles the
          // pre-pop branch stack into State.toJSON's branches walk.
          value[0].checkpoint,
        );
      }
    } else {
      if (!cached) hooks?.onBranchEnd?.(child.key, i, "success", timeMs, value);
      if (recordOutcomes) {
        // A result read back from the branch keeps the tags saved with it.
        const tags = cached ? tasks[i].branch.result?.tags : tasks[i].callRecord?.returnTags;
        parentFrame.setResultOnBranch(child.key, value as any, tags);
      }
    }
  }

  // 4. Stamp shared parent checkpoint + overwrite.
  if (interrupts.length > 0) {
    // Bank every branch's working time BEFORE the checkpoint stamp so
    // the serialized clones carry accrued-work only (no in-flight
    // window bleeding into the human's think time). The parent stays
    // paused — it halts next, and the final value join charges once.
    tasks.forEach((t) => pauseBranchTimeGuards(t.branch.stack));
    stampSharedCheckpoint(opts, interrupts);
    return { kind: "interrupts", interrupts };
  }

  // 5. No interrupts — propagate cost + time, clear branches, return values.
  const allBranches = tasks.map((t) => t.branch);
  hooks?.propagateBranchCost?.(allBranches, parentStack);
  chargeAndResumeParentTimeGuards(
    parentStack,
    allBranches.map((b) => b.stack),
    mode === "sequential" ? "sum" : "max",
  );
  // Each value takes the tags its branch returned it with, as the item of
  // the list the fork gives back.
  const values = settled.map((s) => (s as PromiseFulfilledResult<T>).value);
  if (shadow.on) {
    tasks.forEach((t, index) => {
      setTagsAt(values, index, t.cached ? t.branch.result?.tags : t.callRecord?.returnTags);
    });
  }
  parentFrame.popBranches();
  return { kind: "values", values };
}

/** Mode "race" first-time path: launch every child, await the first
 * settle, abort the rest, delete loser branches, propagate loser cost,
 * stamp + overwrite if the winner halted. */
async function runRaceFirstTime<T>(
  opts: RunBatchOpts<T>,
  tasks: Task<T>[],
  parentSpanStack: ReturnType<RuntimeContext<any>["statelogClient"]["snapshotStack"]>,
): Promise<RunBatchResult<T>> {
  const { parentFrame, hooks } = opts;
  const raceKey = opts.raceWinnerLocalKey;

  // Promise.race([]) never settles, so a race over zero branches used to
  // hang the whole program (unsettled top-level await, exit 13) with no
  // diagnostic. Zero branches means nothing can win: resolve to null,
  // matching how absent lookups normalize (obj[missingKey], unmatched
  // match -> null). Reachable from user code via a comprehension filter
  // that matches nothing: `race [f(x) for x in xs if p(x)]`. No winner
  // index is persisted - a resume of a zero-branch race re-runs this
  // same guard.
  if (tasks.length === 0) {
    // runBatch paused the parent's TimeGuards before dispatching here,
    // and every VALUE exit must charge-and-resume them or the parent's
    // clock stays paused forever after the region. Zero branches charge
    // zero time; the call is only the resume.
    chargeAndResumeParentTimeGuards(opts.parentStack, [], "max");
    return { kind: "values", values: [null as T] };
  }

  // Tag promises with their index so we can identify the winner / first
  // failure regardless of resolution order.
  const tagged = tasks.map((t, i) =>
    startInvoke(opts, t, i, parentSpanStack).then(
      (value) => ({ index: i, value }),
      (err) => Promise.reject({ index: i, err }),
    ),
  );

  let winnerIndex: number;
  let winnerValue: T | Interrupt[];
  try {
    const winner = await Promise.race(tagged);
    winnerIndex = winner.index;
    winnerValue = winner.value;
  } catch (tagged) {
    const { index: failedIndex, err } = tagged as { index: number; err: any };
    const failedTask = tasks[failedIndex];
    const failedTime = failedTask.cached ? 0 : performance.now() - failedTask.startedAt;
    if (!failedTask.cached) {
      hooks?.onBranchEnd?.(failedTask.child.key, failedIndex, "failure", failedTime);
    }
    // Abort still-running siblings so they don't keep doing work whose
    // results we'll throw away.
    for (let i = 0; i < tasks.length; i++) {
      if (i === failedIndex) continue;
      tasks[i].branch.abortController?.abort(
        new AgencyCancelledError("race loser", makeAbortCause({ kind: "raceLoser" })),
      );
    }
    chargeAndResumeParentTimeGuards(
      opts.parentStack,
      tasks.map((task) => task.branch.stack),
      "max",
    );
    throw err;
  }

  // Compute winner timing + abort losers + emit end events.
  const winnerTask = tasks[winnerIndex];
  const winnerTime = winnerTask.cached ? 0 : performance.now() - winnerTask.startedAt;
  for (let i = 0; i < tasks.length; i++) {
    if (i === winnerIndex) continue;
    const t = tasks[i];
    t.branch.abortController?.abort(
      new AgencyCancelledError("race loser", makeAbortCause({ kind: "raceLoser" })),
    );
    if (!t.cached) {
      hooks?.onBranchEnd?.(t.child.key, i, "aborted", performance.now() - t.startedAt);
    }
  }
  if (!winnerTask.cached) {
    hooks?.onBranchEnd?.(
      winnerTask.child.key,
      winnerIndex,
      hasInterrupts(winnerValue) ? "interrupted" : "success",
      winnerTime,
      hasInterrupts(winnerValue) ? undefined : winnerValue,
    );
  }

  // Persist the winner index so resume re-runs only this branch.
  if (raceKey !== undefined) {
    parentFrame.locals[raceKey] = winnerIndex;
  }

  const winnerKey = winnerTask.child.key;

  if (hasInterrupts(winnerValue)) {
    // Record interrupt info on the winner branch.
    parentFrame.setInterruptOnBranch(
      winnerKey,
      winnerValue[0].interruptId,
      winnerValue[0].interruptData,
      winnerValue[0].checkpoint,
    );
    // Eagerly propagate LOSER cost — their LLM calls really happened.
    // Winner's cost is deferred to resume (see `runRaceResume`).
    const losers: BranchState[] = [];
    for (let i = 0; i < tasks.length; i++) {
      if (i === winnerIndex) continue;
      losers.push(tasks[i].branch);
    }
    hooks?.propagateLoserCost?.(losers, opts.parentStack);
    // Bank the winner's working time before the stamp (dormant clones
    // must not accrue or trip during the human wait). Losers' time is
    // dropped with their branches — a loser cannot have outworked the
    // winner's wall window, so the eventual max-charge from the winner
    // alone bounds the region correctly. Parent stays paused.
    tasks.forEach((t) => pauseBranchTimeGuards(t.branch.stack));
    // Drop loser branches before stamping — losers must not survive into
    // the serialized checkpoint.
    for (let i = 0; i < tasks.length; i++) {
      if (i === winnerIndex) continue;
      parentFrame.deleteBranch(tasks[i].child.key);
    }
    stampSharedCheckpoint(opts, winnerValue);
    return { kind: "interrupts", interrupts: winnerValue };
  }

  // Winner produced a value. Cache it, propagate cost from all branches
  // (winner + losers — their work counted), then drop losers.
  parentFrame.setResultOnBranch(winnerKey, winnerValue as any);
  // For race-success-first-time we ALSO bill losers right here (their LLM
  // calls already happened). The caller's `propagateLoserCost` hook covers
  // them; the winner's cost is propagated separately via
  // `propagateWinnerCost`. Today's `runRace` happens to call a single
  // `propagateBranchCost([winner, ...losers])` for this case; we keep the
  // asymmetric pair to preserve the resume-time semantics.
  const losers: BranchState[] = [];
  for (let i = 0; i < tasks.length; i++) {
    if (i === winnerIndex) continue;
    losers.push(tasks[i].branch);
  }
  hooks?.propagateLoserCost?.(losers, opts.parentStack);
  hooks?.propagateWinnerCost?.(winnerTask.branch, opts.parentStack);
  // Bank every branch's clock BEFORE reading it for the charge — the
  // aborted losers' invokes may not have settled yet (their
  // startInvoke finally fires later), and the charge should read
  // banked values, not live in-flight windows. Mirrors the
  // interrupt-stamp path above; the later finally-pause is a no-op.
  tasks.forEach((t) => pauseBranchTimeGuards(t.branch.stack));
  chargeAndResumeParentTimeGuards(
    opts.parentStack,
    tasks.map((task) => task.branch.stack),
    "max",
  );
  for (let i = 0; i < tasks.length; i++) {
    if (i === winnerIndex) continue;
    parentFrame.deleteBranch(tasks[i].child.key);
  }
  return { kind: "values", values: [winnerValue as T] };
}

/** Mode "race" resume path: only re-run the recorded winner. */
async function runRaceResume<T>(
  opts: RunBatchOpts<T>,
  winnerIndex: number,
): Promise<RunBatchResult<T>> {
  const { ctx, parentStack, parentFrame, children, hooks } = opts;
  const child = children[winnerIndex];
  if (!child) {
    throw new Error(
      `runBatch race resume: persisted winner index ${winnerIndex} is out of range (children.length=${children.length}).`,
    );
  }
  const branch = parentFrame.getBranch(child.key);
  if (!branch) {
    throw new Error(
      `runBatch race resume: winner branch ${JSON.stringify(
        child.key,
      )} (index ${winnerIndex}) is missing — state may be corrupted.`,
    );
  }

  // Cached winner — return cached result. Cost was already propagated
  // when the winner first completed; don't double-bill on this defensive
  // path. (Matches today's resumeRaceWinner cached-branch behavior.)
  // Same for time: resume the parent clock without charging.
  if (branch.result !== undefined) {
    chargeAndResumeParentTimeGuards(parentStack, [], "max");
    return { kind: "values", values: [branch.result.result as T] };
  }

  // Rehydrate inherited (parent-owned) guard references onto the
  // resumed winner's stack before composing the abort signal — same
  // discipline as startInvoke. Idempotent via branch.guardsRehydrated;
  // safe to call here even if startInvoke already handled it (e.g.
  // re-entry without serialize in between).
  rehydrateInheritedGuards(branch, parentStack, child.key);

  // Compose the resumed winner's abort signal with the current parent
  // stack's signal so an outer abort (e.g. a surrounding race that
  // cancels this branch) propagates into the resumed work. Uses the
  // same helper as `startInvoke` so the composition rule lives in one
  // place.
  const signal = composeBranchAbortSignal(branch, parentStack);

  // Arm the resumed winner's time clones (adopted or re-cloned by the
  // rehydrate above) — same reasoning as startInvoke's arming.
  branch.stack.guards.forEach((g) => g.resume(branch.stack));

  // The caller's own span stack. Inside a fork branch that is the branch's
  // stack, so a nested branch's spans sit under the nested fork's span. The
  // client's own stack is the root one, which every branch shares.
  const parentSpanStack = opts.run.log.snapshotStack();
  const startedAt = performance.now();
  hooks?.onBranchStart?.(child.key, winnerIndex);
  let value: T | Interrupt[];
  try {
    const shareGlobals = opts.shareGlobals ?? false;
    const shareThreads = child.shareThreads ?? opts.shareThreads ?? false;
    value = await ctx.statelogClient.runInBranchContext(parentSpanStack, (spans) =>
      runInBranchAlsFrame(
        opts.run,
        { frame: parentFrame, stack: parentStack },
        branch,
        shareGlobals,
        shareThreads,
        undefined,
        spans,
        (branchRun) => {
          return child.invoke(branchRun, branch.stack, signal);
        },
      ),
    );
  } catch (err) {
    hooks?.onBranchEnd?.(child.key, winnerIndex, "failure", performance.now() - startedAt);
    pauseBranchTimeGuards(branch.stack);
    chargeAndResumeParentTimeGuards(parentStack, [branch.stack], "max");
    throw err;
  }

  if (isAborted(value)) {
    // An aborted branch fulfilled with a value (its compiled frames
    // convert aborts to AbortedResults). At the fork boundary that value
    // becomes a rejection again — see the note in startInvoke.
    hooks?.onBranchEnd?.(child.key, winnerIndex, "failure", performance.now() - startedAt);
    pauseBranchTimeGuards(branch.stack);
    chargeAndResumeParentTimeGuards(parentStack, [branch.stack], "max");
    throw value.atForkBoundary(opts.run.log).toError();
  }

  if (hasInterrupts(value)) {
    hooks?.onBranchEnd?.(child.key, winnerIndex, "interrupted", performance.now() - startedAt);
    // Bank the winner's working time before the stamp; parent stays
    // paused across yet another human wait.
    pauseBranchTimeGuards(branch.stack);
    parentFrame.setInterruptOnBranch(
      child.key,
      value[0].interruptId,
      value[0].interruptData,
      value[0].checkpoint,
    );
    stampSharedCheckpoint(opts, value);
    return { kind: "interrupts", interrupts: value };
  }

  hooks?.onBranchEnd?.(child.key, winnerIndex, "success", performance.now() - startedAt, value);
  parentFrame.setResultOnBranch(child.key, value as any);
  hooks?.propagateWinnerCost?.(branch, parentStack);
  pauseBranchTimeGuards(branch.stack);
  chargeAndResumeParentTimeGuards(parentStack, [branch.stack], "max");
  return { kind: "values", values: [value as T] };
}
