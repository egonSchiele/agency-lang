import path from "path";
import { describe, expect, it } from "vitest";
import { getStdlibDir } from "../importPaths.js";
import { parseAgency } from "../parser.js";
import type { AgencyNode } from "../types.js";
import { compilerHelperRefusals } from "./compilerHelperNames.js";

const USER_FILE = path.resolve("main.agency");

function nodesOf(source: string): AgencyNode[] {
  const result = parseAgency(source, {}, false);
  if (!result.success) {
    throw new Error("the source did not parse");
  }
  return result.result.nodes;
}

const refusedNames = (source: string, file = USER_FILE): string[] =>
  compilerHelperRefusals(nodesOf(source), file).map((error) => {
    expect((error as { code?: string }).code).toBe("AG4002");
    return error.message;
  });

describe("compilerHelperRefusals", () => {
  it.each([
    ["a def", "def _invokeOffered(tool: any, args: any): any { return 1 }\n"],
    ["a global", "let _invokeOffered = 1\n"],
    ["a type", "type _invokeOffered = string\n"],
    ["an import from another module", 'import { _invokeOffered } from "./mine.agency"\n'],
  ])("refuses %s that takes the name every offered tool runs through", (_kind, source) => {
    expect(refusedNames(source)).toEqual([
      "'_invokeOffered' is a reserved built-in; cannot be redefined.",
    ]);
  });

  it("refuses a def named _guard, which every guard lowers to", () => {
    expect(refusedNames("def _guard(x: any): any { return 1 }\n")).toEqual([
      "'_guard' is a reserved built-in; cannot be redefined.",
    ]);
  });

  it("leaves other names, and a local variable of the same name, alone", () => {
    const source = "def helper(): number {\n  let _invokeOffered = 1\n  return _invokeOffered\n}\n";
    expect(refusedNames(source)).toEqual([]);
  });

  it("does not check the stdlib file that defines these functions", () => {
    const prelude = path.join(getStdlibDir(), "index.agency");
    expect(refusedNames("def _guard(x: any): any { return 1 }\n", prelude)).toEqual([]);
  });
});
