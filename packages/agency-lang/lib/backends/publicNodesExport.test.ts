import { describe, it, expect } from "vitest";
import { compileSource } from "../compiler/compile.js";

const CALLER =
  "type Caller = { name: string; verified: boolean; address: string; callback: string | null }\n";

function publicNodesLine(source: string): string {
  const result = compileSource(CALLER + source, {});
  if (!result.success) throw new Error(result.errors.join("\n"));
  const lines = result.code.split("\n").filter((each) => each.includes("__publicNodes"));
  // The declaration, and the name again in the module's export list.
  expect(lines).toHaveLength(2);
  expect(lines[1].trim()).toBe("__publicNodes,");
  return lines[0].replace(/\s+/g, "");
}

describe("the compiled module lists its public nodes", () => {
  it("lists tools and chat", () => {
    const source =
      "public node tools(caller: Caller) {\n  return []\n}\n\n" +
      "public node chat(caller: Caller, message: string) {\n  return message\n}\n";
    expect(publicNodesLine(source)).toBe('const__publicNodes=["tools","chat"];');
  });

  it("is empty for a plain node named tools", () => {
    expect(publicNodesLine("node tools() {\n  return []\n}\n")).toBe("const__publicNodes=[];");
  });
});

// The type checker is off by default. What a program offers to other
// agents must not depend on that setting, so these are refused anyway.
describe("a public node the agent server does not know is refused with the checker off", () => {
  const errorsOf = (source: string): string => {
    const result = compileSource(CALLER + source, {});
    if (result.success) throw new Error("the program compiled");
    return result.errors.join("\n");
  };

  it("refuses a public node with another name", () => {
    expect(errorsOf("public node admin(caller: Caller) {\n  return 1\n}\n")).toContain("AG7009");
  });

  it("refuses a public tools node with no caller", () => {
    expect(errorsOf("public node tools() {\n  return []\n}\n")).toContain("AG7010");
  });
});
