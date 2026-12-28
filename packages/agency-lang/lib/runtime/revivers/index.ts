import { BaseReviver } from "./baseReviver.js";
import { SetReviver } from "./setReviver.js";
import { MapReviver } from "./mapReviver.js";
import { DateReviver } from "./dateReviver.js";
import { RegExpReviver } from "./regExpReviver.js";
import { URLReviver } from "./urlReviver.js";
import { ErrorReviver } from "./errorReviver.js";
import { FunctionRefReviver } from "./functionRefReviver.js";
import { PlainRecordReviver } from "./plainRecordReviver.js";
import { TaggedReviver } from "./taggedReviver.js";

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

export function nativeTypeReviver(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    Object.prototype.hasOwnProperty.call(value, "__nativeType")
  ) {
    const v = value as Record<string, unknown>;
    const r = reviversByName[v.__nativeType as string];
    if (r && r.validate(v)) {
      return r.revive(v);
    }
  }
  return value;
}

/** `value` as plain JSON, the form a checkpoint stores: a Set, a Date, or a
 *  function is written as its tag, and saving the result with
 *  `JSON.stringify` loses nothing. `reviveNative` is the way back. */
export function toTaggedJSON<T>(value: T): T {
  // Wrapped because the replacer tells a Date from its text by looking at
  // the object that holds it, and so that `undefined` passes through.
  return JSON.parse(JSON.stringify({ value }, nativeTypeReplacer)).value;
}

/** Live values from `toTaggedJSON`'s output. Once for each `toTaggedJSON`: a
 *  second pass would take a program's own record for a tag. */
export function reviveNative<T>(tagged: T): T {
  return JSON.parse(JSON.stringify(tagged), nativeTypeReviver);
}

/** A value from a stored checkpoint as text for a person: a record the
 *  checkpoint holds escaped is shown as the program has it. The other tags
 *  are shown as they are stored. */
export function taggedValueText(tagged: unknown): string {
  const text = JSON.stringify(tagged, (_key, value: unknown) => {
    const record = value as Record<string, unknown>;
    const escaped =
      plainRecordReviver.isInstance(value) &&
      record.__nativeType === plainRecordReviver.nativeTypeName() &&
      plainRecordReviver.validate(record);
    return escaped ? plainRecordReviver.revive(record) : value;
  });
  return text ?? String(tagged);
}
