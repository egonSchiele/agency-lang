import type { State } from "./state/stateStack.js";
import { sameInCheckpointForm } from "./utils.js";

/**
 * Put a call's arguments on its frame.
 *
 * On a frame a resumed call took from a checkpoint, each argument is
 * decided by itself:
 *
 * - The argument passed equals the saved one: keep the one passed. It is the
 *   object the caller holds, so a function that changes it still changes the
 *   caller's. A JavaScript function, a class instance or a block passed
 *   again unchanged is equal too, so the function keeps the live value.
 * - They differ: keep the saved one. The function assigned to its parameter,
 *   someone edited the argument, or the caller worked out another value the
 *   second time. The function's finished steps used the saved one, and its
 *   questions were asked about the saved one.
 *
 * "Equal" is `sameInCheckpointForm`: equal once written to a checkpoint. A
 * part a checkpoint cannot hold takes no part in it. A JavaScript function is
 * left out of a checkpoint, and a class instance is saved as its fields.
 *
 * `firstEntryOnly` names the parameters whose slot the function itself
 * replaces before its body runs: a `!` parameter, whose check can change
 * the value, and every parameter of a decorated function. Once such a slot
 * is filled it is left alone.
 */
export function __storeArguments(
  frame: State,
  passed: Record<string, unknown>,
  firstEntryOnly: string[] = [],
): void {
  for (const name of Object.keys(passed)) {
    const value = passed[name];
    if (!Object.hasOwn(frame.args, name)) {
      frame.args[name] = value;
    } else if (!firstEntryOnly.includes(name) && !keepsSaved(frame, value, frame.args[name])) {
      frame.args[name] = value;
    }
  }
}

function keepsSaved(frame: State, passed: unknown, saved: unknown): boolean {
  return frame.resumed && !sameInCheckpointForm(passed, saved);
}
