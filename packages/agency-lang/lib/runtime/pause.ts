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

/** Whether the run can stop at this point on `stack` and go on from it
 *  later. A host's pause asks this, and so does every stop of the
 *  debugger, at a statement or in the tool loop. The run cannot stop:
 *  - in a handler or callback body, which has no step address a resume can
 *    re-enter;
 *  - in a `finalize` block, whose value goes into an abort that no
 *    checkpoint saves;
 *  - while a guard is suspended, because the suspension is not saved
 *    either. The guard would come back free to trip, at a statement where
 *    nothing turns the trip into the guard's result.
 *  See "Statements that cannot take a pause" in docs/dev/runtime/pause.md. */
export function canStopHere(run: Run, stack: StateStack): boolean {
  return (
    !stack.hasExecutingHandlers() &&
    !isInsideCallback(run) &&
    !run.inFinalize &&
    !stack.hasSuspendedGuard()
  );
}

/** Throw the pause this run has already taken, if it has taken one. A cancel
 *  wins over it, as it does over a pause that is only requested.
 *
 *  A pause unwinds the program by throwing, and a TypeScript helper with a
 *  `try` around `run.call(fn)` catches what it throws:
 *
 *    try { return await run.call(fn); } catch { return "fallback"; }
 *
 *  The checkpoint is already stamped by then, so nothing the helper returns
 *  or throws may reach the program. */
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
