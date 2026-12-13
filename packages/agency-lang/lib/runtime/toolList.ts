import { AgencyFunction } from "./agencyFunction.js";
import { findIntrinsic } from "./intrinsicTools.js";
import type { Tool } from "./promptRequest.js";
import { assertUniqueToolNames } from "./toolInvocation.js";

/** A tool list after the checks every list gets before it reaches a
 *  provider. See docs/dev/runtime/tool-lists.md. */
export type CheckedToolList = {
  /** Every function in the list, removed ones included. */
  all: AgencyFunction[];
  /** The functions still offered. */
  offered: AgencyFunction[];
  /** The definitions sent to the provider, one per offered function that has one. */
  definitions: Tool[];
};

/**
 * Check a tool list: every entry is an Agency function, each offered one can
 * be shown to a model, and no two share a name. `removedTools` are the names
 * the loop took away after repeated failures or rejections; they stay in
 * `all`, so a call that started before the removal still finds its handler.
 * An intrinsic tool (the stdlib saveDraft) gets a definition built from
 * `draftSchema`, the schema of the enclosing def's return type.
 */
export function checkToolList(
  entries: unknown[],
  removedTools: string[],
  draftSchema: unknown,
): CheckedToolList {
  const all = entries.map((entry) => {
    if (!AgencyFunction.isAgencyFunction(entry)) {
      const receivedType = entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry;
      throw new TypeError(
        `Invalid tool in clientConfig.tools. Expected an AgencyFunction instance, but received ${receivedType}.`,
      );
    }
    return entry;
  });
  // Removed tools are never shown to the model, so they must not fail the
  // call with a backstop error for a block they would never be asked to run.
  const offered = all.filter((fn) => !removedTools.includes(fn.name));
  // The runtime backstop for what the compiler cannot see (a list built at
  // run time, hand-written TypeScript): fail before the model sees a schema,
  // not deep inside a call.
  for (const fn of offered) {
    fn.validateForLLM();
  }
  const definitions = offered
    .filter((fn) => fn.toolDefinition)
    .map(
      (fn) =>
        findIntrinsic(fn)?.buildDefinition({
          draftSchema,
          fn,
        }) ?? fn.toolDefinition!,
    );
  // Duplicate names reach the provider as an opaque 400 with no request in
  // the statelog. See assertUniqueToolNames.
  assertUniqueToolNames(definitions);
  return { all, offered, definitions };
}

/** True when `a` and `b` are the same function: the same registered name
 *  in the same module. A `.partial()` or `.rename()` of a function is the
 *  same function. */
export function sameFunction(a: AgencyFunction, b: AgencyFunction): boolean {
  return a.registeredName === b.registeredName && a.module === b.module;
}

/** Refuse a hidden tool that shares its name with a different offered
 *  function: the provider would see one name for two tools. */
export function assertNoHiddenNameClash(offered: AgencyFunction[], hidden: AgencyFunction[]): void {
  for (const fn of offered) {
    const clash = hidden.find((h) => h.name === fn.name && !sameFunction(h, fn));
    if (clash) {
      throw new Error(
        `The hidden tool "${clash.name}" (from ${clash.module}) has the same name as a ` +
          `different tool offered to this llm() call (from ${fn.module}). Tool names must ` +
          `be unique across the offered and hidden lists. Give one of them a distinct name ` +
          `with .rename("...").`,
      );
    }
  }
}
