import { getRuntimeContext } from "../runtime/asyncContext.js";
import type { Run } from "../runtime/asyncContext.js";
import {
  setTagsAt,
  shadow,
  tagsAt,
  tagsAtForWrite,
  type TagSubject,
} from "../runtime/state/shadowMetadata.js";
import { GlobalStore } from "../runtime/state/globalStore.js";

// A program that imports `std::tag` loads this file, and only such a program
// can set a tag. Tags are followed from here on. Turning this on at the first
// `tag()` call is too late: the caller of a function decides whether to
// collect tags before the function runs, so a first tag set inside a called
// function would be lost on the way back.
shadow.on = true;

/**
 * The name every function in `stdlib/tag.agency` gives its first parameter.
 * The functions below change the tags of that parameter, in the frame of the
 * Agency function that called them:
 *
 *     export def tag(value: any, key: string, val: any = true): any {
 *       _tag(value, key, val)      // tags `value`, this function's parameter
 *       return value               // the return carries the tag to the caller
 *     }
 *
 * So the compiler needs to know nothing about `std::tag`. The argument's
 * tags arrive on the parameter like any argument's, and the new tags leave
 * with the returned value like any returned variable's.
 */
const SUBJECT_PARAMETER = "value";

/** The parameter `value` of the `std::tag` function that is running. A
 *  TypeScript call pushes no frame, so the last frame is that function's. */
function ownParameter(run: Run): TagSubject {
  const frame = run.stack.lastFrame();
  if (frame === undefined) {
    throw new Error("A std::tag function was called outside an Agency function.");
  }
  return [frame.args, SUBJECT_PARAMETER];
}

/** The marker for a `redact` tag's value: a string is the label shown in
 *  the logs, and anything else means the default marker. */
function redactLabel(val: unknown): string | undefined {
  return typeof val === "string" && val !== "" ? val : undefined;
}

/** Set one tag on the parameter. The `redact` tag also hides the value in
 *  the logs, so `tag(x, "redact", true)` and `redact(x)` mean the same. */
export function _tag(value: unknown, key: string, val: unknown): void {
  const run = getRuntimeContext();
  const [container, name] = ownParameter(run);
  tagsAtForWrite(container, name)[key] = val;
  if (key === GlobalStore.REDACT_TAG) {
    run.globals.markRedacted(value, redactLabel(val));
  }
}

/** Merge tags into the parameter's. */
export function _setTags(value: unknown, tags: Record<string, unknown>): void {
  const run = getRuntimeContext();
  const [container, name] = ownParameter(run);
  const record = tagsAtForWrite(container, name);
  for (const key of Object.keys(tags)) {
    record[key] = tags[key];
  }
  if (GlobalStore.REDACT_TAG in tags) {
    run.globals.markRedacted(value, redactLabel(tags[GlobalStore.REDACT_TAG]));
  }
}

/** A shallow copy of the parameter's tags, or {} if it has none. A tag
 *  whose value is an object is returned by reference. */
export function _getTags(_value: unknown): Record<string, unknown> {
  const [container, name] = ownParameter(getRuntimeContext());
  return { ...tagsAt(container, name) };
}

/**
 * Mark a value for statelog redaction. Two things happen. The parameter
 * gets a `redact` tag, which follows copies like any tag. The value is also
 * added to the run's scrub list, which is what the logs consult: a log event
 * holds values, not variables.
 */
export function _redact(value: unknown, label?: string | null): void {
  const run = getRuntimeContext();
  const [container, name] = ownParameter(run);
  tagsAtForWrite(container, name)[GlobalStore.REDACT_TAG] = label ?? true;
  run.globals.markRedacted(value, label ?? undefined);
}

/** Remove one tag from the parameter. */
export function _removeTag(_value: unknown, key: string): void {
  const [container, name] = ownParameter(getRuntimeContext());
  const record = tagsAt(container, name);
  if (record !== undefined) {
    const { [key]: _removed, ...rest } = record;
    setTagsAt(container, name, rest);
  }
}

/** Remove every tag from the parameter. */
export function _removeAllTags(_value: unknown): void {
  const [container, name] = ownParameter(getRuntimeContext());
  setTagsAt(container, name, undefined);
}
