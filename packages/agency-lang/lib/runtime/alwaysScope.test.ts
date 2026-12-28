import { describe, it, expect } from "vitest";
import {
  __registerAlwaysScope,
  adoptAlwaysScope,
  alwaysScopeFor,
  allAlwaysScopes,
  scopeSentByAgent,
  sameScopedFields,
} from "./alwaysScope.js";

describe("always-scope registry", () => {
  it("returns [] for an unknown effect", () => {
    expect(alwaysScopeFor("test::never")).toEqual([]);
  });

  it("returns what was registered", () => {
    __registerAlwaysScope("test::a", [{ field: "name", matchSubpaths: false }]);
    expect(alwaysScopeFor("test::a")).toEqual([{ field: "name", matchSubpaths: false }]);
    expect(allAlwaysScopes()["test::a"]).toBeDefined();
  });

  it("ignores an identical re-registration", () => {
    __registerAlwaysScope("test::b", [{ field: "dir", matchSubpaths: true }]);
    __registerAlwaysScope("test::b", [{ field: "dir", matchSubpaths: true }]);
    expect(alwaysScopeFor("test::b")).toHaveLength(1);
  });

  it("throws on a conflicting re-registration", () => {
    __registerAlwaysScope("test::c", [{ field: "dir", matchSubpaths: true }]);
    expect(() =>
      __registerAlwaysScope("test::c", [{ field: "cwd", matchSubpaths: false }]),
    ).toThrow(/test::c/);
  });

  it("does not resolve prototype keys", () => {
    expect(alwaysScopeFor("constructor")).toEqual([]);
  });

  it("returns copies, so callers cannot mutate the registry", () => {
    __registerAlwaysScope("test::d", [{ field: "x", matchSubpaths: false }]);
    alwaysScopeFor("test::d").push({ field: "y", matchSubpaths: false });
    expect(alwaysScopeFor("test::d")).toHaveLength(1);
    allAlwaysScopes()["test::d"].push({ field: "z", matchSubpaths: false });
    expect(alwaysScopeFor("test::d")).toHaveLength(1);
  });

  it("treats an empty registration as a no-op", () => {
    __registerAlwaysScope("test::e", []);
    expect(allAlwaysScopes()["test::e"]).toBeUndefined();
    __registerAlwaysScope("test::f", [{ field: "x", matchSubpaths: false }]);
    expect(() => __registerAlwaysScope("test::f", [])).not.toThrow();
    expect(alwaysScopeFor("test::f")).toHaveLength(1);
  });

  it("adopts a child scope only for an effect it does not know", () => {
    adoptAlwaysScope("test::h", [{ field: "name", matchSubpaths: false }]);
    expect(alwaysScopeFor("test::h")).toEqual([{ field: "name", matchSubpaths: false }]);
    adoptAlwaysScope("test::h", [{ field: "other", matchSubpaths: true }]);
    expect(alwaysScopeFor("test::h")).toEqual([{ field: "name", matchSubpaths: false }]);
  });

  it("treats fields that differ only in matchPrefix as different", () => {
    expect(
      sameScopedFields(
        [{ field: "args", matchSubpaths: false, matchPrefix: true }],
        [{ field: "args", matchSubpaths: false }],
      ),
    ).toBe(false);
    expect(
      sameScopedFields(
        [{ field: "args", matchSubpaths: false, matchPrefix: false }],
        [{ field: "args", matchSubpaths: false }],
      ),
    ).toBe(true);
  });

  it("adopts a child's prefix field, and ignores a malformed one", () => {
    adoptAlwaysScope("test::prefix", [{ field: "args", matchSubpaths: false, matchPrefix: true }]);
    expect(alwaysScopeFor("test::prefix")).toEqual([
      { field: "args", matchSubpaths: false, matchPrefix: true },
    ]);
    adoptAlwaysScope("test::prefixString", [
      { field: "args", matchSubpaths: false, matchPrefix: "yes" },
    ]);
    expect(alwaysScopeFor("test::prefixString")).toEqual([]);
    // The typechecker cannot produce both flags, but a child process can
    // send them.
    adoptAlwaysScope("test::prefixBoth", [
      { field: "args", matchSubpaths: true, matchPrefix: true },
    ]);
    expect(alwaysScopeFor("test::prefixBoth")).toEqual([]);
  });

  it("ignores a malformed child scope instead of throwing", () => {
    expect(() => adoptAlwaysScope("test::i", "nope")).not.toThrow();
    expect(() => adoptAlwaysScope("test::i", [{ field: 1 }])).not.toThrow();
    expect(() => adoptAlwaysScope("test::i", undefined)).not.toThrow();
    expect(alwaysScopeFor("test::i")).toEqual([]);
  });

  it("accepts the same fields in a different order", () => {
    __registerAlwaysScope("test::g", [
      { field: "a", matchSubpaths: false },
      { field: "b", matchSubpaths: true },
    ]);
    expect(() =>
      __registerAlwaysScope("test::g", [
        { field: "b", matchSubpaths: true },
        { field: "a", matchSubpaths: false },
      ]),
    ).not.toThrow();
  });
});

describe("scopeSentByAgent", () => {
  const book = { field: "book", matchSubpaths: false };
  const numbered = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ field: `f${index}`, matchSubpaths: false }));

  it("returns a well-formed scope, and registers nothing", () => {
    const words = { field: "words", matchSubpaths: false, matchPrefix: true };
    const folder = { field: "folder", matchSubpaths: true };
    const before = allAlwaysScopes();
    expect(scopeSentByAgent([book, words, folder])).toEqual([book, words, folder]);
    expect(scopeSentByAgent(numbered(32))).toHaveLength(32);
    expect(allAlwaysScopes()).toEqual(before);
  });

  it.each([
    ["nothing", undefined],
    ["text", "book"],
    ["a field with no name", [book, { matchSubpaths: false }]],
    [
      "a field that is both under and prefix",
      [{ ...book, matchSubpaths: true, matchPrefix: true }],
    ],
    ["a field named twice", [book, { ...book, matchSubpaths: true }]],
    ["more fields than the limit", numbered(33)],
    ["a key that names the agent", [book, { ...book, field: "from.address" }]],
    ["the interrupt's origin", [book, { ...book, field: "origin" }]],
    ["the interrupt's message", [book, { ...book, field: "message" }]],
    ["a key that sets a prototype", [book, { ...book, field: "__proto__" }]],
    ["a name with a hidden character", [{ ...book, field: "book\u200b" }]],
    ["a name that reads as two fields", [{ ...book, field: "book = B, chapter" }]],
    ["an empty name", [{ ...book, field: "" }]],
    [
      "two prefix fields",
      [
        { ...book, matchPrefix: true },
        { field: "words", matchSubpaths: false, matchPrefix: true },
      ],
    ],
  ])("returns nothing at all for %s", (_name, sent) => {
    expect(scopeSentByAgent(sent)).toEqual([]);
  });
});
