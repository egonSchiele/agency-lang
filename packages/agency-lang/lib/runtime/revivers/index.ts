import { BaseReviver } from "./baseReviver.js";
import { fieldTagsOf, secretFields, secretsAreHidden } from "../state/shadowMetadata.js";
import { SetReviver } from "./setReviver.js";
import { MapReviver } from "./mapReviver.js";
import { DateReviver } from "./dateReviver.js";
import { RegExpReviver } from "./regExpReviver.js";
import { URLReviver } from "./urlReviver.js";
import { ErrorReviver } from "./errorReviver.js";
import { FunctionRefReviver } from "./functionRefReviver.js";
import { PlainRecordReviver } from "./plainRecordReviver.js";
import { TaggedReviver } from "./taggedReviver.js";
import { isPlainObjectOrArray } from "../state/tagSymbol.js";
import {
  idOf,
  restoredById,
  wasBuiltByReviver,
  type ObjectIds,
  type RestoreTable,
} from "./objectIds.js";

export const functionRefReviver = new FunctionRefReviver();
const plainRecordReviver = new PlainRecordReviver();

const revivers: BaseReviver<any>[] = [
  new SetReviver(),
  new MapReviver(),
  new DateReviver(),
  new RegExpReviver(),
  new URLReviver(),
  new ErrorReviver(),
  new TaggedReviver(),
  functionRefReviver,
  plainRecordReviver,
];

const reviversByName: Record<string, BaseReviver<any>> = {};
for (const r of revivers) {
  reviversByName[r.nativeTypeName()] = r;
}

// For live values only. Text that is already tagged, such as a stored
// checkpoint, must not go through it again: it would escape the tags.
//
// Must be a regular function (not arrow) so `this` is the parent object.
// When value is a primitive but this[key] is an object, it means toJSON()
// was called (Date, URL). Fall back to this[key] to get the raw value.
export function nativeTypeReplacer(this: any, key: string, value: unknown): unknown {
  let raw: unknown;
  if (typeof value === "object" && value !== null) {
    raw = value;
  } else {
    // Primitives: fall back to this[key] to handle toJSON() conversion (Date, URL)
    raw = key === "" ? value : this[key];
  }
  if (raw === null) return value;
  if (typeof raw !== "object") return value;
  for (const r of revivers) {
    if (r.isInstance(raw)) {
      return r.serialize(raw);
    }
  }
  return value;
}

/** The tag around a list or a plain object written with its ID. */
const SHARED = "Shared";

/** How many objects deep a value written with IDs can be, each inside the
 *  one before. A restore reads a checkpoint with a `JSON.parse` reviver,
 *  which runs out of stack at about 1,300. A value past this limit is
 *  refused when it is written, so a program never pauses on a question
 *  whose answer it could not resume from. */
const DEEPEST_OBJECTS = 1000;

/** The same limit in levels of JSON: the record the write wraps its value
 *  in, then a tag and its contents for each object. */
const DEEPEST_LEVELS = 1 + 2 * DEEPEST_OBJECTS;

function cannotSave(name: string | undefined, why: string): Error {
  const what = name === undefined ? "a value" : JSON.stringify(name);
  return new Error(`Cannot save ${what} in a checkpoint: ${why}`);
}

/** The replacer for one write that stores each object's ID with it. A list
 *  or a plain object is wrapped in a `Shared` tag, and a value a reviver
 *  writes as a tag gets an `id` field. `rootHolder` is the record the write
 *  wraps its value in, which is not the program's. */
function replacerWithIds(ids: ObjectIds, rootHolder: object, name: string | undefined) {
  /** What the write is inside: each record `JSON.stringify` is walking,
   *  with the program's object it was written for. `isWrapper` marks a
   *  `Shared` tag this write made. */
  const open: { walking: object; object: object | null; isWrapper: boolean }[] = [];

  const enter = (walking: object, object: object | null, isWrapper = false) => {
    open.push({ walking, object, isWrapper });
    if (open.length > DEEPEST_LEVELS) {
      throw cannotSave(
        name,
        `it is nested too deeply. A checkpoint can hold objects up to about ` +
          `${DEEPEST_OBJECTS} deep, each inside the one before.`,
      );
    }
    return walking;
  };

  return function (this: any, key: string, value: unknown): unknown {
    while (open.length > 0 && open[open.length - 1].walking !== this) {
      open.pop();
    }

    const held: unknown = this[key];
    const raw = typeof value === "object" && value !== null ? value : held;
    if (typeof raw !== "object" || raw === null) {
      return value;
    }
    if (raw === rootHolder) {
      return enter(raw, null);
    }
    // The contents of a `Shared` tag, which the step above this one wrapped.
    if (open.at(-1)?.isWrapper && key === "value") {
      return enter(raw, null);
    }

    // `toJSON` has already run, so `value` can be a new record each time.
    // The object the program holds is the one in the holder's field.
    const object = typeof held === "object" && held !== null ? held : raw;
    const built = wasBuiltByReviver(raw);
    if (!built && open.some((entry) => entry.object === object)) {
      throw cannotSave(
        name,
        `it contains itself. A checkpoint cannot hold an object, a Set, a Map or a function ` +
          `that contains itself.`,
      );
    }

    // Only a checkpoint write hides secrets, and only a value a list holds
    // can have lost a mark to one of the list's methods.
    if (secretsAreHidden() && open.some((entry) => Array.isArray(entry.object))) {
      const secret = secretFields(fieldTagsOf(raw))[0];
      if (secret !== undefined) {
        throw cannotSave(
          name,
          `a list in it holds a record whose field ${JSON.stringify(secret.name)} is the secret ` +
            `${secret.mark.name}. A list cannot hold a secret. Keep the record outside the list.`,
        );
      }
    }

    for (const reviver of revivers) {
      if (!reviver.isInstance(raw)) {
        continue;
      }
      const tag = reviver.serialize(raw);
      if (!built && (reviver.hasIdentity === undefined || reviver.hasIdentity(raw))) {
        tag.id = idOf(ids, object);
      }
      return enter(tag, built ? null : object);
    }
    if (built) {
      return enter(raw, null);
    }
    // An object whose `toJSON` gave text or a number is stored as that.
    if (typeof value !== "object" || value === null) {
      return value;
    }

    const wrapper = { __nativeType: SHARED, id: idOf(ids, object), value };
    return enter(wrapper, object, true);
  };
}

/** Whether two live values are the same once written to a checkpoint. */
export function storedAlike(a: unknown, b: unknown): boolean {
  return JSON.stringify(a, nativeTypeReplacer) === JSON.stringify(b, nativeTypeReplacer);
}

/** The reviver for one read. With a table, a value stored with an ID is
 *  built once, and every later copy of that ID gives the same object. */
function reviverWith(table: RestoreTable | undefined) {
  return function (_key: string, value: unknown): unknown {
    if (
      value &&
      typeof value === "object" &&
      Object.prototype.hasOwnProperty.call(value, "__nativeType")
    ) {
      const v = value as Record<string, unknown>;
      if (v.__nativeType === SHARED && typeof v.id === "number" && "value" in v) {
        return restoredById(table, v.id, () => v.value, storedAlike);
      }
      const r = reviversByName[v.__nativeType as string];
      if (r && r.validate(v)) {
        return restoredById(table, v.id, () => r.revive(v), storedAlike);
      }
    }
    return value;
  };
}

export const nativeTypeReviver = reviverWith(undefined);

/** `value` as plain JSON, the form a checkpoint stores: a Set, a Date, or a
 *  function is written as its tag, and saving the result with
 *  `JSON.stringify` loses nothing. `reviveNative` is the way back.
 *
 *  With `ids`, each object is stored with its ID, so a restore can give two
 *  places that held one object the same object back. `name` is what an
 *  error calls the value. A copy is made with no `ids`, so it never carries
 *  the ID of the object it was copied from. */
export function toTaggedJSON<T>(value: T, ids?: ObjectIds, name?: string): T {
  // Wrapped because the replacer tells a Date from its text by looking at
  // the object that holds it, and so that `undefined` passes through.
  const holder = { value };
  const replacer = ids === undefined ? nativeTypeReplacer : replacerWithIds(ids, holder, name);
  return JSON.parse(JSON.stringify(holder, replacer)).value;
}

/** A record of variables in the form a checkpoint stores: each value as
 *  `toTaggedJSON` writes it, under the same name. The record itself is the
 *  runtime's and gets no ID. A variable named in `withoutIds` holds one of
 *  the runtime's own records, and is written with none either. */
export function toTaggedRecord(
  record: Record<string, unknown>,
  ids?: ObjectIds,
  withoutIds: string[] = [],
): Record<string, any> {
  const tagged: Record<string, unknown> = {};
  for (const name of Object.keys(record)) {
    const value = toTaggedJSON(record[name], withoutIds.includes(name) ? undefined : ids, name);
    // As `JSON.stringify` does for a field of a record.
    if (value !== undefined) {
      tagged[name] = value;
    }
  }
  return tagged;
}

/** Live values from `toTaggedJSON`'s output. Once for each `toTaggedJSON`: a
 *  second pass would take a program's own record for a tag. Every part of
 *  one checkpoint is read with the same `table`. */
export function reviveNative<T>(tagged: T, table?: RestoreTable): T {
  return JSON.parse(JSON.stringify(tagged), reviverWith(table));
}

/** A stored value with its object IDs taken out: each list and object is
 *  where its `Shared` tag was, and no other tag has an `id`. This is the form
 *  `toTaggedJSON` writes when it is given no IDs.
 *
 *      { __nativeType: "Shared", id: 7, value: ["milk"] }   →   ["milk"]
 *      { __nativeType: "Set", id: 8, values: ["milk"] }     →   { __nativeType: "Set", values: ["milk"] }
 *
 *  For code that reads a stored checkpoint to show it or to compare two of
 *  them. A restore must not use it, because the IDs are how a restore knows
 *  that two places held one object. A program's own field called `id` is
 *  kept: in a stored value, a program's record that has a `__nativeType` key
 *  is escaped (`PlainRecordReviver`), so only a tag has both keys. */
export function storedWithoutIds<T>(stored: T): T {
  if (Array.isArray(stored)) {
    return stored.map((item) => storedWithoutIds(item)) as T;
  }
  // A stop inside a tool call shows a checkpoint that still holds live
  // values, such as a Date. Those are not stored values, and are left alone.
  if (!isPlainObjectOrArray(stored)) {
    return stored;
  }
  const record = stored as Record<string, unknown>;
  const isTag = typeof record.__nativeType === "string";
  if (isTag && record.__nativeType === SHARED) {
    return storedWithoutIds(record.value) as T;
  }
  const plain: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isTag && key === "id") {
      continue;
    }
    plain[key] = storedWithoutIds(value);
  }
  return plain as T;
}

/** A value from a stored checkpoint as text for a person: a list or an
 *  object is shown without its object ID, and a record the checkpoint holds
 *  escaped is shown as the program has it. The other tags are shown as they
 *  are stored, without their IDs. */
export function taggedValueText(tagged: unknown): string {
  const text = JSON.stringify(storedWithoutIds(tagged), (_key, value: unknown) => {
    const record = value as Record<string, unknown>;
    const escaped =
      plainRecordReviver.isInstance(value) &&
      record.__nativeType === plainRecordReviver.nativeTypeName() &&
      plainRecordReviver.validate(record);
    return escaped ? plainRecordReviver.revive(record) : value;
  });
  return text ?? String(tagged);
}
