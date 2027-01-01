import { BaseReviver } from "./baseReviver.js";
import { isPlainObjectOrArray } from "../state/tagSymbol.js";
import {
  hasShadowEntry,
  objectRedaction,
  restoreFieldTags,
  setObjectRedaction,
  storedFieldTags,
  withoutSecrets,
} from "../state/shadowMetadata.js";
import { builtHere } from "./objectIds.js";

// Keeps what is stored beside a plain object or a list across the JSON round
// trip: the tags of its fields, and its log marker if `redact` was called on
// it (shadowMetadata.ts). Plain objects and lists match no other reviver, so
// registration order is irrelevant.
//
//     { __nativeType: "Tagged", fields: { Authorization: { source: "env" } }, v: { Authorization: "…" } }
export class TaggedReviver implements BaseReviver<object> {
  nativeTypeName(): string {
    return "Tagged";
  }

  isInstance(value: unknown): value is object {
    return hasShadowEntry(value) && isPlainObjectOrArray(value);
  }

  serialize(value: object): Record<string, unknown> {
    // `v` is a new object with nothing stored beside it, so recursing into
    // it cannot match this reviver again. Nested natives and nested tagged
    // values inside `v` recurse normally.
    const fields = storedFieldTags(value);
    // A field that holds a secret is written as null when this is a
    // checkpoint (`withoutSecrets`). The copy is made either way.
    const shown = withoutSecrets(value, fields);
    const copy = shown !== value ? shown : Array.isArray(value) ? [...value] : { ...value };
    const v = builtHere(copy);
    const tag: Record<string, unknown> = { __nativeType: this.nativeTypeName(), v };
    if (fields !== undefined) {
      tag.fields = builtHere(fields);
      for (const name of Object.keys(fields)) builtHere(fields[name]);
    }
    const redact = objectRedaction(value);
    if (redact !== undefined) {
      tag.redact = redact;
    }
    return tag;
  }

  validate(value: Record<string, unknown>): boolean {
    return "v" in value && typeof value.v === "object" && value.v !== null;
  }

  revive(value: Record<string, unknown>): object {
    // `v` is already revived (JSON.parse revivers run bottom-up).
    const target = value.v as object;
    restoreFieldTags(target, value.fields);
    if (value.redact === true || typeof value.redact === "string") {
      setObjectRedaction(target, value.redact);
    }
    return target;
  }
}
