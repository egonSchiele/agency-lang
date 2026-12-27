import { AgencyFunction } from "./agencyFunction.js";
import { isBlockName } from "./blockNames.js";
import type { State } from "./state/stateStack.js";
import { isPlainObjectOrArray } from "./state/tagSymbol.js";
import { sameInCheckpointForm } from "./utils.js";

/**
 * Put a call's arguments on its frame.
 *
 * On a frame a resumed call took from a checkpoint, each argument is
 * decided by itself:
 *
 * - The argument passed equals the saved one: keep the one passed. It is the
 *   object the caller holds, so a function that changes it still changes the
 *   caller's.
 * - They differ: keep the saved one. The function assigned to its parameter,
 *   someone edited the argument, or the caller worked out another value the
 *   second time. The function's finished steps used the saved one.
 * - A checkpoint could not have kept the value (a JavaScript function, a
 *   class instance, a block): use the one passed.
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
  return frame.resumed && survivesCheckpoint(passed) && !sameInCheckpointForm(passed, saved);
}

/** Whether a checkpoint gives `value` back whole: the same kind of value,
 *  with nothing in it dropped. `inside` holds the objects around `value`,
 *  to notice one that contains itself. */
export function survivesCheckpoint(value: unknown, inside: unknown[] = []): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return typeof value === "string" || typeof value === "boolean";
  if (inside.includes(value)) return false;
  const survives = (part: unknown) => survivesCheckpoint(part, [...inside, value]);
  if (AgencyFunction.isAgencyFunction(value)) {
    return !isBlockName(value.name) && value.params.every((param) => survives(param.boundValue));
  }
  if (value instanceof Date || value instanceof RegExp || value instanceof URL) return true;
  if (value instanceof Set) return [...value].every(survives);
  if (value instanceof Map) return [...value].flat().every(survives);
  return isPlainObjectOrArray(value) && Object.values(value).every(survives);
}
