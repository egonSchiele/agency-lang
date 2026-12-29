import { AgencyFunction } from "./agencyFunction.js";
import { isBlockName } from "./blockNames.js";
import { errorConstructors } from "./revivers/errorReviver.js";
import { functionRefReviver } from "./revivers/index.js";
import { wasRestoredShared } from "./revivers/objectIds.js";
import { isPlainObjectOrArray } from "./state/tagSymbol.js";
import { sameInCheckpointForm } from "./utils.js";

/** Whether a resumed call, or a resumed round of a loop, goes on with the
 *  value its checkpoint saved, and not with the one it is given now.
 *
 *  - They differ in what a checkpoint stores: the saved one. The finished
 *    steps used it, and its questions were asked about it.
 *  - They are equal, and the given one holds something a checkpoint cannot
 *    save: the given one, which still has that part.
 *  - They are equal, and the saved one, or an object inside it, has another
 *    holder in the restored program: the saved one. The given one is a copy
 *    the caller built again, and a second name for the saved one would no
 *    longer be a name for the argument.
 *  - They are equal otherwise: the given one, which is the caller's own
 *    object. */
export function resumesWithSaved(given: unknown, saved: unknown): boolean {
  if (given === saved) {
    return false;
  }
  if (!sameInCheckpointForm(given, saved)) {
    return true;
  }
  if (someValueInside(given, cannotBeSaved)) {
    return false;
  }
  return someValueInside(saved, wasRestoredShared);
}

/** True for a value that a checkpoint stores as less than it is:
 *
 *  - a JavaScript function, which is left out
 *  - an object of a class, which is stored as its fields. A class that
 *    extends a built-in such as `Error` is one too.
 *  - a block, which is stored as a name that no longer finds it after a
 *    restore
 *  - a function no restore can find again, such as an MCP tool, which comes
 *    back as a stand-in that throws when called
 *  - a frozen object, such as a `static` value, which comes back from a
 *    checkpoint as a copy that can be written to */
export function cannotBeSaved(value: unknown): boolean {
  if (typeof value === "function") {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (AgencyFunction.isBranded(value)) {
    return isBlockName(value.name) || !functionRefReviver.findsAgain(value);
  }
  if (Object.isFrozen(value)) {
    return true;
  }
  return !isPlainObjectOrArray(value) && !isStoredAsItself(value);
}

/** The built-in classes whose objects a checkpoint stores whole, each as its
 *  own tag. */
const STORED_AS_ITSELF: object[] = [
  Set.prototype,
  Map.prototype,
  Date.prototype,
  RegExp.prototype,
  URL.prototype,
  ...Object.values(errorConstructors).map((constructor) => constructor.prototype as object),
];

/** True for an object of exactly one of those classes. An object of a class
 *  that extends one has fields of its own, which a checkpoint drops. */
function isStoredAsItself(value: object): boolean {
  return STORED_AS_ITSELF.includes(Object.getPrototypeOf(value));
}

/** Whether `test` holds for `value` or for any value a checkpoint stores
 *  inside it. */
function someValueInside(value: unknown, test: (value: unknown) => boolean): boolean {
  if (test(value)) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return partsOf(value).some((part) => someValueInside(part, test));
}

function partsOf(value: object): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (value instanceof Set) {
    return [...value];
  }
  if (value instanceof Map) {
    return [...value.entries()].flat();
  }
  if (AgencyFunction.isBranded(value)) {
    return value.params.filter((param) => param.isBound).map((param) => param.boundValue);
  }
  if (isPlainObjectOrArray(value)) {
    return Object.values(value);
  }
  return [];
}
