import type { Run } from "./asyncContext.js";
import { PauseSignal } from "./errors.js";
import { isInsideCallback } from "./hooks.js";
import type { StatelogClient } from "../statelogClient.js";
import type { Checkpoint, SourceLocationOpts } from "./state/checkpointStore.js";
import type { RuntimeContext } from "./state/context.js";
import { pausedCheckpointSchema } from "./state/schemas.js";
import type { StateStack } from "./state/stateStack.js";
import type { RunNodeCoreResult } from "./types.js";
import { createReturnObject } from "./utils.js";

/** What a run returns in `data` when a pause request stopped it. The host
 *  stores the whole value and hands it back to `resumeFromCheckpoint`. */
export type PausedCheckpoint = {
  type: "paused";
  checkpoint: Checkpoint;
  runId: string;
};

export function pausedResult(checkpoint: Checkpoint, runId: string): PausedCheckpoint {
  return { type: "paused", checkpoint, runId };
}

export function isPaused(data: unknown): data is PausedCheckpoint {
  return pausedCheckpointSchema.safeParse(data).success;
}

/** Settle a caught pause into the object the caller gets back. The run is
 *  not over, so the trace writer is paused rather than closed, and the
 *  entry that catches the signal emits no agentEnd. */
export async function pausedReturnObject(
  execCtx: RuntimeContext<any>,
  signal: PauseSignal,
): Promise<RunNodeCoreResult<PausedCheckpoint>> {
  execCtx.pauseTaken = null;
  if (!execCtx.runId) {
    throw new Error("Paused run has no run id");
  }
  const returnObject = createReturnObject({
    result: { data: pausedResult(signal.checkpoint, execCtx.runId) },
    globals: execCtx.globals,
  });
  await execCtx.pauseTraceWriter();
  return returnObject;
}

/** Whether this code can never pause, whatever it is asked:
 *  - a handler function or a callback body has no step address a resume can
 *    re-enter. A validator and a hidden-tools function run as callback
 *    bodies, so they are covered too;
 *  - the value of a `finalize` block goes into an abort that no checkpoint
 *    saves.
 *  A guard trip that no handler settles is refused here. */
export function isInCodeThatCannotPause(run: Run, stack: StateStack): boolean {
  return stack.hasExecutingHandlers() || isInsideCallback(run) || run.inFinalize;
}

/** Whether the run can stop at this point on `stack` and go on from it
 *  later. A host's pause asks this, and so does every stop of the
 *  debugger, at a statement or in the tool loop. The run cannot stop:
 *  - in code that can never pause (`isInCodeThatCannotPause`);
 *  - while a guard is suspended, because the suspension is not saved
 *    either. The guard would come back free to trip, at a statement where
 *    nothing turns the trip into the guard's result.
 *  See "Statements that cannot take a pause" in docs/dev/runtime/pause.md. */
export function canStopHere(run: Run, stack: StateStack): boolean {
  return !isInCodeThatCannotPause(run, stack) && !stack.hasSuspendedGuard();
}

/** Throw the pause this run has already taken, if it has taken one. A cancel
 *  wins over it, as it does over a pause that is only requested.
 *
 *  A pause unwinds the program by throwing. `agency.*` has no method that
 *  calls an Agency function, but `__call` is exported for compiled code, and
 *  TypeScript that uses it can catch what a pause throws:
 *
 *    try { return await __call(run, fn, noArgs); } catch { return "fallback"; }
 *
 *  The checkpoint is already stamped by then, so nothing that function
 *  returns or throws may reach the program. */
export function throwIfPauseTaken(ctx: RuntimeContext<any>): void {
  if (!ctx.pauseTaken) {
    return;
  }
  ctx.throwIfCancelled();
  throw ctx.pauseTaken;
}

type PauseAtStepArgs = {
  ctx: RuntimeContext<any>;
  /** The logger of the run that is pausing. */
  log: StatelogClient;
  stack: StateStack;
  location: SourceLocationOpts;
};

/** Honour an external pause at a step boundary: stamp a checkpoint here,
 *  log it, clear the request, and unwind with PauseSignal. The signal is
 *  kept on the context until the run's loop catches it. The step
 *  counter has not advanced, so a resume re-enters this same statement. */
export async function pauseAtStep({ ctx, log, stack, location }: PauseAtStepArgs): Promise<never> {
  ctx.throwIfCancelled();
  const checkpointId = ctx.checkpoints.create(stack, ctx, location);
  const checkpoint = ctx.checkpoints.get(checkpointId);
  if (!checkpoint) {
    throw new Error(`Pause checkpoint ${checkpointId} was not stored`);
  }
  log.checkpointCreated({
    checkpointId,
    reason: "pause",
    sourceLocation: location,
  });
  ctx.pauseRequested = false;
  ctx.pauseTaken = new PauseSignal(checkpoint);
  throw ctx.pauseTaken;
}
