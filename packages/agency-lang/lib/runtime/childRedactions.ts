/**
 * `redact()` marks on the arguments of a `run()` child.
 *
 * A mark lives in the parent's globals, or on the parent's object, and
 * neither crosses to another process. So the parent says which arguments are
 * marked, and the child marks them again before it logs anything.
 */
import type { GlobalStore } from "./state/globalStore.js";

/** One marked part of a child's arguments, as the parent sends it. An object
 *  or an array is named by where it is, since the child gets a copy of it. A
 *  string, number or boolean is sent as its value, since a marked string can
 *  also be inside a longer one. */
export type ArgRedaction = { label?: string } & (
  { path: string[] } | { value: string | number | boolean }
);

/** A value for the child to mark. */
export type RedactionMark = { value: unknown; label?: string };

function isRef(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Every marked part of `args`, by the marks in the parent's `globals`. */
export function argRedactions(
  args: Record<string, unknown>,
  globals: GlobalStore | undefined,
): ArgRedaction[] {
  if (globals === undefined || !globals.hasAnyRedaction()) {
    return [];
  }
  const found: ArgRedaction[] = [];
  const visit = (value: unknown, path: string[]): void => {
    if (typeof value === "string") {
      found.push(...globals.redactedStringsIn(value));
      return;
    }
    const label = globals.redactionReplacement(value);
    if (!isRef(value)) {
      if (label !== undefined && (typeof value === "number" || typeof value === "boolean")) {
        found.push({ value, label });
      }
      return;
    }
    if (label !== undefined) {
      found.push({ path, label });
    }
    for (const [key, child] of Object.entries(value)) {
      visit(child, [...path, key]);
    }
  };
  visit(args, []);
  return found;
}

/** The values in the child's own copy of `args` that `redactions` name. */
export function redactionMarks(
  args: Record<string, unknown>,
  redactions: ArgRedaction[],
): RedactionMark[] {
  return redactions.map((redaction) => {
    if ("value" in redaction) {
      return { value: redaction.value, label: redaction.label };
    }
    const value = redaction.path.reduce<unknown>(
      (current, key) => (isRef(current) ? current[key] : undefined),
      args,
    );
    return { value, label: redaction.label };
  });
}
