import { getRuntimeContext } from "../runtime/asyncContext.js";
import type { Run } from "../runtime/asyncContext.js";
import {
  SECRET_MARK,
  secretMarkOf,
  secretTags,
  setTagsAt,
  tagsAt,
  tagsAtForWrite,
  type TagSubject,
} from "../runtime/state/shadowMetadata.js";
import { GlobalStore } from "../runtime/state/globalStore.js";

/**
 * The location these functions change: the variable or field the caller
 * passed as the first argument.
 *
 *     tag(first, "source", "guide")     // the location is `first`
 *
 * The compiler sends it with a call to a function of `std::tag`
 * (`CallTags.subject`). A call with no location to name, such as
 * `tag("literal", ...)` or a model calling `tag` as a tool, gets a location
 * of its own, so it still returns the tags it set.
 */
/** The location the caller named, for a function that only reads. A call
 *  that names none (a literal, a computed value, a call made by a model)
 *  reads an empty location. */
function subjectOf(run: Run): TagSubject {
  return run.tagPass?.subject ?? [{}, "value"];
}

/** The location the caller named, for a function that changes its tags.
 *  With no location there is nothing to change, and saying so beats
 *  returning tags that were never stored. */
function subjectToChange(run: Run, functionName: string): TagSubject {
  const subject = run.tagPass?.subject;
  if (subject === undefined) {
    throw new Error(
      `${functionName}() needs a variable, a record field or a list item as its first argument. ` +
        `A tag belongs to the place a value is stored, and this call names no place: ` +
        `its first argument is a literal, a computed value or a static, or the call was not written as ${functionName}(...) in Agency code.`,
    );
  }
  return subject;
}

function snapshot([container, key]: TagSubject): Record<string, unknown> {
  // Shallow on purpose: a tag whose value is itself an object is returned
  // by reference. Callers must not mutate nested tag values.
  // The mark of a global secret is kept among the tags and is not one of
  // them: a program cannot see, set or remove it.
  const { [SECRET_MARK]: _mark, ...tags } = { ...tagsAt(container, key) };
  return tags;
}

function assertNotReserved(key: string): void {
  if (key === SECRET_MARK) {
    throw new Error(`"${SECRET_MARK}" is reserved and cannot be used as a tag.`);
  }
}

/** The marker for a `redact` tag's value: a string is the label shown in
 *  the logs, and anything else means the default marker. */
function redactLabel(val: unknown): string | undefined {
  return typeof val === "string" && val !== "" ? val : undefined;
}

/** Attach a tag to the caller's variable and return its current tags. The
 *  `redact` tag also hides the value in the logs, so `tag(x, "redact", true)`
 *  and `redact(x)` mean the same thing. */
export function _tag(value: unknown, key: string, val: unknown): Record<string, unknown> {
  assertNotReserved(key);
  const run = getRuntimeContext();
  const subject = subjectToChange(run, "tag");
  tagsAtForWrite(subject[0], subject[1])[key] = val;
  if (key === GlobalStore.REDACT_TAG) {
    run.globals.markRedacted(value, redactLabel(val));
  }
  return snapshot(subject);
}

/** Merge tags into the caller's variable and return its current tags. */
export function _setTags(value: unknown, tags: Record<string, unknown>): Record<string, unknown> {
  const run = getRuntimeContext();
  const subject = subjectToChange(run, "setTags");
  Object.keys(tags).forEach(assertNotReserved);
  const record = tagsAtForWrite(subject[0], subject[1]);
  for (const key of Object.keys(tags)) record[key] = tags[key];
  if (GlobalStore.REDACT_TAG in tags) {
    run.globals.markRedacted(value, redactLabel(tags[GlobalStore.REDACT_TAG]));
  }
  return snapshot(subject);
}

/** Return a shallow copy of the variable's tags, or {} if none. */
export function _getTags(_value: unknown): Record<string, unknown> {
  return snapshot(subjectOf(getRuntimeContext()));
}

/**
 * Mark a value for statelog redaction and return the variable's tags. Two
 * things happen. The variable gets a `redact` tag, which follows copies like
 * any tag. The value is also added to the run's scrub list, which is what
 * the logs consult: a log event holds values, not variables.
 */
export function _redact(value: unknown, label?: string | null): Record<string, unknown> {
  const run = getRuntimeContext();
  const subject = subjectOf(run);
  tagsAtForWrite(subject[0], subject[1])[GlobalStore.REDACT_TAG] = label ?? true;
  run.globals.markRedacted(value, label ?? undefined);
  return snapshot(subject);
}

/** Remove a single tag and return the remaining tags. */
export function _removeTag(_value: unknown, key: string): Record<string, unknown> {
  assertNotReserved(key);
  const subject = subjectToChange(getRuntimeContext(), "removeTag");
  const record = tagsAt(subject[0], subject[1]);
  if (record !== undefined) {
    const { [key]: _removed, ...rest } = record;
    setTagsAt(subject[0], subject[1], rest);
  }
  return snapshot(subject);
}

/** Remove all tags and return the (now empty) tags. */
export function _removeAllTags(_value: unknown): Record<string, unknown> {
  const subject = subjectToChange(getRuntimeContext(), "removeAllTags");
  const mark = secretMarkOf(tagsAt(subject[0], subject[1]));
  setTagsAt(subject[0], subject[1], mark === undefined ? undefined : secretTags(mark));
  return snapshot(subject);
}
