import { describe, it, expect } from "vitest";
import { z } from "zod";
import { AgencyFunction } from "./agencyFunction.js";
import { assertNoHiddenNameClash, checkToolList, sameFunction } from "./toolList.js";

function tool(name: string, module = "test.agency"): AgencyFunction {
  return new AgencyFunction({
    name,
    module,
    fn: () => name,
    params: [],
    toolDefinition: { name, description: name, schema: z.object({}) },
  });
}

describe("checkToolList", () => {
  it("refuses a value that is not a function", () => {
    expect(() => checkToolList([tool("a"), "b"], [], undefined)).toThrow(
      /Expected an AgencyFunction instance, but received string/,
    );
  });

  it("keeps a removed tool in `all` and leaves it out of what is offered", () => {
    const checked = checkToolList([tool("a"), tool("b")], ["b"], undefined);
    expect(checked.all.map((fn) => fn.name)).toEqual(["a", "b"]);
    expect(checked.offered.map((fn) => fn.name)).toEqual(["a"]);
    expect(checked.definitions.map((d) => d.name)).toEqual(["a"]);
  });

  it("refuses two tools with one name", () => {
    expect(() => checkToolList([tool("a"), tool("a", "other.agency")], [], undefined)).toThrow(
      /Duplicate tool name/,
    );
  });
});

describe("assertNoHiddenNameClash", () => {
  it("allows the same function in both lists, renamed or not", () => {
    const a = tool("a");
    expect(sameFunction(a, a.rename("b"))).toBe(true);
    expect(() => assertNoHiddenNameClash([a], [a])).not.toThrow();
  });

  it("refuses a different function with the same name", () => {
    expect(() => assertNoHiddenNameClash([tool("a")], [tool("a", "other.agency")])).toThrow(
      /same name as a different tool/,
    );
  });
});
