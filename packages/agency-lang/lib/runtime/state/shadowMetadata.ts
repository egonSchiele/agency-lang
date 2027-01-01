/**
 * Shadow metadata: tags kept beside a variable, an argument or a field, and
 * not on the value in it.
 *
 *     const first = "Paris"
 *     const second = "Paris"
 *     tag(first, "source", "guide")
 *     const copy = first
 *
 * `first` and `copy` have the tag. `second` holds an equal string and has
 * none, because it was never copied from `first`.
 *
 * A location is an object and a key in it. A local variable is a key in its
 * frame's `locals`, an argument a key in `args`, a global a key in its
 * module's record, and a field a key in the record or list that holds it. So
 * two names for one record share the tags of its fields, and each name has
 * its own tags.
 *
 * Generated code calls the functions here after each assignment. They are
 * reached only when `shadow.on` is true, which it is once any tag has been
 * set in this process, so a program that uses no tags pays for one check.
 * See docs/dev/runtime/shadow-metadata.md.
 */

/** The tags of one location. A record with no prototype, so a tag named
 *  `__proto__` is stored like any other. */
export type TagRecord = Record<string, unknown>;

/** The tags of an object's fields, by field name or list index. */
export type FieldTags = Record<string, TagRecord>;

/** What is kept for one object. `redact` is the log marker for the object
 *  as a whole, set by `redact(record)`. It is apart from `fields` because a
 *  log event holds the object, not the variable it came from. */
type ShadowEntry = { fields: FieldTags; redact?: string | true };

/** A location: the object that holds a value, and the key it is under. */
export type TagSubject = [container: object, key: string | number];

/**
 * What one call carries between its caller and the function's frame. Each
 * call has its own, on the run the call is made under, so two calls that
 * return at the same moment cannot read each other's tags.
 */
export type TagPass = {
  /** The tags of each argument, by parameter name. Taken by the frame when
   *  it is set up. */
  args?: Record<string, TagRecord>;
  /** The tags of the returned value, written by the function's `return`. */
  result?: TagRecord;
};

/** True once any tag has been set or restored in this process. */
export const shadow = { on: false };

/** A `WeakMap`, where the code guidelines ask for an object: a plain object
 *  cannot have an object as a key, and a frozen record cannot take a
 *  property. */
const entries = new WeakMap<object, ShadowEntry>();

function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function entryFor(container: object): ShadowEntry {
  let entry = entries.get(container);
  if (entry === undefined) {
    entry = { fields: emptyRecord<TagRecord>() };
    entries.set(container, entry);
  }
  return entry;
}

function copyOf(record: TagRecord): TagRecord {
  return Object.assign(emptyRecord<unknown>(), record);
}

/** The tags at a location, or undefined. The record is the stored one:
 *  callers that keep it must copy it. */
export function tagsAt(container: unknown, key: string | number): TagRecord | undefined {
  if (!shadow.on || !isObject(container)) {
    return undefined;
  }
  return entries.get(container)?.fields[String(key)];
}

/** Write `record` at a location, replacing what was there. With no record,
 *  or an empty one, the location is left with no tags. The location gets
 *  its own copy, so a later tag on it does not reach the source. */
export function setTagsAt(
  container: unknown,
  key: string | number,
  record: TagRecord | undefined,
): void {
  if (!isObject(container)) {
    return;
  }
  const name = String(key);
  if (record === undefined || Object.keys(record).length === 0) {
    const fields = entries.get(container)?.fields;
    if (fields !== undefined) {
      delete fields[name];
    }
    return;
  }
  shadow.on = true;
  entryFor(container).fields[name] = copyOf(record);
}

/**
 * Store a value at a location together with its tags. Runtime code that
 * writes a variable uses this and never a bare `container[key] = value`,
 * which would leave the tags of the old value on the new one.
 *
 * Pass the tags the new value has: `undefined` for a value that is new, the
 * tags of the place it was copied from for a copy.
 */
export function storeWithTags(
  container: Record<string, unknown>,
  key: string,
  value: unknown,
  tags: TagRecord | undefined,
): void {
  container[key] = value;
  if (shadow.on) {
    setTagsAt(container, key, tags);
  }
}

/** The record to add a tag to at a location, made if it is not there. */
export function tagsAtForWrite(container: object, key: string | number): TagRecord {
  shadow.on = true;
  const fields = entryFor(container).fields;
  const name = String(key);
  fields[name] = fields[name] ?? emptyRecord<unknown>();
  return fields[name];
}

/** The tags of every field of `container`, or undefined when it has none. */
export function fieldTagsOf(container: unknown): FieldTags | undefined {
  if (!shadow.on || !isObject(container)) {
    return undefined;
  }
  const fields = entries.get(container)?.fields;
  return fields !== undefined && Object.keys(fields).length > 0 ? fields : undefined;
}

/** A copy of `fields` a checkpoint can store, or undefined for none. */
export function storedFieldTags(container: unknown): FieldTags | undefined {
  const fields = fieldTagsOf(container);
  if (fields === undefined) {
    return undefined;
  }
  const stored: FieldTags = {};
  for (const name of Object.keys(fields)) {
    Object.defineProperty(stored, name, {
      value: { ...fields[name] },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return stored;
}

/** Put stored field tags on `container`, which a restore has just built. */
export function restoreFieldTags(container: unknown, stored: unknown): void {
  if (!isObject(container) || !isObject(stored)) {
    return;
  }
  for (const name of Object.keys(stored)) {
    const record = (stored as Record<string, unknown>)[name];
    if (isObject(record)) {
      setTagsAt(container, name, record as TagRecord);
    }
  }
}

/** Copy the tags of every field of `source` to the same field of `target`:
 *  what `{ ...source }` and `[...source]` do for the values. `offset` is
 *  where a spread list starts in the list it is spread into. */
export function copyFieldTags(target: unknown, source: unknown, offset = 0): void {
  const fields = fieldTagsOf(source);
  if (fields === undefined) {
    return;
  }
  for (const name of Object.keys(fields)) {
    const key = Array.isArray(source) ? String(Number(name) + offset) : name;
    setTagsAt(target, key, fields[name]);
  }
}

/** The log marker set on an object as a whole, or undefined. */
export function objectRedaction(value: unknown): string | true | undefined {
  if (!shadow.on || !isObject(value)) {
    return undefined;
  }
  return entries.get(value)?.redact;
}

export function setObjectRedaction(value: object, marker: string | true): void {
  shadow.on = true;
  entryFor(value).redact = marker;
}

/** True when a checkpoint has to store something beside `value`. */
export function hasShadowEntry(value: unknown): boolean {
  if (!shadow.on || !isObject(value)) {
    return false;
  }
  const entry = entries.get(value);
  return (
    entry !== undefined && (entry.redact !== undefined || Object.keys(entry.fields).length > 0)
  );
}

/** Give a new frame the tags of its arguments. A frame restored from a
 *  checkpoint keeps the tags it was saved with. Taken once, so code the
 *  function runs without a call of its own cannot take them again. */
export function takeArgTags(
  tagPass: TagPass | undefined,
  frame: { args: Record<string, unknown>; resumed: boolean },
): void {
  const tags = tagPass?.args;
  if (tagPass === undefined || tags === undefined) {
    return;
  }
  tagPass.args = undefined;
  if (frame.resumed) {
    return;
  }
  for (const name of Object.keys(tags)) {
    setTagsAt(frame.args, name, tags[name]);
  }
}

/** Record the tags of the value a function is returning. */
export function returnTags(tagPass: TagPass | undefined, record: TagRecord | undefined): void {
  if (tagPass !== undefined) {
    tagPass.result = record === undefined ? undefined : copyOf(record);
  }
}

/** A record or list literal, after `apply` has tagged its fields. `apply`
 *  is passed only when some tag exists. */
export function literalTags<T>(made: T, apply: ((made: T) => void) | undefined): T {
  if (apply !== undefined) {
    apply(made);
  }
  return made;
}
