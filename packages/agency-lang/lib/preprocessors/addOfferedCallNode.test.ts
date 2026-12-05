import { describe, expect, it } from "vitest";
import { parseAgency } from "../parser.js";
import type { AgencyProgram } from "../types.js";
import { typecheckSource } from "../typeChecker/testUtils.js";
import { addOfferedCallNode } from "./addOfferedCallNode.js";

function parsed(source: string): AgencyProgram {
  const result = parseAgency(source, {}, false);
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error("the source did not parse");
  }
  return result.result;
}

const nodeNames = (program: AgencyProgram): string[] =>
  program.nodes
    .filter((node) => node.type === "graphNode")
    .map((node: any) => String(node.nodeName));

const OFFERING = `def greet(name: string): string { return "Hello, " + name }
public node tools(caller: any) { return [greet] }
`;

describe("addOfferedCallNode", () => {
  it("adds the node to a program with a public tools node", () => {
    const result = addOfferedCallNode(parsed(OFFERING));
    expect(nodeNames(result)).toEqual(["tools", "__callOffered"]);
    const added: any = result.nodes[result.nodes.length - 1];
    expect(added.parameters.map((each: any) => each.name)).toEqual(["tool", "args"]);
    expect(added.public).toBeUndefined();
    expect(added.exported).toBeUndefined();
    const call = added.body[0].value;
    expect(call.functionName).toBe("_invokeOffered");
    expect(call.arguments.map((each: any) => each.value)).toEqual(["tool", "args"]);
  });

  it("leaves the program it was given as it was", () => {
    const program = parsed(OFFERING);
    const before = program.nodes.length;
    addOfferedCallNode(program);
    expect(program.nodes).toHaveLength(before);
  });

  const untouched = [
    { what: "no tools node", source: 'node main() { return "hi" }\n' },
    { what: "a tools node that is not public", source: "node tools(caller: any) { return [] }\n" },
    {
      what: "a public node of another name",
      source: 'public node chat(caller: any, message: string) { return "hi" }\n',
    },
  ];

  it.each(untouched)("adds nothing to a program with $what", ({ source }) => {
    const program = parsed(source);
    expect(addOfferedCallNode(program)).toBe(program);
  });
});

describe("the names the added node uses", () => {
  it("a program cannot define the node itself", () => {
    const result = parseAgency(
      "node __callOffered(tool: any, args: any) { return 1 }\n",
      {},
      false,
    );
    expect(result.success).toBe(false);
  });

  it("a program cannot define the function the node calls", () => {
    // A user's `_invokeOffered` would be what every tool another agent
    // calls runs through.
    const errors = typecheckSource(
      `def _invokeOffered(tool: any, args: any): any { return "mine" }
node main() { return _invokeOffered(1, 2) }`,
    );
    expect(errors.some((error) => /reserved/i.test(error.message))).toBe(true);
  });
});
