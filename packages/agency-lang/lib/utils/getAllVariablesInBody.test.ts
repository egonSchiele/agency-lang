import { describe, expect, it } from "vitest";
import { parseAgency } from "../parser.js";
import type { AgencyNode } from "../types.js";
import { getAllVariablesInBodyArray } from "./node.js";

function functionBody(source: string): AgencyNode[] {
  const parsed = parseAgency(source);
  if (!parsed.success) throw new Error(parsed.message);
  const def = parsed.result.nodes.find((node) => node.type === "function");
  if (def?.type !== "function") throw new Error("no function in the source");
  return def.body;
}

describe("getAllVariablesInBody", () => {
  it("names each node once, however deep a match's lowered if/else chain goes", () => {
    // A match lowers to nested if/else, one level per arm. Collecting used
    // to reach a node at depth d about 2^d times. Twelve arms is enough to
    // show repeats and few enough that the old code fails rather than hangs.
    const ARMS = 12;
    const arms = Array.from(
      { length: ARMS },
      (_, index) => `    { kind: "k${index}", value } => { total = value + seed }`,
    ).join("\n");
    const body = functionBody(
      `def pick(next: any, seed: number): number {\n  let total = 0\n  match(next) {\n${arms}\n  }\n  return total\n}\n`,
    );
    const entries = getAllVariablesInBodyArray(body);
    // A variable reference carries one name, so it should appear once.
    const references = entries
      .map((entry) => entry.node)
      .filter((node) => node.type === "variableName");
    const repeats = references.filter((node, index) => references.indexOf(node) !== index);
    expect(repeats).toEqual([]);
    expect(entries.filter((entry) => entry.name === "seed").length).toBe(ARMS);
  });

  it("still names what nested statements and expressions hold", () => {
    const body = functionBody(
      [
        "def run(items: string[]): string {",
        '  let label = "start"',
        "  if (items.length > 0) {",
        "    for (item in items) {",
        '      label = "${label} ${item}"',
        "    }",
        "  }",
        "  map(items) as entry {",
        "    return entry",
        "  }",
        "  return label",
        "}",
        "",
      ].join("\n"),
    );
    const names = getAllVariablesInBodyArray(body).map((entry) => entry.name);
    for (const name of ["label", "items", "item", "entry", "map"]) {
      expect(names.includes(name), name).toBe(true);
    }
  });
});
