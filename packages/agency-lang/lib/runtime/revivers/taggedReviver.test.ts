import { describe, it, expect } from "vitest";
import { deepClone } from "../utils.js";
import { objectRedaction, setObjectRedaction, setTagsAt, tagsAt } from "../state/shadowMetadata.js";

function redacted<T extends object>(obj: T): T {
  setObjectRedaction(obj, true);
  return obj;
}

describe("TaggedReviver (via deepClone)", () => {
  it("keeps a plain object's log marker across deepClone (new identity)", () => {
    const obj = redacted({ a: 1 });
    const cloned = deepClone(obj);
    expect(cloned).not.toBe(obj);
    expect(cloned).toEqual({ a: 1 });
    expect(objectRedaction(cloned)).toBe(true);
  });

  it("keeps a custom log marker", () => {
    const obj = { a: 1 };
    setObjectRedaction(obj, "[key hidden]");
    expect(objectRedaction(deepClone(obj))).toBe("[key hidden]");
  });

  it("keeps a list's log marker across deepClone", () => {
    const cloned = deepClone(redacted([1, 2, 3]));
    expect(cloned).toEqual([1, 2, 3]);
    expect(objectRedaction(cloned)).toBe(true);
  });

  it("keeps the tags of an object's fields across deepClone", () => {
    const obj = { city: "Paris", country: "France" };
    setTagsAt(obj, "city", { source: "guide" });
    const cloned = deepClone(obj);
    expect(cloned).not.toBe(obj);
    expect(cloned).toEqual({ city: "Paris", country: "France" });
    expect(tagsAt(cloned, "city")).toEqual({ source: "guide" });
    expect(tagsAt(cloned, "country")).toBeUndefined();
  });

  it("keeps the tags of a list's items across deepClone", () => {
    const list = ["Paris", "Rome"];
    setTagsAt(list, 1, { source: "guide" });
    const cloned = deepClone(list);
    expect(cloned).toEqual(["Paris", "Rome"]);
    expect(tagsAt(cloned, 1)).toEqual({ source: "guide" });
    expect(tagsAt(cloned, 0)).toBeUndefined();
  });

  it("keeps what is stored beside a nested object", () => {
    const inner = redacted({ secret: "s" });
    setTagsAt(inner, "secret", { source: "env" });
    const cloned = deepClone({ outer: { inner } }) as {
      outer: { inner: object };
    };
    expect(cloned.outer.inner).toEqual({ secret: "s" });
    expect(objectRedaction(cloned.outer.inner)).toBe(true);
    expect(tagsAt(cloned.outer.inner, "secret")).toEqual({ source: "env" });
  });

  it("restores a tag record with no prototype (a tag named __proto__ is a tag)", () => {
    const obj = { a: 1 };
    setTagsAt(obj, "a", { x: 1 });
    const record = tagsAt(deepClone(obj), "a")!;
    expect(Object.getPrototypeOf(record)).toBeNull();
  });

  it("a spread copy has no marker and no tags", () => {
    const obj = redacted({ a: 1 });
    setTagsAt(obj, "a", { source: "guide" });
    const copy = { ...obj };
    expect(objectRedaction(copy)).toBeUndefined();
    expect(tagsAt(copy, "a")).toBeUndefined();
  });

  it("round-trips a tag whose value is itself a native type (Date)", () => {
    const when = new Date("2026-01-01T00:00:00.000Z");
    const obj = { a: 1 };
    setTagsAt(obj, "a", { when });
    const record = tagsAt(deepClone(obj), "a")!;
    expect(record.when).toBeInstanceOf(Date);
    expect((record.when as Date).toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });
});
