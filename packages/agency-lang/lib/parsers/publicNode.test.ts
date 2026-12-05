import { describe, expect, it } from "vitest";
import { parseAgency } from "../parser.js";
import { generateAgency } from "../backends/agencyGenerator.js";
import type { GraphNodeDefinition } from "../types/graphNode.js";
import { graphNodeParser } from "./parsers.js";

function nodesOf(source: string) {
  const parsed = parseAgency(source, {}, false);
  if (!parsed.success) {
    throw new Error(`did not parse: ${JSON.stringify(parsed)}`);
  }
  return parsed.result.nodes.filter(
    (node): node is GraphNodeDefinition => node.type === "graphNode",
  );
}

describe("public node", () => {
  it("parses public on a node", () => {
    const [node] = nodesOf("public node tools(caller: Caller) {\n  return []\n}\n");
    expect(node.public).toBe(true);
    expect(node.exported).toBeFalsy();
    expect(node.nodeName).toBe("tools");
  });

  it("leaves public unset on an ordinary node", () => {
    const [node] = nodesOf("node tools() {\n  return []\n}\n");
    expect(node.public).toBeUndefined();
  });

  it("parses export and public in either order", () => {
    for (const prefix of ["export public", "public export"]) {
      const result = graphNodeParser(`${prefix} node tools(caller: Caller) {\n  return []\n}`);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.result.public).toBe(true);
        expect(result.result.exported).toBe(true);
      }
    }
  });

  it("is printed back by the formatter", () => {
    const source = "export public node tools(caller: Caller) {\n  return []\n}\n";
    const parsed = parseAgency(source, {}, false);
    if (!parsed.success) throw new Error("did not parse");
    expect(generateAgency(parsed.result)).toContain("export public node tools(caller: Caller) {");
  });

  it("still parses a variable named public", () => {
    const parsed = parseAgency(
      "node main() {\n  const public = 1\n  return public\n}\n",
      {},
      false,
    );
    expect(parsed.success).toBe(true);
  });

  it("still parses a variable named publicKey", () => {
    const parsed = parseAgency(
      "node main() {\n  const publicKey = 1\n  return publicKey\n}\n",
      {},
      false,
    );
    expect(parsed.success).toBe(true);
  });
});
