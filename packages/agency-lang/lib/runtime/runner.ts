import { withThreadEndHooksEvents } from "./threadEndHooksEvents.js";
import {
  setTagsAt,
  shadow,
  tagsAt,
  type TagRecord,
  type TagSubject,
} from "./state/shadowMetadata.js";
import type { CallTags } from "./agencyFunction.js";
import { nanoid } from "nanoid";
import type { GlobalStore } from "./state/globalStore.js";
import { assertUsable, withChildRun, type Run } from "./asyncContext.js";
import { raiseGuardTripsAtStep } from "./guardTripInterrupt.js";
import { debugStep } from "./debugger.js";
import { AgencyAbort, RunControlSignal, readCause } from "./errors.js";
import { isAborted } from "./abortedResult.js";
import { HaltSignal } from "./haltSignal.js";
import { hasCallbackConsumer, invokeCallbacks, type CallbackMap } from "./hooks.js";
import { checkpointInterrupts, hasInterrupts, type Interrupt } from "./interrupts.js";
import { canStopHere, pauseAtStep, throwIfPauseTaken } from "./pause.js";
import { __pipeBind } from "./result.js";
import { nativeTypeReplacer, nativeTypeReviver } from "./revivers/index.js";
import { makeScrubReplacer, statelogScrubRules } from "./redactForStatelog.js";
import { runBatch } from "./runBatch.js";
import { DecisionCollector } from "./decision/collector.js";
import { repairReopenedThread } from "./threadRepair.js";
import { countCalls } from "./state/calledFrom.js";
import type { SourceLocationOpts } from "./state/checkpointStore.js";
import type { RuntimeContext } from "./state/context.js";
import type { BranchState, State } from "./state/stateStack.js";
import {
  StateStack,
  seedBranchCost as seedBranchCostImpl,
  propagateBranchCost as propagateBranchCostImpl,
} from "./state/stateStack.js";
import type { ThreadStore } from "./state/threadStore.js";
import type { RunHandlerFn } from "./types.js";
import { matchValName } from "../matchVal.js";
import { classifyIterable } from "../utils/iteration.js";
import { resumesWithSaved } from "./resumedValue.js";

/** Options bag for the new `Runner.thread(id, method, opts, callback)`
 *  signature. All fields are optional; emitter passes only the ones
 *  the user supplied via `thread(label: ..., summarize: ..., continue: ..., session: ...) { ... }`. */
export type ThreadStepOpts = {
  label?: string;
  summarize?: boolean;
  /** Slug form (e.g. "t3"). Stripped to raw counter id internally. */
  continueId?: string;
  /** Session name; runtime maps it to a thread id via openSession. */
  session?: string;
  /** When true, the created thread is excluded from `listThreads()`. */
  hidden?: boolean;
};

/** What came of running a part of a statement that calls user code: its value,
 *  or the fact that a call in it stopped the scope. */
type Stoppable<T> = { stopped: true } | { stopped: false; value: T };

/** Strip the leading `t` from a public thread slug to recover the
 *  internal counter-string id. Only strips when the slug matches the
 *  canonical `t<digits>` shape so user-chosen ids that happen to
 *  begin with `t` (e.g. session names like `"telephone"`) are not
 *  silently mangled. */
export function stripSlug(slug: string): string {
  return /^t\d+$/.test(slug) ? slug.slice(1) : slug;
}

/** Cap on the serialized size of a fork-branch value attached to a
 *  `forkBranchEnd` statelog event. Branch results are usually tiny (a
 *  number, a short object) but could be large; bound it so telemetry
 *  can't balloon. */
const FORK_VALUE_CHAR_CAP = 4000;

/** Serialize a fork branch's return value for the `forkBranchEnd` event
 *  WITHOUT ever throwing — telemetry must not break execution. Returns:
 *  - `undefined` when there is no value (non-success outcome, or a value
 *    JSON can't represent, e.g. a function);
 *  - a deep clone for normal small values (so it renders cleanly);
 *  - a truncated string for oversized values;
 *  - `"[unserializable]"` when (de)serialization throws (e.g. a cycle).
 *
 *  The statelog scrub rules run HERE, during the stringify, not only at
 *  post() time. The truncation branch returns a plain string, and post()'s
 *  rules cannot see inside a string, so an oversized redact()ed branch value
 *  would otherwise leak its first FORK_VALUE_CHAR_CAP chars into the event,
 *  and so would a picture. The rules compose with the shared
 *  nativeTypeReplacer (like deepClone) so untagged natives and non-redact
 *  tags still round-trip intact for the small path. `globals` is the tag
 *  store of the run that logs the value: both call sites run at the fork
 *  join and pass the parent's. With none, only the binary rule runs, and
 *  post() still redacts on the un-truncated path. */
export function safeStatelogValue(value: unknown, globals: GlobalStore | undefined): unknown {
  if (value === undefined) return undefined;
  const replacer = makeScrubReplacer(statelogScrubRules(globals), nativeTypeReplacer);
  let json: string | undefined;
  try {
    json = JSON.stringify(value, replacer);
  } catch {
    return "[unserializable]";
  }
  if (json === undefined) return undefined;
  if (json.length > FORK_VALUE_CHAR_CAP) {
    return json.slice(0, FORK_VALUE_CHAR_CAP) + "…[truncated]";
  }
  try {
    return JSON.parse(json, nativeTypeReviver);
  } catch {
    // e.g. a FunctionRef whose registry entry is gone — telemetry must
    // degrade, not throw.
    return "[unserializable]";
  }
}

/**
 * Runner centralizes step execution logic for generated Agency code.
 *
 * Each node/function gets its own Runner wrapping its State frame.
 * The builder assigns explicit step IDs that match the source map paths.
 * The Runner maintains a `path` array that tracks nesting depth —
 * push when entering a nested scope, pop when leaving.
 *
 * Halt propagation: when an interrupt or debug pause occurs, call runner.halt(result).
 * All subsequent step calls become no-ops.
 */
export class Runner {
  halted = false;
  haltResult: any = null;

  private ctx: RuntimeContext<any>;
  private frame: State;
  private path: number[] = [];
  private nodeContext: boolean;
  private state: any;
  private moduleId: string;
  private scopeName: string;
  /** The StateStack this Runner is operating on. When the Runner is running
   * inside a fork/race branch, this is the branch's stack — and reading
   * `stack.abortSignal` lets us notice if the branch has been cancelled
   * (e.g., a race loser whose winner already resolved). */
  private stack?: StateStack;
  /** ThreadStore active for this Runner's scope. Captured into the
   *  per-step AsyncLocalStorage frame so stdlib helpers that read
   *  `getRuntimeContext().threads` (e.g. the std::thread `*Message`
   *  builtins migrated off the context-injected pattern) see the same
   *  ThreadStore the codegen would otherwise have prepended as a
   *  positional arg. Optional so existing call sites (and the runner
   *  unit tests) keep working without passing it. */
  private threads?: ThreadStore;

  constructor(
    ctx: RuntimeContext<any>,
    frame: State,
    opts?: {
      nodeContext?: boolean;
      state?: any;
      moduleId?: string;
      scopeName?: string;
      stack?: StateStack;
      threads?: ThreadStore;
    },
  ) {
    this.ctx = ctx;
    this.frame = frame;
    this.nodeContext = opts?.nodeContext ?? false;
    this.state = opts?.state ?? {};
    this.moduleId = opts?.moduleId ?? "";
    this.scopeName = opts?.scopeName ?? "";
    // Generated code passes the stack and the thread store of the run the
    // scope runs under. A test that builds a Runner with neither gets no
    // guard or abort-signal observation, and its step bodies run under
    // the run they were called with.
    this.stack = opts?.stack;
    this.threads = opts?.threads;
  }

  /** Run `fn` under a child of `run` that carries this Runner's `ctx`,
   *  `stack`, and `threads`, the callsite of the current step, and this
   *  Runner. `run` is the run the step was called under, and it must be the
   *  current one. The child keeps everything else `run` had: its globals,
   *  its tool invocation stack, its decision scope, and its lineage. The
   *  child counts the calls of this step from zero.
   *
   *  A Runner built without a stack or a thread store (some unit tests)
   *  makes no child, and `fn` runs under `run` itself.
   *
   *  A pause taken inside `fn` is thrown again however `fn` ended, in place
   *  of what it returned or threw. */
  private async runInScope<T>(run: Run, fn: (run: Run) => Promise<T>): Promise<T> {
    try {
      return await this.runInChild(run, fn);
    } finally {
      throwIfPauseTaken(this.ctx);
    }
  }

  /** Run part of statement `id` that calls user code: the body of a step, the
   *  condition of an `if`, the list of a `for`. A call that paused inside it
   *  halts this runner and throws `HaltSignal`, which ends here. The caller
   *  has to return when `stopped` is true.
   *
   *  `id` is on the path while `fn` runs. An interrupt raised from TypeScript
   *  saves its answer under that path, so with the id left out, two `if`
   *  statements in a row would share one answer. */
  private async stoppable<T>(
    id: number,
    run: Run,
    fn: (run: Run) => T | Promise<T>,
  ): Promise<Stoppable<T>> {
    this.path.push(id);
    try {
      const value = await this.runInScope(run, async (child) => fn(child));
      // A TypeScript helper can swallow the signal and return a value of its
      // own, which nobody may act on.
      return this.stoppedOnInterrupts ? { stopped: true } : { stopped: false, value };
    } catch (error) {
      if (error instanceof HaltSignal && this.halted) {
        return { stopped: true };
      }
      throw error;
    } finally {
      this.path.pop();
    }
  }

  private async runInChild<T>(run: Run, fn: (run: Run) => Promise<T>): Promise<T> {
    if (!this.stack || !this.threads) {
      return fn(run);
    }
    assertUsable(run, "run a step");
    const stepPath = this.path.join(".");
    try {
      const result = await withChildRun(
        run,
        {
          ctx: this.ctx,
          stack: this.stack,
          threads: this.threads,
          calls: countCalls(this.frame, stepPath),
          callsite: { moduleId: this.moduleId, scopeName: this.scopeName, stepPath },
          runner: this,
        },
        `step ${stepPath} of ${this.scopeName}`,
        fn,
      );
      this.refuseSkippedCalls(run, stepPath);
      return result;
    } catch (error) {
      // A helper that raises an interrupt of its own ends its step this way.
      // It must not pause here while another call of the step waits. A resume
      // has only the answers to the last pause, so the raise and the call
      // would take turns asking, and neither would find its answer.
      if (error instanceof HaltSignal) {
        this.refuseSkippedCall(run, stepPath);
      }
      throw error;
    }
  }

  private refuseSkippedCall(run: Run, stepPath?: string): void {
    if (this.stack && !this.stack.abortSignal?.aborted) {
      this.stack.refuseSkippedCall(this.frame, run.log, stepPath);
    }
  }

  /** Throw when a step or a scope ended on a resume without making the call
   *  it had paused in. With a `stepPath` it looks at the calls of that step,
   *  without one at every call of the scope. Generated code calls it with
   *  none at the end of every body: a resumed loop that ends early skips the
   *  step that had paused, and no step's own check sees that.
   *
   *  A scope that is pausing again, for a debugger stop, has yet to reach the
   *  call, and so has a step in it. The next resume looks again. A cancelled
   *  branch stops where it is, so it may have ended before the call too. */
  refuseSkippedCalls(run: Run, stepPath?: string): void {
    if (!this.stoppedOnInterrupts) {
      this.refuseSkippedCall(run, stepPath);
    }
  }

  /** Whether this runner is driving a graph-node body (vs. a function or
   *  resumable-scope body). TS helpers that need to produce the same halt
   *  payload shape as the codegen `interrupt` templates (`{messages, data}`
   *  in a node body, raw `data` in a function body) read this. Public to
   *  let `agency.interrupt` mirror the codegen branch without exposing
   *  the rest of Runner internals. */
  get isNodeContext(): boolean {
    return this.nodeContext;
  }

  // ── Path and counter management ──

  /** The current step path as a string, e.g. "1.0.2" */
  key(): string {
    return this.path.join(".");
  }

  /** Return checkpoint metadata for the current step. */
  getCheckpointInfo(): SourceLocationOpts {
    return {
      moduleId: this.moduleId,
      scopeName: this.scopeName,
      stepPath: this.path.join("."),
    };
  }

  private getCounter(): number {
    if (this.path.length === 0) return this.frame.step;
    return this.frame.locals[`__substep_${this.key()}`] ?? 0;
  }

  private setCounter(val: number): void {
    if (this.path.length === 0) this.frame.step = val;
    else this.frame.locals[`__substep_${this.key()}`] = val;
  }

  /** Move past statement `id`, which has completed. A statement the run
   *  could not stop at does not count as getting back to where a resume
   *  stopped: a handler or a callback can run on the way there. */
  private completeStatement(id: number, run: Run): void {
    this.setCounter(id + 1);
    if (this.stack && canStopHere(run, this.stack)) {
      this.stack.noteStatementCompleted();
    }
  }

  // ── Halt ──

  /** Stop this runner: every later step is skipped. A halt never pauses a
   *  time guard, because every `return` halts, and a callback's function
   *  can return just before the runtime waits on a model, with no step
   *  after it to restart the clock. See "Time limits and stops" in
   *  docs/dev/runtime/interrupts.md. */
  halt(result: any): void {
    this.halted = true;
    this.haltResult = result;
    this.frame.paused = this.isPaused();
  }

  /** Stop this runner on the interrupts of a call that paused. A node's
   *  result carries its threads beside the interrupts. */
  haltOnInterrupts(interrupts: Interrupt[], threads: ThreadStore): void {
    this.halt(this.nodeContext ? { messages: threads, data: interrupts } : interrupts);
  }

  /** Whether the scope has stopped on interrupts, and not on a result. */
  get stoppedOnInterrupts(): boolean {
    return this.halted && this.isPaused();
  }

  private isPaused(): boolean {
    return hasInterrupts(this.nodeContext ? this.haltResult?.data : this.haltResult);
  }

  /** Throw a pause that has already been taken, so that no step starts after
   *  it. Then resume any paused guards on the active stack. Idempotent — a
   *  guard already in "running" state no-ops. Called at the top of
   *  every step-equivalent entry point (step, hook, pipe, thread,
   *  fork, debugger). After a pause (an input() wait, a fork), the
   *  first step entry re-arms TimeGuards' timers; subsequent entries
   *  within the same active window are no-ops. Also rebuilds
   *  non-serialized runtime state (AbortController, abortSignal
   *  composition) after deserialization. */
  private beforeStep(): void {
    throwIfPauseTaken(this.ctx);
    this.stack?.guards.forEach((g) => g.resume(this.stack!));
  }

  // ── Loop control ──

  private _break = false;
  private _continue = false;

  /** Pending match-expression exit: the matchId whose owning ifElse will clear
   *  this. Mirrors _break/_continue unwind. NEVER serialized (transient unwind
   *  state; interrupts cannot fire while skipping). Must never be set from a
   *  parallel/fork child — the lowering forbids returns across concurrency
   *  boundaries; this scalar would race. */
  private _matchExit: number | null = null;

  /** Signal the current loop to break after this iteration */
  breakLoop(): void {
    this._break = true;
  }

  /** Signal the current loop to continue to the next iteration */
  continueLoop(): void {
    this._continue = true;
  }

  /** Yield `value` from a match arm: store it as the match result and skip
   *  everything until the owning ifElse (matchId) consumes the flag. */
  exitMatch(matchId: number, value: unknown, tags?: TagRecord): void {
    this.frame.locals[matchValName(matchId)] = value;
    if (shadow.on) {
      // With no tags this clears what an earlier pass through the match left.
      setTagsAt(this.frame.locals, matchValName(matchId), tags);
    }
    this._matchExit = matchId;
  }

  /** Check if execution should skip (halted, breaking, or continuing).
   *  Also halts if the runner's branch stack has been aborted — but
   *  if any guard's `check()` reports a trip, throw the structured
   *  GuardExceededError instead of silently halting. That lets the
   *  stdlib `guard` function's `try block()` convert it to a Failure
   *  with maxTime/actualTime (or maxCost/actualCost). Race-loser
   *  branch cancels (no guard tripped) still halt silently.
   *
   *  Three-way decision when `abortSignal.aborted`:
   *   1. Some guard.check() returns an error → throw it (first trip
   *      reaches user code via stdlib `guard`'s `try`).
   *   2. No guard returns an error but some guard.isTripped() → the
   *      abort came from a guard whose trip is already consumed
   *      (caught by `try`). The popGuard cleanup steps still need to
   *      run, so don't halt; fall through.
   *   3. No guard returns an error and none isTripped() → external
   *      abort (race-loser branch cancel). Halt silently as before. */
  private shouldSkip(): boolean {
    if (this.stack?.abortSignal?.aborted && !this.halted) {
      // If the abort carries a guard trip that was ALREADY delivered via
      // the leaf-op path (an in-flight sleep/fetch aborted, then __tryCall
      // converted it to a Failure), the trip is handled. Do NOT re-throw
      // it here — this `shouldSkip` may be gating the guard's own
      // `_popGuard` cleanup step, and throwing would surface an unhandled
      // GuardExceededError for a trip the user already saw as a Failure.
      // Fall through so cleanup runs. See the abort-taxonomy spec.
      const cause = readCause(this.stack.abortSignal);
      if (cause?.kind === "guardTrip" && cause.delivered) {
        return this.halted || this._break || this._continue || this._matchExit !== null;
      }
      // THE shared trip walk (innermost-first, suspension-aware) — the
      // same one enforceGuards throws from. Routing through it matters:
      // a private loop here would call check() directly and miss the
      // stack's suspendedGuardIds consult, letting a suspended
      // over-budget CostGuard throw its trip out of the handler that
      // suspended it whenever the abort signal is live.
      const err = this.stack.detectTrippedGuard();
      if (err) throw err;
      const guardOwnsAbort = this.stack.guards.some((g) => g.isTripped());
      if (!guardOwnsAbort) {
        this.halt(undefined);
      }
    }
    return this.halted || this._break || this._continue || this._matchExit !== null;
  }

  /** Step-boundary guard-trip raise (resumable-guards PR 3). The fast
   *  path is one sync array scan; the raise machinery only engages when
   *  an unsuspended guard is over budget and armed. For a root budget it
   *  throws and asks nobody. NOT
   *  skipped inside tool-call windows (unlike the debugger hook): a
   *  trip mid-tool rides the same in-tool interrupt path as an input()
   *  inside a tool, and on approve the tool continues where it paused
   *  and its result reaches the thread normally — there is never a
   *  dangling tool_use, because the tool call completes on resume. */
  private async maybeRaiseGuardTrip(id: number, run: Run): Promise<boolean> {
    if (!this.stack) return false;
    if (this.stack.firstRaisableTrip() === null) return false;
    return raiseGuardTripsAtStep({
      frame: this.frame,
      run,
      ctx: this.ctx,
      stack: this.stack,
      location: {
        moduleId: this.moduleId,
        scopeName: this.scopeName,
        stepPath: this.stepPath(id),
      },
      isNodeContext: this.isNodeContext,
      threads: run.threads,
      halt: (payload: unknown) => this.halt(payload),
    });
  }

  /** Cancel wins over a pause; otherwise honour a pending pause request at
   *  this step. The flag stays set, and the next step that can take it
   *  does, when this step is:
   *  - one the run cannot stop at (`canStopHere`);
   *  - on the way back to where the program stopped, on a resume
   *    (`StateStack.isReentering`);
   *  - in a call that its caller's step made after another call. A resume
   *    runs that step again and would make the first call a second time, so
   *    it refuses. A raise asks the same question before a person sees it;
   *  - on a branch stack (a tool call, fork, or parallel block). Interrupts
   *    from a branch are re-stamped against the parent stack where the
   *    branches join, after the join saves branch threads and globals. A
   *    thrown pause skips that join, so its checkpoint could not resume.
   *  See pauseAtStep for what a pause does. */
  private async pauseIfRequested(id: number, run: Run): Promise<void> {
    if (!this.ctx.pauseRequested) {
      return;
    }
    this.ctx.throwIfCancelled();
    const stack = this.stack;
    if (!stack || stack !== this.ctx.stateStack || this.ctx.isInsideToolCall()) {
      return;
    }
    if (!canStopHere(run, stack) || stack.isReentering()) {
      return;
    }
    if (stack.whyPauseCannotResume(this.frame) !== null) {
      return;
    }
    await pauseAtStep({
      ctx: this.ctx,
      log: run.log,
      stack,
      location: {
        moduleId: this.moduleId,
        scopeName: this.scopeName,
        stepPath: this.stepPath(id),
      },
    });
  }

  // ── Debug hook ──

  /**
   * Fires the debug/trace hook for a step. Returns truthy if the debugger
   * wants to pause (in which case the caller should halt).
   *
   * Uses a flag in frame.locals to avoid re-triggering on resume:
   * - First entry: no flag → set flag → fire hook → run code
   * - Resume: flag exists → skip hook → run code
   *
   * The flag stays set for as long as the step runs, whether or not the
   * hook halted, and the step clears it once its body completes. So a
   * checkpoint taken while the body is running, by a nested interrupt or
   * by a rolling checkpoint inside a called function or a tool, always
   * carries the flag in this frame, and a resume or a rewind from that
   * checkpoint passes through this statement without stopping at it.
   * Clearing the flag before the body, when the hook did not halt, would
   * make a rewind into a tool reached under `continue` stop at the `llm()`
   * line instead of at the chosen step.
   */
  private async maybeDebugHook(
    id: number,
    run: Run,
    label: string | null = null,
    isUserAdded: boolean = false,
  ): Promise<boolean> {
    if (!this.recordsStepCheckpoints()) return false;
    // The same rule as pauseIfRequested. A tool call is ordinary stepped
    // code on a branch stack, and a tool called from a handler body still
    // does not stop: runBatch copies the handler mark into every branch it
    // starts.
    const stack = this.stack;
    if (stack === undefined || !canStopHere(run, stack)) {
      return false;
    }

    // The statement at the counter the frame was restored with is being
    // re-entered on a resume from an interrupt, with its call in progress
    // in the frame above or its interrupt's answer waiting; the resume
    // starts it again rather than stopping before it. A frame that stopped
    // at a debug step keeps its flag (below), but a frame restored from a
    // checkpoint taken with no debugger has none; a debugger attached
    // between two legs would otherwise stop here, and the resume from that
    // stop would desync. A rewind marks nothing, so it lands on its
    // statement as before.
    const counterKey = this.path.length === 0 ? "" : this.key();
    if (this.frame.takeRestoredCounter(counterKey) === id) {
      // Flagged as a stop would be, so a checkpoint taken while the
      // statement's call runs carries the flag and a rewind to it passes
      // through here as well.
      this.frame.locals[this.debugFlagKey(id)] = true;
      return false;
    }

    // On resume after a debug pause, skip the hook. The step clears the
    // flag once its body completes.
    if (this.frame.locals[this.debugFlagKey(id)]) {
      //console.log(`[Runner] Resuming past debug hook at step ${stepPath}, skipping hook. node context: ${this.nodeContext}. locals: ${JSON.stringify(this.frame.locals)}`);
      return false;
    }

    // Set the flag before calling debugStep so the checkpoint captures it.
    this.frame.locals[this.debugFlagKey(id)] = true;

    const dbg = await debugStep(
      run,
      {
        moduleId: this.moduleId,
        scopeName: this.scopeName,
        stepPath: this.stepPath(id),
        label,
        nodeContext: this.nodeContext,
        isUserAdded,
      },
      stack,
    );

    if (dbg) {
      if (this.nodeContext) {
        // Wrap in { messages, data } to match node return format.
        // this.frame.threads is the live ThreadStore set by setupNode.
        this.halt({ messages: this.frame.threads, data: dbg });
      } else {
        // Function context: halt with the `Interrupt[]` itself, the shape
        // every generated call site passes up and `hasInterrupts` in the
        // tool loop recognizes, so a stop inside a tool travels the path a
        // tool's own interrupt travels.
        this.halt(dbg);
      }
      return true;
    }

    return false;
  }

  /** Clean up the debug flag for a step after it completes without halting. */
  private clearDebugFlag(id: number): void {
    if (!this.recordsStepCheckpoints()) {
      return;
    }
    delete this.frame.locals[this.debugFlagKey(id)];
  }

  /** Whether this step should build a checkpoint: the debugger wants one, a
   *  trace sink wants one, or a host or Agency callback registered for
   *  `onCheckpoint` wants one. `debugHook` and `clearDebugFlag` must agree,
   *  so both read this. The debugger counts on every stack; the trace and
   *  `onCheckpoint` reasons apply only on the top-level stack, because
   *  `debugStep` records neither for a branch (see its comment). */
  private recordsStepCheckpoints(): boolean {
    if (this.ctx.hasDebugger()) return true;
    if (this.stack === undefined || this.stack !== this.ctx.stateStack) return false;
    return this.ctx.hasTraceWriter() || hasCallbackConsumer(this.ctx, "onCheckpoint", this.stack);
  }

  private stepPath(id: number): string {
    return this.path.length === 0 ? `${id}` : `${this.key()}.${id}`;
  }

  private debugFlagKey(id: number): string {
    return `__dbg_${this.stepPath(id)}`;
  }

  // ── Per-branch cost/token tracking helpers ──

  /** Seed branch.stack.localCost / localTokens from the parent stack
   *  unless they're already populated (e.g., restored from a checkpoint
   *  on resume). Idempotent.
   *
   *  Also records `seedCost` / `seedTokens` — the IMMUTABLE baseline used
   *  later by propagateBranchCost to compute this branch's delta. Storing
   *  the baseline on the branch (rather than re-reading the parent at
   *  join time) means the delta survives the parent being mutated in the
   *  meantime — e.g. race losers propagating their spend into the parent
   *  before the winner resumes. See docs/superpowers/specs/2026-05-20-
   *  thread-builtins-and-stdlib-design.md. */
  private seedBranchCost(branchStack: StateStack, parentStack: StateStack): void {
    // Shared with PromptRunner's tool-dispatch batches (see stateStack.ts).
    seedBranchCostImpl(branchStack, parentStack);
  }

  /** Propagate cost/token deltas from a set of branches back to the
   *  outer stack. Delta = branch.localCost - branch.seedCost (the baseline
   *  captured when the branch was seeded). Using the per-branch seed
   *  rather than the parent's current totals is what makes the math
   *  correct when sibling branches have already propagated their spend
   *  into the parent (race losers → parent before winner resumes).
   *  Caller invokes this BEFORE popBranches() or deleteBranch —
   *  otherwise the branch stacks are gone. */
  private propagateBranchCost(branches: BranchState[], parentStack: StateStack): void {
    // Shared with PromptRunner's tool-dispatch batches (see stateStack.ts).
    propagateBranchCostImpl(branches, parentStack);
  }

  // ── Core step method ──

  async step(
    id: number,
    run: Run,
    callback: (runner: Runner, run: Run) => Promise<void>,
  ): Promise<void> {
    this.beforeStep();
    // Guard-trip raise BEFORE shouldSkip: shouldSkip's guard walk both
    // CONSUMES a time trip's one-shot check latch and THROWS it — the
    // non-resumable path. Raising here first turns a detectable trip
    // into a question; approve re-arms and the step proceeds, reject
    // throws exactly what shouldSkip would have thrown, and an
    // unanswered trip halts with a checkpoint at THIS step. On the resume
    // the answer is applied at the first step of the frame that paused,
    // not at this step: the resume does not look for the trip until that
    // frame is claimed (StateStack.tripWaitsForPausedFrame). Every frame
    // has its own saved draft and the guard's block has its own frame, so
    // any step of the paused frame is inside the block.
    if (await this.maybeRaiseGuardTrip(id, run)) return;
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) return;

    if (await this.maybeDebugHook(id, run)) return;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    await this.stoppable(id, run, (stepRun) => callback(this, stepRun));

    if (this.halted) return;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
  }

  // ── Specialized: hook ──

  /**
   * Fire a codegen-emitted callback hook (onFunctionStart, onNodeStart,
   * onNodeEnd, onEmit) as a substep-counter-idempotent step. Unlike
   * `runner.step`, this does NOT call `maybeDebugHook` — codegen-emitted
   * hook sites have no user-visible source line, so pausing on them
   * would surprise the user (single-step would land on an internal hook
   * with no current line).
   *
   * Callback bodies cannot raise interrupts (statically forbidden by the
   * typechecker — see `checkCallbackBodyInterrupts`), so `bodyFn` is
   * fire-and-forget. The substep counter advances after `bodyFn`
   * resolves so resume re-entries (after a deeper interrupt or debug
   * pause) skip the hook instead of re-firing it.
   *
   * A function's step 0 also stores and checks its `!` parameters before
   * firing onFunctionStart (see `__checkParams`). The skip on re-entry
   * keeps a `@validate` function from running again on a resume. A
   * validator that raises an interrupt there fails the check; it does not
   * pause.
   */
  async hook(id: number, run: Run, bodyFn: (run: Run) => Promise<void>): Promise<void> {
    this.beforeStep();
    // Same raise point as step() — hook is the step-equivalent that
    // loop-body statements and function-start hooks execute through, so
    // a time trip during a tight loop is detected here.
    if (await this.maybeRaiseGuardTrip(id, run)) return;
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) return;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    this.path.push(id);
    try {
      await this.runInScope(run, (stepRun) => bodyFn(stepRun));
    } finally {
      this.path.pop();
    }

    if (this.halted) return;
    this.completeStatement(id, run);
  }

  async debugger(id: number, run: Run, label: string): Promise<void> {
    this.beforeStep();
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) return;
    if (await this.maybeDebugHook(id, run, label, true)) return;

    if (this.halted) return;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
  }

  // ── Specialized: pipe ──

  async pipe(
    id: number,
    run: Run,
    input: any,
    // `tags` goes into the descriptor of the stage's call: the tags of the
    // piped value on the way in, and of the returned value on the way out.
    fn: (value: any, run: Run, tags: CallTags | undefined) => any,
    // Where the result is assigned. It is a new value, so the tags an
    // earlier value left there are cleared when the stage has run.
    target?: TagSubject,
  ): Promise<any> {
    this.beforeStep();
    if (this.shouldSkip()) return input;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id)
      return this.frame.locals[`__pipe_result_${this.stepPath(id)}`] ?? input;

    if (await this.maybeDebugHook(id, run)) return input;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    // The piped value is the `value` field of a success, or `input` itself,
    // which was held in a variable the pipe cannot name and has no tags.
    const tags: CallTags | undefined = shadow.on ? { args: [tagsAt(input, "value")] } : undefined;
    const stage = await this.stoppable(id, run, (stepRun) =>
      __pipeBind(input, (value: any) => fn(value, stepRun, tags), tags),
    );
    if (stage.stopped) return input;
    const result = stage.value;
    if (shadow.on && target !== undefined) {
      setTagsAt(target[0], target[1], undefined);
    }
    this.frame.locals[`__pipe_result_${this.stepPath(id)}`] = result;

    if (hasInterrupts(result)) {
      if (this.nodeContext) {
        this.halt({ ...this.state, data: result });
      } else {
        this.halt(result);
      }
      return result;
    }

    this.clearDebugFlag(id);
    this.completeStatement(id, run);
    return result;
  }

  // ── Specialized: thread ──

  async thread(
    id: number,
    run: Run,
    method: "create" | "createSubthread",
    // Codegen emits opts as a thunk (`async () => (<opts>)`) so its value
    // expressions are evaluated ONLY after the halt/skip guards below. If a
    // preceding `return` halted the runner, the steps that assign the locals
    // those expressions reference are skipped, so evaluating them eagerly here
    // would dereference an unset local and throw. Evaluating lazily lets the
    // early return win. A bare object is still accepted for direct runtime
    // callers (tests); only a function means "thunk".
    optsArg: ThreadStepOpts | ((run: Run) => ThreadStepOpts | Promise<ThreadStepOpts>),
    callback: (runner: Runner, run: Run) => Promise<void>,
  ): Promise<void> {
    // Single canonical signature; `prettyPrint.ts` always emits an
    // opts object (possibly empty) so there is no dual-form path to
    // support. Test harnesses pass `{}` explicitly when they don't
    // need named-args behaviour.
    this.beforeStep();
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) return;

    if (await this.maybeDebugHook(id, run)) return;

    const evaluated = await this.stoppable(id, run, (stepRun) =>
      typeof optsArg === "function" ? optsArg(stepRun) : optsArg,
    );
    if (evaluated.stopped) return;
    const opts = evaluated.value;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    // Post-ALS migration the ThreadStore is captured on `this.threads`
    // (seeded by the constructor from explicit opts or the active
    // ALS frame). Generated `runner.thread(...)` call sites no longer
    // need to pass it explicitly. Throw a clear error if absent — that
    // only happens when a Runner is constructed in a test harness
    // without `threads:` and outside any ALS frame.
    const threads = this.threads;
    if (!threads) {
      throw new Error(
        "Runner.thread() called without a ThreadStore available. " +
          "Construct the Runner with { threads } or wrap the call in " +
          "agencyStore.run({ ctx, stack, threads }, fn).",
      );
    }

    // Guard thread creation/resumption so it only happens once. On
    // resume from a debug pause inside the callback, the entire
    // thread() method re-executes (the step counter only advances
    // after the callback completes). Without this guard, the side
    // effect (create/resumeExisting/openSession) would run again on
    // every resume, corrupting the registry.
    const threadKey = `__thread_${this.stepPath(id)}`;
    const resumptionKey = `__thread_resumed_${this.stepPath(id)}`;
    let tid: string;
    let isResumption = false;
    if (this.frame.locals[threadKey] !== undefined) {
      tid = this.frame.locals[threadKey];
      isResumption = this.frame.locals[resumptionKey] === true;
    } else {
      // Resolve the entry mode: continueId > session > default
      // create/createSubthread. continue + session are mutually
      // exclusive (rejected at parse time, but defended again here).
      if (opts.continueId !== undefined && opts.session !== undefined) {
        throw new Error(
          "thread() received both `continue` and `session` options; " +
            "they are mutually exclusive.",
        );
      }
      // Bundle the brand-new-create-path metadata so create() /
      // openSession() can apply it to the MessageThread AND forward
      // it to the threadCreated statelog event in one shot. Resumes
      // (continueId / existing session) bypass this — both are
      // decided at first-create time, not on every re-entry.
      const createMeta = {
        label: opts.label ?? null,
        hidden: opts.hidden === true,
      };
      if (opts.continueId !== undefined) {
        const rawId = stripSlug(opts.continueId);
        threads.resumeExisting(rawId);
        tid = rawId;
        isResumption = true;
      } else if (opts.session !== undefined && opts.session !== "") {
        // An empty session name means "no session": agents take a
        // `session: string = ""` parameter and pass it straight through, so
        // the default must yield a fresh isolated thread, not a real session
        // literally named "" that every such caller would share.
        const { id: openedId, existed } = threads.openSession(opts.session, createMeta);
        tid = openedId;
        isResumption = existed;
      } else if (method === "createSubthread") {
        tid = threads.createSubthread(createMeta);
      } else {
        tid = threads.create(createMeta);
      }
      if (isResumption) {
        // Reopened threads are repaired before new work lands; a
        // checkpoint resume never reaches this branch (the frame-locals
        // guard above skips the whole open side effect). The full safety
        // argument lives on repairReopenedThread.
        //
        // The createSubthread branch below needs no repair even though it
        // clones the parent's messages: a dangling tail only ever exists
        // on a thread whose turn parked and bailed out of the whole run,
        // so no code is left executing that could take a subthread off it
        // — and a later run must reopen the parent (through this branch)
        // before it can be active again.
        repairReopenedThread(threads.get(tid), run.log, tid);
      }
      this.frame.locals[threadKey] = tid;
      this.frame.locals[resumptionKey] = isResumption;
    }
    // For `continueId` / `session`, openSession / resumeExisting
    // already push the active stack. Avoid a double-push.
    const alreadyActive = threads.activeId() === tid;
    if (!alreadyActive) {
      threads.pushActive(tid);
    }

    // Fire onThreadStart. Slug the id for the public payload.
    const slug = `t${tid}`;
    const threadType: "thread" | "subthread" =
      method === "createSubthread" ? "subthread" : "thread";
    // Prefer the persisted label on the MessageThread so resumed
    // threads (continue/session) emit the original label even when
    // the resumption call site omits it. Fall back to opts.label
    // for fresh threads where MessageThread.label is still null.
    const startedThread = threads.get(tid);
    const parentRaw = startedThread?.parentId ?? undefined;
    const startedLabel = startedThread?.label ?? opts.label;
    await invokeCallbacks(run, {
      name: "onThreadStart",
      data: {
        threadId: slug,
        threadType: parentRaw ? "subthread" : threadType,
        parentThreadId: parentRaw ? `t${parentRaw}` : undefined,
        label: startedLabel ?? undefined,
        isResumption,
      },
    });

    this.path.push(id);
    let bodyError: unknown;
    try {
      await this.runInScope(run, (stepRun) => callback(this, stepRun));
    } catch (error) {
      bodyError = error;
      throw error;
    } finally {
      this.path.pop();
      // Snapshot messages BEFORE popping the active stack so the
      // onThreadEnd payload sees the just-closed thread's final
      // message list. Use the active id (which is `tid`) to look it
      // up regardless of double-push avoidance.
      const closingThread = threads.get(tid);
      const messagesSnapshot = closingThread ? closingThread.messages.map((m) => m.toJSON()) : [];
      // Always pop one entry: when we pushed above, this balances
      // that push; when openSession/resumeExisting pushed (so we
      // didn't double-push), this pops the resumed entry the user
      // is "closing".
      threads.popActive();
      // A block that pauses, or that a restore leaves, has not ended. It
      // fires onThreadEnd when it ends after the resume. We fire from
      // `finally` so exceptions thrown inside the body still record a
      // close event.
      if (!this.isPaused() && !(bodyError instanceof RunControlSignal)) {
        await this.fireThreadEnd(run, bodyError, {
          threadId: slug,
          // Prefer persisted label so resumed threads emit the
          // original label even when the resumption call site
          // omits it (mirrors onThreadStart above).
          label: closingThread?.label ?? opts.label ?? undefined,
          eagerSummarize: opts.summarize === true,
          messages: messagesSnapshot,
        });
      }
    }

    if (this.halted) return;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
  }

  /** Fire the `onThreadEnd` callbacks of a thread block that has ended.
   *
   *  A guard trip or a cancel in a callback stops this function, as it does
   *  after any other hook. If the block's body was stopped by an abort too,
   *  the outermost of the two goes on. Any other error is logged. */
  private async fireThreadEnd(
    run: Run,
    bodyError: unknown,
    data: CallbackMap["onThreadEnd"],
  ): Promise<void> {
    try {
      await withThreadEndHooksEvents(
        run.log,
        {
          threadId: data.threadId,
          eagerSummarize: data.eagerSummarize,
          messageCount: data.messages.length,
        },
        () => invokeCallbacks(run, { name: "onThreadEnd", data }),
      );
    } catch (error) {
      if (error instanceof RunControlSignal) throw error;
      if (error instanceof AgencyAbort) {
        this.stopWithAbort(run, bodyError, error);
        return;
      }
      // `fireWithGuard` already logs JS errors, so this is an unexpected
      // throw from the dispatcher itself. Optional chaining: older test
      // contexts may construct a statelogClient without this method.
      run.log?.threadEndHookError?.({
        threadId: data.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Stop with `abort`, raised while the body was ending, unless the body
   *  was stopped by an abort that reaches further out. A body stops with an
   *  abort in two ways: it halts with an AbortedResult, or it throws. */
  private stopWithAbort(run: Run, bodyError: unknown, abort: AgencyAbort): void {
    if (isAborted(this.haltResult)) {
      this.haltResult = this.haltResult.orOuter(run.stack, abort.agencyCause);
      return;
    }
    const bodyCause = readCause(bodyError);
    if (
      bodyCause !== undefined &&
      run.stack.outermostAbort(bodyCause, abort.agencyCause) === bodyCause
    ) {
      return;
    }
    throw abort;
  }

  // ── Specialized: handle ──

  async handle(
    id: number,
    run: Run,
    handlerFn: RunHandlerFn,
    callback: (runner: Runner, run: Run) => Promise<void>,
  ): Promise<void> {
    throwIfPauseTaken(this.ctx);
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    // A COMPLETED handle block returns here, before pushHandler — its
    // scope is over and its handler stays gone on replay. This line is
    // also why the guard-set memo below cannot be keyed by counting
    // registrations: replay skips completed registrations, so a counter
    // counts different events than the original run did. Keys must be
    // POSITION (stepPath, here) or content — never an event count.
    if (this.getCounter() > id) return;

    if (await this.maybeDebugHook(id, run)) return;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    // Which guards were live when this handler registered? Decides the
    // handler's budget scoping (HandlerEntry.liveGuardIds). Memoized
    // FIRST-WRITE-WINS in the registering frame's locals: on resume,
    // stack.guards is restored from JSON BEFORE this replayed
    // registration runs, so a fresh capture here would see guards that
    // did not exist at the original registration — including a guard
    // whose trip this handler is supposed to adjudicate. The memo makes
    // the original capture the durable one. Keyed by stepPath (position)
    // per the note above; stored per-frame so recursive activations of
    // the same handle block each get their own entry; DELETED on pop so
    // a loop's next iteration (same stepPath, new guards) writes fresh.
    const memoKey = `__handlerGuards_${this.stepPath(id)}`;
    let liveGuardIds = this.frame.locals[memoKey] as string[] | undefined;
    if (liveGuardIds === undefined) {
      liveGuardIds = this.stack ? this.stack.guards.map((g) => g.guardId) : [];
      this.frame.locals[memoKey] = liveGuardIds;
    }

    // Recorded so a sibling fork arm's raise never reaches this handler
    // (HandlerEntry.stack). A runner with no stack cannot say where its
    // handler applies, and a handler that applies everywhere is reserved
    // for the two registrations with no runner at all (the `--policy`
    // handler and the global-init wrapper), so refuse rather than widen.
    if (this.stack === undefined) {
      throw new Error(
        "Runner.handle needs the runner's StateStack to record where the handler applies. Pass `stack` when constructing the Runner.",
      );
    }
    const entry = this.ctx.pushRunHandler(handlerFn, liveGuardIds, this.stack);
    this.path.push(id);
    try {
      await this.runInScope(run, (stepRun) => callback(this, stepRun));
    } finally {
      this.path.pop();
      // This block's own entry: a sibling fork arm may have pushed a newer
      // one that is still live (RuntimeContext.removeHandler).
      this.ctx.removeHandler(entry);
      delete this.frame.locals[memoKey];
    }

    if (this.halted) return;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
  }

  // ── Specialized: ifElse ──

  async ifElse(
    id: number,
    run: Run,
    branches: {
      condition: (run: Run) => boolean | Promise<boolean>;
      body: (runner: Runner, run: Run) => Promise<void>;
    }[],
    elseBranch?: (runner: Runner, run: Run) => Promise<void>,
    // When this ifElse is the lowered form of a match expression, `matchId`
    // is the id it OWNS: a pending `_matchExit === matchId` unwind is consumed
    // (cleared) here in the finally so post-match code resumes. An ifElse that
    // does not own the pending id leaves the flag set (propagation continues).
    opts?: { matchId?: number },
  ): Promise<void> {
    // The top skip stays OUTSIDE the try: when we skip here an OUTER construct
    // owns the pending flag, so we must not clear it.
    throwIfPauseTaken(this.ctx);
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    try {
      if (this.getCounter() > id) return;

      if (await this.maybeDebugHook(id, run)) return;

      this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

      // Derive condbranch key from current path
      const condKey =
        this.path.length === 0 ? `__condbranch_${id}` : `__condbranch_${this.key()}.${id}`;

      // Evaluate condition only once (not on resume). Conditions may call
      // stdlib helpers that read `getRuntimeContext()`, so evaluate inside
      // the scope frame.
      if (this.frame.locals[condKey] === undefined) {
        const chosen = await this.stoppable(id, run, async (stepRun) => {
          for (let i = 0; i < branches.length; i++) {
            if (await branches[i].condition(stepRun)) {
              return i;
            }
          }
          return -1;
        });
        if (chosen.stopped) return;
        this.frame.locals[condKey] = chosen.value;
      }

      const branchIndex = this.frame.locals[condKey];

      this.path.push(id);
      try {
        await this.runInScope(run, async (stepRun) => {
          if (branchIndex >= 0 && branchIndex < branches.length) {
            await branches[branchIndex].body(this, stepRun);
          } else if (elseBranch) {
            await elseBranch(this, stepRun);
          }
        });
      } finally {
        this.path.pop();
      }

      if (this.halted) return;
      this.clearDebugFlag(id);
      this.completeStatement(id, run);
    } finally {
      // The owning ifElse consumes the pending match exit — even when the
      // branch body threw — so subsequent steps resume normally.
      if (opts?.matchId !== undefined && this._matchExit === opts.matchId) {
        this._matchExit = null;
      }
    }
  }

  /** Clear the tracking locals of everything inside loop `id`, so the next
   *  round starts fresh. A `thread` block's id is one of them: without it,
   *  every round would reopen the first round's conversation. A round that
   *  pauses keeps its locals until it finishes, so a resume still finds its
   *  thread. */
  private clearIterationLocals(id: number): void {
    const pathPrefix = this.path.length === 0 ? `${id}` : `${this.key()}.${id}`;
    this.frame.clearLocalsWithPrefix(`__substep_${pathPrefix}`);
    this.frame.clearLocalsWithPrefix(`__condbranch_${pathPrefix}`);
    this.frame.clearLocalsWithPrefix(`__iteration_${pathPrefix}`);
    // The mark that a round has started, and a `for` round's item.
    this.frame.clearLocalsWithPrefix(`__round_${pathPrefix}`);
    // An interrupt id left behind would hand this round's answer to the next
    // round without asking. An `interrupt` statement's id is named by its path
    // in the enclosing function, but in a block this runner's path starts at
    // the block, so the two don't match. Clear every id on the frame instead.
    // Each was answered this round or belongs to a finished step, and blocks
    // and branches keep theirs on their own frames.
    this.frame.clearLocalsWithPrefix("__interruptId_");
    // `agency.interrupt()` in TypeScript names its id by this runner's path.
    this.frame.clearLocalsWithPrefix(`__interrupt_${pathPrefix}`);
    // A `race` resumes the saved winner's branch, which is gone by now.
    this.frame.clearLocalsWithPrefix(`__race_winner_${pathPrefix}`);
    // A thread id names a conversation, so clearing a sibling's would reopen
    // it as a new one. Every key inside the loop starts with `<path>.`, and
    // that dot keeps `__thread_1.` from matching step 10's `__thread_10`.
    this.frame.clearLocalsWithPrefix(`__thread_${pathPrefix}.`);
    this.frame.clearLocalsWithPrefix(`__thread_resumed_${pathPrefix}.`);
    this.frame.clearLocalsWithPrefix(`__pipe_result_`);
  }

  // ── Specialized: loop (for) ──

  async loop(
    id: number,
    run: Run,
    // The iterable is a thunk (codegen emits `async () => <expr>`) so its
    // expression is evaluated ONLY after the halt/skip guards below. If a
    // preceding `return` halted the runner, the steps that would assign the
    // iterable's backing locals are skipped, so eagerly evaluating the
    // expression here would dereference an unset local and throw. Evaluating
    // lazily lets the early return win. A bare value is still accepted for
    // direct runtime callers (tests); only a function means "thunk", since an
    // iterable can never legitimately be a function.
    items:
      | any[]
      | Record<string, any>
      | ((run: Run) => any[] | Record<string, any> | Promise<any[] | Record<string, any>>),
    // Second arg is the numeric index for arrays, or the value for records.
    // `round` is the record of the current round. The tags of `item` and
    // `second` are kept on its fields, which is where compiled code reads
    // the tags of a loop's variables from (tagEmitter.ts).
    callback: (
      item: any,
      second: any,
      runner: Runner,
      run: Run,
      round: { item: any; second: any },
    ) => Promise<void>,
  ): Promise<void> {
    throwIfPauseTaken(this.ctx);
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) return;

    if (await this.maybeDebugHook(id, run)) return;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    const evaluated = await this.stoppable(id, run, (stepRun) =>
      typeof items === "function" ? items(stepRun) : items,
    );
    if (evaluated.stopped) return;
    const items_ = evaluated.value;

    const iterKey =
      this.path.length === 0 ? `__iteration_${id}` : `__iteration_${this.key()}.${id}`;

    this.frame.locals[iterKey] = this.frame.locals[iterKey] ?? 0;

    // Records iterate by key, arrays by element, everything else is empty.
    // The CLASSIFICATION is shared with `_pairsOf` so comprehensions and
    // `for` loops cannot disagree about what is iterable
    // (utils/iteration.ts). The iteration itself stays exactly as it was:
    // for arrays `iterable` is the caller's own array, and the loop below
    // re-reads `.length` each step, so a body that appends to the array it
    // is iterating keeps going. Materializing a snapshot here would break
    // that (pinned by tests/agency/for-loop-live-iteration.agency).
    const shape = classifyIterable(items_);
    let iterable: any[];
    let isRecord = false;
    if (shape.kind === "array") {
      iterable = items_ as any[];
    } else if (shape.kind === "record") {
      iterable = shape.keys;
      isRecord = true;
    } else {
      iterable = [];
    }

    // A round that paused is entered again on a resume, with the item it
    // paused with. See "A loop goes back into the round it paused in" in
    // docs/dev/runtime/interrupts.md.
    const roundKey = iterKey.replace("__iteration_", "__round_");
    const saved = this.frame.locals[roundKey] as { item: any; second: any } | undefined;
    const resumeAt = saved ? this.frame.locals[iterKey] : -1;

    // Finished rounds are skipped by starting after them.
    for (let i = this.frame.locals[iterKey]; i < iterable.length || i === resumeAt; i++) {
      if (this.halted) return;

      this._break = false;
      this._continue = false;
      this.path.push(id);
      try {
        // `for (item, second in x)`: for arrays the second variable is the
        // numeric index; for records it is the value at the current key. The
        // first callback arg is the element (array) or the key (record).
        //
        // The body gets the list's own item when the list still has the one
        // the round was saved with, so a change the body makes still reaches
        // the list. It gets the saved one when the list has changed or got
        // shorter, or when the list was built again and the saved item has
        // another holder (`resumesWithSaved`).
        const resuming = i === resumeAt;
        const useSaved =
          resuming && (i >= iterable.length || resumesWithSaved(iterable[i], saved?.item));
        const item = useSaved ? saved?.item : iterable[i];
        const liveSecond = isRecord ? (items_ as Record<string, any>)[item] : i;
        const second =
          resuming && isRecord && resumesWithSaved(liveSecond, saved?.second)
            ? saved?.second
            : liveSecond;
        // Stored every round, and again on a resume, so that a round which
        // pauses twice saves the item the body was given and not the copy
        // that came back from the first checkpoint.
        const round = { item, second };
        if (shadow.on) {
          // A saved item keeps the tags it was saved with. A live one takes
          // the tags of the place it was read from: a list's item, or a
          // record's value.
          const itemTags = useSaved
            ? tagsAt(saved, "item")
            : isRecord
              ? undefined
              : tagsAt(iterable, i);
          const secondTags =
            second === saved?.second && resuming
              ? tagsAt(saved, "second")
              : isRecord
                ? tagsAt(items_, item)
                : undefined;
          setTagsAt(round, "item", itemTags);
          setTagsAt(round, "second", secondTags);
        }
        this.frame.locals[roundKey] = round;
        await this.runInScope(run, (stepRun) => callback(item, second, this, stepRun, round));
      } finally {
        this.path.pop();
      }

      if (this.halted) return;

      // Reset all nested tracking variables for next iteration
      this.clearIterationLocals(id);
      this.frame.locals[iterKey] = i + 1;

      if (this._break) break;
      // A pending match exit unwinds through the loop. Do NOT clear it here —
      // only the owning ifElse consumes it (a following step stays skipped).
      if (this._matchExit !== null) break;
      // _continue: just let the for loop naturally continue
    }

    this._break = false;
    this._continue = false;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
  }

  // ── Specialized: whileLoop ──

  async whileLoop(
    id: number,
    run: Run,
    // The condition may be sync (`x < 3`) or async (`isSuccess(r)` — the TS
    // builder always emits `await` around function calls, so any condition
    // containing one becomes a Promise<boolean>).
    condition: (run: Run) => boolean | Promise<boolean>,
    callback: (runner: Runner, run: Run) => Promise<void>,
  ): Promise<void> {
    throwIfPauseTaken(this.ctx);
    if (this.shouldSkip()) return;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) return;

    if (await this.maybeDebugHook(id, run)) return;

    this.ctx.coverageCollector?.hit(this.moduleId, this.scopeName, this.stepPath(id));

    const iterKey =
      this.path.length === 0 ? `__iteration_${id}` : `__iteration_${this.key()}.${id}`;

    this.frame.locals[iterKey] = this.frame.locals[iterKey] ?? 0;
    // Finished rounds are skipped by starting after them, so their
    // conditions are not asked again.
    let currentIter: number = this.frame.locals[iterKey];
    // A round that paused is entered again on a resume without asking the
    // condition, the way `ifElse` keeps the branch it took. The body may have
    // changed what the condition reads before it paused.
    const roundKey = iterKey.replace("__iteration_", "__round_");
    let resuming = this.frame.locals[roundKey] === true;

    while (true) {
      if (!resuming) {
        const again = await this.stoppable(id, run, condition);
        if (again.stopped) return;
        if (!again.value) break;
      }
      if (this.halted) return;

      resuming = false;
      this.frame.locals[roundKey] = true;

      this._break = false;
      this._continue = false;
      this.path.push(id);
      try {
        await this.runInScope(run, (stepRun) => callback(this, stepRun));
      } finally {
        this.path.pop();
      }

      if (this.halted) return;

      this.clearIterationLocals(id);
      this.frame.locals[iterKey] = currentIter + 1;
      currentIter++;

      if (this._break) break;
      // A pending match exit unwinds through the loop. Do NOT clear it here —
      // only the owning ifElse consumes it (a following step stays skipped).
      if (this._matchExit !== null) break;
      // _continue: just let the while loop naturally continue
    }

    this._break = false;
    this._continue = false;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
  }

  // ── Specialized: fork/race (parallel execution with isolation) ──

  /**
   * Run blockFn for each input in parallel. Each branch gets its own
   * BranchState (StateStack) for isolation and serialization.
   *
   * mode "all" (fork): waits for all, returns results array.
   * mode "race": returns first to complete.
   *
   * blockFn receives (item, index, branchStack) where branchStack is the
   * branch's isolated StateStack (new or deserialized from interrupt).
   *
   * If any branch (fork) or the winner (race) interrupts, returns an
   * `Interrupt[]` — the caller (generated code) detects this via
   * `hasInterrupts(...)` and halts. All concurrent interrupts are batched
   * into the same array under a single shared checkpoint.
   */
  async fork(
    id: number,
    run: Run,
    items: any[],
    blockFn: (run: Run, item: any, index: number, branchStack: StateStack) => Promise<any>,
    mode: "all" | "race",
    stateStack: StateStack,
    // When `true`, branches pointer-share the parent's `GlobalStore`
    // (opted into by user syntax like `fork(items, shared: true)`).
    // The active-thread pointer is ALWAYS branch-local regardless of
    // `shared` — concurrent push/pop on a shared activeStack would
    // corrupt the conversation. When `false` (the default), each
    // branch also gets its own clone of the parent's `GlobalStore`.
    // Threads-registry and sessions stay shared in either mode —
    // `thread(continue: id)` / `thread(session: ...)` keep working.
    // Forwarded to `runBatch` as `shareGlobals: shared`.
    shared: boolean = false,
    // Index of the one branch that writes to the parent's active thread
    // instead of a branch-local subthread (BatchChild.shareThreads).
    // Undefined = none. Only the `async` lowering sets it, and `race`
    // never receives it.
    mainThread: number | undefined = undefined,
  ): Promise<any> {
    this.beforeStep();
    if (this.shouldSkip()) return undefined;
    await this.pauseIfRequested(id, run);
    if (this.getCounter() > id) {
      return this.frame.locals[this.forkResultKey(id)];
    }

    if (await this.maybeDebugHook(id, run)) return undefined;

    const forkId = nanoid(12);
    const forkStartTime = performance.now();
    const forkSpanId = run.log.startSpan(mode === "all" ? "forkAll" : "race");
    this.path.push(id);
    let result: any;
    // Capture winnerIndex inside the try block: it's stored under a key
    // derived from `this.path`, but the outer `finally` pops the path
    // before emitting forkEnd, so reading via raceWinnerKey() there would
    // produce the wrong key. Read it now and close over the value.
    let winnerIndex: number | undefined = undefined;
    // Read the race winner from this.frame.locals using a key derived from
    // the current path. Safe to call only inside the try block.
    const readWinner = () => this.frame.locals[this.raceWinnerKey(id)] as number | undefined;
    try {
      // This has to come after the push above, because the branch keys are
      // built from `this.path`.
      items = this.itemsOfBranches(id, items);
      run.log.forkStart({
        forkId,
        mode,
        branchCount: items.length,
      });

      // Both runForkAll and runRace are now thin adapters over runBatch.
      // The race adapter internally handles "first run" vs. "resume only
      // the winner" via the persisted __race_winner_<id> key, so the
      // caller does NOT need to dispatch between them.
      if (mode === "all") {
        result = await this.runForkAll(
          id,
          run,
          items,
          blockFn,
          stateStack,
          forkId,
          shared,
          mainThread,
        );
        if (hasInterrupts(result)) return result;
      } else {
        result = await this.runRace(id, run, items, blockFn, stateStack, forkId, shared);
        if (hasInterrupts(result)) {
          winnerIndex = readWinner();
          return result;
        }
      }
      if (mode === "race") {
        winnerIndex = readWinner();
      }

      // Clean up branch state after successful completion
      this.frame.popBranches();
    } catch (error) {
      // `try fork(...)` in a loop reaches this fork again on the same frame.
      // The next run must not find the branches of this one. A pause does not
      // come through here: interrupts are returned, so a paused fork keeps
      // its branches.
      this.frame.popBranches();
      throw error;
    } finally {
      this.path.pop();
      // Each branch ran inside its own AsyncLocalStorage span context, so
      // its pushes/pops are isolated from the parent. We can safely emit
      // forkEnd and pop the fork span here even while loser race branches
      // are still draining in the background — their stacks live in
      // independent ALS contexts and cannot touch the parent's stack.
      run.log.forkEnd({
        forkId,
        mode,
        timeTaken: performance.now() - forkStartTime,
        winnerIndex,
      });
      run.log.endSpan(forkSpanId); // end forkAll/race span
    }

    if (this.halted) return undefined;

    this.frame.locals[this.forkResultKey(id)] = result;
    this.clearDebugFlag(id);
    this.completeStatement(id, run);
    return result;
  }

  /** The items to run branches for: one per saved branch when this fork is
   *  being resumed, and `items` otherwise.
   *
   *  The program can change the list while the fork is running. A resume runs
   *  the branches the fork started, so the length of the list no longer
   *  matters. A branch past the end of the list is handed no item, and its
   *  block keeps the item it paused with (`storeArguments`). */
  private itemsOfBranches(id: number, items: any[]): any[] {
    const positions = this.frame.savedBranchPositions(this.forkBranchKeyPrefix(id));
    if (positions.length === 0) return items;
    return Array.from({ length: Math.max(...positions) + 1 }, (_, position) => items[position]);
  }

  /** Run all branches in parallel (fork mode). Returns an array of values,
   * or an Interrupt[] if any branch interrupted.
   *
   * Thin adapter over `runBatch({ mode: "all" })`. The primitive owns:
   * branch lifecycle, abort composition, settle, leaf checkpoint capture,
   * shared checkpoint stamp + intr.checkpoint overwrite, popBranches on
   * success. This adapter wires up the fork-specific statelog events and
   * cost propagation. */
  private async runForkAll(
    id: number,
    run: Run,
    items: any[],
    blockFn: (run: Run, item: any, index: number, branchStack: StateStack) => Promise<any>,
    stateStack: StateStack,
    forkId: string,
    shared: boolean,
    mainThread: number | undefined = undefined,
  ): Promise<any> {
    // One collector per block. A decision call inside any arm submits to it
    // through the arm's frame. See docs/dev/llm/decision-models.md.
    const armKeys = items.map((_item, index) => this.forkBranchKey(id, index));
    const blockSpanStack = run.log.snapshotStack();
    const collector = new DecisionCollector(
      armKeys,
      (state, questions, config, signal) => {
        // Not metered here: each arm meters its own share of the answer.
        const decide = this.ctx.llmClient.decide;
        if (decide === undefined) {
          throw new Error("The active LLM client does not support decision models.");
        }
        return decide.call(this.ctx.llmClient, state, questions, config, signal);
      },
      {
        // The round's span opens in the block's own span context, captured
        // here, so it does not depend on which arm happened to trigger the
        // round and cannot be cut short when that arm ends its own span.
        runRound: (report, work) =>
          this.ctx.statelogClient.runInBranchContext(blockSpanStack, async (spans) => {
            // The round logs under the block's spans, on its own stack, and
            // redacts with the block's own tags.
            const log = this.ctx.statelogClient.forBranch(run.globals, spans);
            const spanId = log.startSpan("decisionBatch");
            const startedAt = performance.now();
            try {
              await work();
            } finally {
              log.decisionBatch({
                forkId,
                reason: report.reason,
                groups: report.groups,
                timeTaken: performance.now() - startedAt,
              });
              log.endSpan(spanId);
            }
          }),
        // The collector calls this from inside whichever arm reached the
        // cap. The warning is about the block, so it goes on the block's
        // logger, with the block's spans and tags.
        capReached: (model, cap) => {
          run.log.warn({
            warnType: "decisionBatchCap",
            message: `A batch of decision calls to ${model} reached the model's cap of ${cap} questions and was sent early. Later calls in the block go in another request.`,
          });
        },
      },
    );
    const result = await runBatch<any>({
      run,
      ctx: this.ctx,
      parentStack: stateStack,
      parentFrame: this.frame,
      checkpointLocation: {
        moduleId: this.moduleId,
        scopeName: this.scopeName,
        stepPath: this.stepPath(id),
      },
      mode: "all",
      decisionCollector: collector,
      // `shared: true` at the user-facing fork/parallel/race site
      // opts into pointer-sharing the parent's `GlobalStore` with
      // each branch (writes accumulate). Threads stay branch-local
      // regardless — concurrent push/pop on a shared activeStack
      // would corrupt the conversation. Default is fully isolated.
      shareGlobals: shared,
      children: items.map((item, i) => ({
        key: this.forkBranchKey(id, i),
        invoke: (branchRun, branchStack) => blockFn(branchRun, item, i, branchStack),
        ...(mainThread === i && { shareThreads: true }),
      })),
      hooks: {
        seedBranchCost: (childStack, parentStack) => this.seedBranchCost(childStack, parentStack),
        propagateBranchCost: (branches, parentStack) =>
          this.propagateBranchCost(branches, parentStack),
        onBranchEnd: (_key, branchIndex, outcome, timeTaken, value) => {
          run.log.forkBranchEnd({
            forkId,
            branchIndex,
            outcome,
            timeTaken,
            value: safeStatelogValue(value, run.globals),
          });
        },
        onBranchSettled: (key) => collector.armSettled(key),
        onCheckpoint: (cpId, interrupts) => {
          const cp = this.ctx.checkpoints.get(cpId)!;
          run.log.checkpointCreated({
            checkpointId: cpId,
            reason: "fork",
            sourceLocation: {
              moduleId: cp.moduleId,
              scopeName: cp.scopeName,
              stepPath: cp.stepPath,
            },
            interrupts: checkpointInterrupts(interrupts),
          });
        },
      },
    });
    return result.kind === "interrupts" ? result.interrupts : result.values;
  }

  /** Run all branches concurrently but return as soon as one settles.
   *
   * Thin adapter over `runBatch({ mode: "race" })`. The primitive owns
   * branch lifecycle, abort composition, settle (`Promise.race` with
   * loser abort), shared checkpoint stamp + intr.checkpoint overwrite,
   * winner-index persistence under `raceWinnerLocalKey`, loser-branch
   * deletion, and resume dispatch (re-running only the recorded winner
   * when a persisted winner is present). The adapter wires up race-
   * specific statelog events and the asymmetric cost-propagation hooks:
   * losers propagate eagerly at race time, winner propagates when it
   * finally completes (no-interrupt resume). */
  private async runRace(
    id: number,
    run: Run,
    items: any[],
    blockFn: (run: Run, item: any, index: number, branchStack: StateStack) => Promise<any>,
    stateStack: StateStack,
    forkId: string,
    shared: boolean,
  ): Promise<any> {
    const result = await runBatch<any>({
      run,
      ctx: this.ctx,
      parentStack: stateStack,
      parentFrame: this.frame,
      checkpointLocation: {
        moduleId: this.moduleId,
        scopeName: this.scopeName,
        stepPath: this.stepPath(id),
      },
      mode: "race",
      // `shared: true` at the user-facing fork/parallel/race site
      // opts into pointer-sharing the parent's `GlobalStore` with
      // each branch (writes accumulate). Threads stay branch-local
      // regardless — concurrent push/pop on a shared activeStack
      // would corrupt the conversation. Default is fully isolated.
      shareGlobals: shared,
      // Keep the existing key shape — changing to stepPath would silently
      // break any in-flight serialized checkpoint stamped before this
      // migration.
      raceWinnerLocalKey: this.raceWinnerKey(id),
      children: items.map((item, i) => ({
        key: this.forkBranchKey(id, i),
        invoke: (branchRun, branchStack) => blockFn(branchRun, item, i, branchStack),
      })),
      hooks: {
        seedBranchCost: (childStack, parentStack) => this.seedBranchCost(childStack, parentStack),
        // Asymmetric cost-propagation: losers eagerly, winner deferred.
        // Both delegate to the same propagateBranchCost helper — the
        // delta math (branch.localCost - branch.seedCost) is identical;
        // only the timing differs.
        propagateLoserCost: (losers, parentStack) => this.propagateBranchCost(losers, parentStack),
        propagateWinnerCost: (winner, parentStack) =>
          this.propagateBranchCost([winner], parentStack),
        onBranchEnd: (_key, branchIndex, outcome, timeTaken, value) => {
          run.log.forkBranchEnd({
            forkId,
            branchIndex,
            outcome,
            timeTaken,
            value: safeStatelogValue(value, run.globals),
          });
        },
        onCheckpoint: (cpId, interrupts) => {
          const cp = this.ctx.checkpoints.get(cpId)!;
          run.log.checkpointCreated({
            checkpointId: cpId,
            reason: "race",
            sourceLocation: {
              moduleId: cp.moduleId,
              scopeName: cp.scopeName,
              stepPath: cp.stepPath,
            },
            interrupts: checkpointInterrupts(interrupts),
          });
        },
      },
    });
    return result.kind === "interrupts" ? result.interrupts : result.values[0];
  }

  private raceWinnerKey(id: number): string {
    return this.path.length === 0 ? `__race_winner_${id}` : `__race_winner_${this.key()}_${id}`;
  }

  private forkBranchKey(id: number, index: number): string {
    return `${this.forkBranchKeyPrefix(id)}${index}`;
  }

  private forkBranchKeyPrefix(id: number): string {
    return this.path.length === 0 ? `fork_${id}_` : `fork_${this.key()}_${id}_`;
  }

  private forkResultKey(id: number): string {
    return this.path.length === 0 ? `__fork_result_${id}` : `__fork_result_${this.key()}_${id}`;
  }
}
