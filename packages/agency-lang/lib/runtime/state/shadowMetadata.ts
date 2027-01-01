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
  /** Where the caller holds the first argument: see `CallTags.subject`. */
  subject?: TagSubject;
  /** The tags of the returned value, written by the function's `return`. */
  result?: TagRecord;
};

/** True once any tag has been set or restored in this process. */
export const shadow = { on: false };

/**
 * The mark of a global secret (`secret KEY = env("KEY")`), kept in the tags
 * of every location the secret was copied to. It names the declaration, so
 * a checkpoint can leave the value out and a restore can put the value of
 * that declaration back. See docs/dev/runtime/global-secrets.md.
 *
 * It lives among the tags so that every copy `std::tag` tags follow also
 * carries the mark. The functions of `std::tag` do not show it and cannot
 * set or remove it.
 */
export const SECRET_MARK = "__secret";

/** Which declaration a marked location holds the value of. */
export type SecretMark = { module: string; name: string };

/** The value of each secret that was present, by module and then by name. */
export type SecretValues = Record<string, Record<string, string>>;

export function secretMarkOf(record: TagRecord | undefined): SecretMark | undefined {
  const mark = record?.[SECRET_MARK];
  if (!isObject(mark)) {
    return undefined;
  }
  const { module, name } = mark as Partial<SecretMark>;
  return typeof module === "string" && typeof name === "string" ? { module, name } : undefined;
}

export function secretTags(mark: SecretMark): TagRecord {
  return { [SECRET_MARK]: { module: mark.module, name: mark.name } };
}

/** A list was about to hold a secret. List methods such as `sort` move
 *  values and leave tags behind, so a secret in a list would lose its mark
 *  and be saved as plain text. */
export class SecretInListError extends Error {
  constructor(mark: SecretMark) {
    super(
      `A list cannot hold the secret ${mark.name}. Put it in a record field instead: ` +
        `a list's methods move values without their marks, and the secret would be ` +
        `saved in a checkpoint as plain text.`,
    );
    this.name = "SecretInListError";
  }
}

/**
 * How secrets are written and read while one checkpoint is. Both are set
 * for the length of one synchronous call and cleared after it, so two runs
 * never see each other's.
 *
 * `hide`: a checkpoint is being written. A marked location is written as
 * null. A copy made for a fork branch is not a checkpoint, and keeps its
 * values.
 *
 * `fill`: a checkpoint is being restored with these values. A marked
 * location gets the value of its declaration.
 */
const secretsIO: { hide: boolean; fill: SecretValues | undefined } = {
  hide: false,
  fill: undefined,
};

/** True while a checkpoint is being written. */
export function secretsAreHidden(): boolean {
  return secretsIO.hide;
}

export function withSecretsHidden<T>(write: () => T): T {
  const was = secretsIO.hide;
  secretsIO.hide = true;
  try {
    return write();
  } finally {
    secretsIO.hide = was;
  }
}

export function withSecretsFilled<T>(values: SecretValues | undefined, read: () => T): T {
  const was = secretsIO.fill;
  secretsIO.fill = values;
  try {
    return read();
  } finally {
    secretsIO.fill = was;
  }
}

/** The value a restore gives a location with `mark`. */
function filledValue(mark: SecretMark): string {
  const value = secretsIO.fill?.[mark.module]?.[mark.name];
  if (typeof value !== "string") {
    throw new Error(
      `The checkpoint holds a copy of the secret ${mark.name} from ${mark.module}, ` +
        `and that secret has no value in this run.`,
    );
  }
  return value;
}

/**
 * `values` as a checkpoint stores them: a copy in which each location
 * marked as a secret holds null. Returns `values` itself when nothing is
 * hidden. `fields` are the tags of its fields.
 */
export function withoutSecrets<T extends object>(values: T, fields: FieldTags | undefined): T {
  if (!secretsIO.hide || fields === undefined) {
    return values;
  }
  const marked = Object.keys(fields).filter((name) => secretMarkOf(fields[name]) !== undefined);
  if (marked.length === 0) {
    return values;
  }
  const copy = (Array.isArray(values) ? [...values] : { ...values }) as Record<string, unknown>;
  for (const name of marked) {
    copy[name] = null;
  }
  return copy as T;
}

/** The names in `fields` that are marked as a secret, with their marks. */
export function secretFields(fields: FieldTags | undefined): { name: string; mark: SecretMark }[] {
  const found: { name: string; mark: SecretMark }[] = [];
  for (const name of Object.keys(fields ?? {})) {
    const mark = secretMarkOf(fields![name]);
    if (mark !== undefined) found.push({ name, mark });
  }
  return found;
}

/** Give each marked field of `values` the value of its declaration, when a
 *  restore is filling (`withSecretsFilled`). `fields` are its stored tags. */
export function fillSecrets(values: unknown, fields: unknown): void {
  if (secretsIO.fill === undefined || !isObject(values) || !isObject(fields)) {
    return;
  }
  for (const { name, mark } of secretFields(fields as FieldTags)) {
    (values as Record<string, unknown>)[name] = filledValue(mark);
  }
}

/**
 * Every location marked as a secret inside `value`: its own fields, and
 * the fields of each record and list reachable from it. `underList` is
 * true for a location that is inside a list, at any depth.
 */
export function eachSecretIn(
  value: unknown,
  visit: (
    container: Record<string, unknown>,
    name: string,
    mark: SecretMark,
    underList: boolean,
  ) => void,
  underList = false,
  seen: object[] = [],
): void {
  if (typeof value !== "object" || value === null || seen.includes(value)) {
    return;
  }
  const isList = Array.isArray(value);
  if (!isList && Object.getPrototypeOf(value) !== Object.prototype) {
    return;
  }
  seen.push(value);
  const container = value as Record<string, unknown>;
  for (const { name, mark } of secretFields(fieldTagsOf(value))) {
    visit(container, name, mark, underList || isList);
  }
  for (const name of Object.keys(container)) {
    eachSecretIn(container[name], visit, underList || isList, seen);
  }
}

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
  if (Array.isArray(container)) {
    const mark = secretMarkOf(record);
    if (mark !== undefined) {
      throw new SecretInListError(mark);
    }
  }
  shadow.on = true;
  entryFor(container).fields[name] = copyOf(record);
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

/** Put stored field tags on `container`, which a restore has just built.
 *  A field marked as a secret also gets its value back (`fillSecrets`). */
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
  fillSecrets(container, stored);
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
