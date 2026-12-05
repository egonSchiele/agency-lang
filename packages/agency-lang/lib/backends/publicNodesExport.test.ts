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
