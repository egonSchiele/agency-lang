import type { State } from "./state/stateStack.js";
import { resumesWithSaved } from "./resumedValue.js";

/**
 * Put a call's arguments on its frame.
 *
 * On a frame a resumed call took from a checkpoint, each argument is
 * decided by itself (`resumesWithSaved`):
 *
 * - The argument passed differs from the saved one: keep the saved one. The
 *   function assigned to its parameter, someone edited the argument, or the
 *   caller worked out another value the second time. The function's finished
 *   steps used the saved one, and its questions were asked about the saved
 *   one.
 * - They are equal, and the one passed holds a JavaScript function, a class
 *   instance or a block: keep the one passed. The saved copy does not have
 *   that part.
 * - They are equal, and the saved one has another holder in the restored
 *   program, such as a second name in this function: keep the saved one.
 *   The one passed is a copy the caller built again.
 * - They are equal otherwise: keep the one passed. It is the object the
 *   caller holds, so a function that changes it still changes the caller's.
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
  return frame.resumed && resumesWithSaved(passed, saved);
}
