import { describe, expect, it } from "vitest";
import { bindNodeArgs } from "./nodeArgs.js";

describe("bindNodeArgs", () => {
  it("puts named arguments in parameter order", () => {
    expect(bindNodeArgs("add", ["a", "b"], { b: 2, a: 1 })).toEqual({ args: [1, 2] });
  });

  it("leaves a missing argument undefined, so its default applies", () => {
    expect(bindNodeArgs("add", ["a", "b"], { b: 2 })).toEqual({ args: [undefined, 2] });
    expect(bindNodeArgs("add", ["a", "b"], [1])).toEqual({ args: [1, undefined] });
  });

  it("keeps null, which is a value and does not trigger a default", () => {
    expect(bindNodeArgs("add", ["a"], { a: null })).toEqual({ args: [null] });
  });

  it("does not read a missing argument from Object.prototype", () => {
    expect(bindNodeArgs("make", ["constructor"], {})).toEqual({ args: [undefined] });
  });

  it("refuses a name the node does not have, and lists the ones it does", () => {
    expect(bindNodeArgs("add", ["a", "b"], { c: 3 })).toEqual({
      error: 'Node "add" has no parameter "c". Its parameters are: a, b.',
    });
    expect(bindNodeArgs("main", [], { policy: {} })).toEqual({
      error: expect.stringContaining("It takes none"),
    });
  });

  it("refuses more values than the node has parameters", () => {
    expect(bindNodeArgs("main", [], [{ policy: {} }])).toEqual({
      error: 'Node "main" takes 0 argument(s), but the call passes 1.',
    });
  });
});
