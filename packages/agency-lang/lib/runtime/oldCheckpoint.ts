import { OldCheckpointError } from "./errors.js";
import type { Checkpoint } from "./state/checkpointStore.js";

/** Whether `value` holds a function's fields without the function, which is
 *  what plain `JSON.stringify` made of a function in an older checkpoint. */
function holdsRawFunction(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.__agencyFunction === true) {
    return typeof record.invoke !== "function";
  }
  return Object.values(record).some(holdsRawFunction);
}

/** Whether this version can restore the checkpoint. Older versions kept live
 *  functions in a checkpoint, so saving one with `JSON.stringify` wrote only
 *  the function's fields. Those look the same as a record a model wrote, so
 *  they are not turned back into a function. */
export function canRestore(checkpoint: Checkpoint): boolean {
  if (checkpoint.format !== undefined) {
    return true;
  }
  const { stack, globals, heldConnections } = checkpoint;
  return ![stack, globals, heldConnections].some(holdsRawFunction);
}

/** Throw a message the person can act on when `canRestore` is false. */
export function assertCanRestore(checkpoint: Checkpoint): void {
  if (!canRestore(checkpoint)) {
    throw new OldCheckpointError();
  }
}
