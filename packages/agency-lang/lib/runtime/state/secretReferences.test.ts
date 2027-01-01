import { describe, expect, it } from "vitest";
import { reviveNative, toTaggedJSON } from "../revivers/index.js";
import {
  eachSecretReferenceIn,
  isSecretReference,
  SecretReferenceError,
  withSecretReferences,
  withSecretValues,
  type HeldSecret,
} from "./secretReferences.js";

const KEY: HeldSecret = { module: "main.agency", name: "KEY", value: "sk-live-123" };
const TOKEN: HeldSecret = { module: "other.agency", name: "TOKEN", value: "tok-9" };
const KEY_REFERENCE = { __nativeType: "Secret", module: "main.agency", name: "KEY" };
const TOKEN_REFERENCE = { __nativeType: "Secret", module: "other.agency", name: "TOKEN" };

describe("withSecretReferences", () => {
  it("replaces a string equal to a secret, at any depth and in a list", () => {
    const saved = {
      locals: { headers: { Authorization: "sk-live-123", Accept: "json" } },
      items: ["a", "sk-live-123", ["tok-9"]],
      count: 3,
    };
    expect(withSecretReferences(saved, [KEY, TOKEN])).toEqual({
      locals: { headers: { Authorization: KEY_REFERENCE, Accept: "json" } },
      items: ["a", KEY_REFERENCE, [TOKEN_REFERENCE]],
      count: 3,
    });
  });

  it("never looks inside a string", () => {
    const saved = { label: "key is sk-live-123", padded: " sk-live-123" };
    expect(withSecretReferences(saved, [KEY])).toBe(saved);
  });

  it("never changes a field name", () => {
    const saved = { "sk-live-123": "value" };
    expect(withSecretReferences(saved, [KEY])).toBe(saved);
  });

  it("does not write to what it was given, and shares the parts with no secret", () => {
    const untouched = { name: "a" };
    const saved = { untouched, holder: { key: "sk-live-123" } };
    const replaced = withSecretReferences(saved, [KEY]);
    expect(saved.holder.key).toBe("sk-live-123");
    expect(replaced).not.toBe(saved);
    expect(replaced.untouched).toBe(untouched);
  });

  it("returns what it was given when no secret is held, or none has a value", () => {
    const saved = { key: "" };
    expect(withSecretReferences(saved, [])).toBe(saved);
    expect(withSecretReferences(saved, [{ ...KEY, value: "" }])).toBe(saved);
  });

  it("names the secret declared first when two have the same value", () => {
    const second: HeldSecret = { module: "main.agency", name: "SAME", value: "sk-live-123" };
    expect(withSecretReferences(["sk-live-123"], [KEY, second])).toEqual([KEY_REFERENCE]);
  });

  it("leaves a part in `keep` as it is", () => {
    const records = { KEY: { present: true, descriptor: { args: ["sk-live-123"] } } };
    const saved = { records, local: "sk-live-123" };
    const replaced = withSecretReferences(saved, [KEY], [records]);
    expect(replaced.records).toBe(records);
    expect(replaced.local).toEqual(KEY_REFERENCE);
  });

  it("keeps a field named __proto__ as data", () => {
    const saved = JSON.parse('{"__proto__": {"key": "sk-live-123"}}');
    const replaced = withSecretReferences(saved, [KEY]);
    expect(JSON.stringify(replaced)).toBe(
      '{"__proto__":{"key":{"__nativeType":"Secret","module":"main.agency","name":"KEY"}}}',
    );
    expect(Object.getPrototypeOf(replaced)).toBe(Object.prototype);
  });
});

describe("withSecretValues", () => {
  it("puts the value back where each reference is", () => {
    const saved = { headers: { Authorization: KEY_REFERENCE }, items: [TOKEN_REFERENCE, "a"] };
    const values = { "main.agency": { KEY: "sk-new" }, "other.agency": { TOKEN: "tok-new" } };
    expect(withSecretValues(saved, values)).toEqual({
      headers: { Authorization: "sk-new" },
      items: ["tok-new", "a"],
    });
    expect(saved.headers.Authorization).toBe(KEY_REFERENCE);
  });

  it("throws for a reference with no value, naming the secret", () => {
    expect(() => withSecretValues({ key: KEY_REFERENCE }, {})).toThrow(SecretReferenceError);
    expect(() => withSecretValues({ key: KEY_REFERENCE }, {})).toThrow(
      /secret KEY from main.agency/,
    );
  });

  it("gives back what was written, for a value that went through both", () => {
    const saved = { a: ["sk-live-123", { b: "tok-9" }], c: "plain" };
    const values = { "main.agency": { KEY: "sk-live-123" }, "other.agency": { TOKEN: "tok-9" } };
    expect(withSecretValues(withSecretReferences(saved, [KEY, TOKEN]), values)).toEqual(saved);
  });
});

describe("a record that only looks like a reference", () => {
  it("is not a reference with a fourth key, or with a name that is not a string", () => {
    expect(isSecretReference(KEY_REFERENCE)).toBe(true);
    expect(isSecretReference({ ...KEY_REFERENCE, extra: 1 })).toBe(false);
    expect(isSecretReference({ __nativeType: "Secret", module: "m", name: 5 })).toBe(false);
    expect(isSecretReference({ __nativeType: "Secret", module: "m" })).toBe(false);
    expect(isSecretReference([KEY_REFERENCE])).toBe(false);
  });

  // A model can write any JSON as a tool call's arguments, and a program
  // can build any record. Neither may get a secret's value by writing a
  // record shaped like a reference: a stored value with a `__nativeType`
  // key is escaped, so the pass that puts values back does not see one.
  it("gets no value when a program's own record is stored and restored", () => {
    const forged = { __nativeType: "Secret", module: "main.agency", name: "KEY" };
    const message = {
      role: "assistant",
      toolCalls: [{ name: "send", arguments: { key: forged } }],
    };
    const stored = toTaggedJSON({ local: forged, messages: [message] });
    const filled = withSecretValues(stored, { "main.agency": { KEY: "sk-live-123" } });
    expect(JSON.stringify(filled)).not.toContain("sk-live-123");
    expect(reviveNative(filled)).toEqual({ local: forged, messages: [message] });
  });

  it("keeps a secret that is a field of such a record", () => {
    const record = { __nativeType: "Mine", key: "sk-live-123" };
    const stored = withSecretReferences(toTaggedJSON({ record }), [KEY]);
    expect(JSON.stringify(stored)).not.toContain("sk-live-123");
    const filled = withSecretValues(stored, { "main.agency": { KEY: "sk-new" } });
    expect(reviveNative(filled)).toEqual({ record: { __nativeType: "Mine", key: "sk-new" } });
  });
});

describe("eachSecretReferenceIn", () => {
  it("visits each reference inside a live value with the list or record that holds it", () => {
    const headers = { Authorization: { ...KEY_REFERENCE }, Accept: "json" };
    const value = { headers, items: [{ ...TOKEN_REFERENCE }] };
    const found: string[] = [];
    eachSecretReferenceIn(value, (container, name, reference) => {
      found.push(`${name}:${reference.name}`);
      container[name] = "filled";
    });
    expect(found).toEqual(["Authorization:KEY", "0:TOKEN"]);
    expect(value).toEqual({
      headers: { Authorization: "filled", Accept: "json" },
      items: ["filled"],
    });
  });

  it("stops at an object that contains itself", () => {
    const value: Record<string, unknown> = { key: { ...KEY_REFERENCE } };
    value.self = value;
    let count = 0;
    eachSecretReferenceIn(value, () => count++);
    expect(count).toBe(1);
  });
});
