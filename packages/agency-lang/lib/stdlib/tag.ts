import { getRuntimeContext } from "../runtime/asyncContext.js";
import type { Run } from "../runtime/asyncContext.js";
import {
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
function subjectOf(run: Run): TagSubject {
  return run.tagPass?.subject ?? [{}, "value"];
}

function snapshot([container, key]: TagSubject): Record<string, unknown> {
  // Shallow on purpose: a tag whose value is itself an object is returned
  // by reference. Callers must not mutate nested tag values.
  return { ...tagsAt(container, key) };
}

/** Attach a tag to the caller's variable and return its current tags. */
export function _tag(_value: unknown, key: string, val: unknown): Record<string, unknown> {
  const subject = subjectOf(getRuntimeContext());
  tagsAtForWrite(subject[0], subject[1])[key] = val;
  return snapshot(subject);
}

/** Attach every key/value in `tags`, then return the current tags. */
export function _setTags(_value: unknown, tags: Record<string, unknown>): Record<string, unknown> {
  const subject = subjectOf(getRuntimeContext());
  const record = tagsAtForWrite(subject[0], subject[1]);
  for (const key of Object.keys(tags)) record[key] = tags[key];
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
  const subject = subjectOf(getRuntimeContext());
  const record = tagsAt(subject[0], subject[1]);
  if (record !== undefined) {
    const { [key]: _removed, ...rest } = record;
    setTagsAt(subject[0], subject[1], rest);
  }
  return snapshot(subject);
}

/** Remove all tags and return the (now empty) tags. */
export function _removeAllTags(_value: unknown): Record<string, unknown> {
  const subject = subjectOf(getRuntimeContext());
  setTagsAt(subject[0], subject[1], undefined);
  return snapshot(subject);
}
