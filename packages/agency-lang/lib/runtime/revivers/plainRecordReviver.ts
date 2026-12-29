import { BaseReviver } from "./baseReviver.js";
import { builtHere } from "./objectIds.js";

/** Keeps a program's own record plain when it has a `__nativeType` key, such
 *  as one a model wrote to look like a function reference:
 *
 *      { __nativeType: "FunctionRef", name: "deleteListNow", module: "lists.agency" }
 *
 *  Written as it is, the reviver would take it for a tag. So it is written as
 *  a list of entries, which holds no tag, and read back as the same record. */
export class PlainRecordReviver implements BaseReviver<object> {
  nativeTypeName(): string {
    return "PlainRecord";
  }

  isInstance(value: unknown): value is object {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.hasOwn(value, "__nativeType")
    );
  }

  serialize(value: object): Record<string, unknown> {
    return {
      __nativeType: this.nativeTypeName(),
      entries: builtHere(Object.entries(value).map((pair) => builtHere(pair))),
    };
  }

  validate(value: Record<string, unknown>): boolean {
    return Array.isArray(value.entries) && value.entries.every(Array.isArray);
  }

  revive(value: Record<string, unknown>): object {
    // `fromEntries` defines each key, so a `__proto__` key stays a key.
    return Object.fromEntries(value.entries as [string, unknown][]);
  }
}
