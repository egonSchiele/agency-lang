import { describe, expect, it } from "vitest";
import { AgencyGenerator } from "../backends/agencyGenerator.js";
import { parseAgency } from "../parser.js";
import type { AgencyNode } from "../types.js";

function parse(source: string): AgencyNode[] {
  const parsed = parseAgency(source, {}, false);
  if (!parsed.success) {
    throw new Error(`did not parse: ${parsed.message}`);
  }
  return parsed.result.nodes;
}

function parseFailure(source: string): string {
  const parsed = parseAgency(source, {}, false);
  expect(parsed.success).toBe(false);
  return parsed.success ? "" : (parsed.message ?? "");
}

function format(source: string): string {
  const parsed = parseAgency(source, {}, false);
  if (!parsed.success) {
    throw new Error(`did not parse: ${parsed.message}`);
  }
  return new AgencyGenerator().generate(parsed.result).output.trim();
}

const STRING_OR_NULL = {
  type: "unionType",
  types: [
    { type: "primitiveType", value: "string" },
    { type: "primitiveType", value: "null" },
  ],
};

describe("secret declaration: what parses", () => {
  it("parses to a const assignment marked secret, with a call and the type string | null", () => {
    const nodes = parse('secret KEY = env("API_KEY")\n');
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      type: "assignment",
      variableName: "KEY",
      secret: true,
      declKind: "const",
      value: { type: "functionCall", functionName: "env" },
      typeHint: STRING_OR_NULL,
    });
  });

  it("is wrapped in a withModifier node when it ends in 'with approve'", () => {
    const nodes = parse('secret KEY = env("API_KEY") with approve\n');
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      type: "withModifier",
      handlerName: "approve",
      statement: {
        type: "assignment",
        variableName: "KEY",
        secret: true,
        declKind: "const",
        value: { type: "functionCall", functionName: "env" },
        typeHint: STRING_OR_NULL,
      },
    });
  });

  it("allows named arguments", () => {
    const nodes = parse('secret KEY = read(name: "a")\n');
    expect(nodes[0]).toMatchObject({
      type: "assignment",
      secret: true,
      value: {
        type: "functionCall",
        functionName: "read",
        arguments: [{ type: "namedArgument", name: "name" }],
      },
    });
  });

  it("leaves a variable named secret alone", () => {
    const nodes = parse("node main() {\n  let secret = 5\n  secret = 6\n  return secret\n}\n");
    expect(nodes[0]).toMatchObject({
      type: "graphNode",
      body: [
        { type: "assignment", declKind: "let", variableName: "secret" },
        { type: "assignment", variableName: "secret" },
        { type: "returnStatement", value: { type: "variableName", value: "secret" } },
      ],
    });
    const body = (nodes[0] as { body: { secret?: boolean }[] }).body;
    expect(body[0].secret).toBeUndefined();
    expect(body[1].secret).toBeUndefined();
  });
});

describe("secret declaration: what is refused", () => {
  // A value that is not a call parses. The type checker reports it
  // (AG2027, lib/typeChecker/secretChecks.test.ts).
  it("parses a value that is not a call, for the type checker to report", () => {
    expect(parse('secret KEY = "literal"\n')[0]).toMatchObject({
      type: "assignment",
      secret: true,
      value: { type: "string" },
    });
    expect(parse("secret KEY = obj.read()\n")[0]).toMatchObject({
      type: "assignment",
      secret: true,
    });
  });

  it("does not read 'secret == x' or 'secret = 5' as a declaration", () => {
    const nodes = parse("node main() {\n  let secret = 5\n  return secret == 5\n}\n");
    expect(nodes[0]).toMatchObject({ type: "graphNode" });
  });

  it("refuses 'static secret'", () => {
    expect(parseFailure('static secret KEY = env("A")\n')).toContain(
      "'static secret' is not supported",
    );
  });

  it("refuses 'export secret'", () => {
    expect(parseFailure('export secret KEY = env("A")\n')).toContain("cannot be exported");
  });

  // The message "A secret takes no type" is never reached: the check that
  // decides whether a line is a secret declaration wants `=` straight after
  // the name, so `secret KEY: string = ...` is not read as one. It still
  // fails to parse, with a message about `secret` starting a statement.
  it("refuses a declared type", () => {
    expect(parseFailure('secret KEY: string = env("A")\n')).toContain("takes no type");
  });

  it("refuses a spread argument", () => {
    expect(parseFailure("secret KEY = read(...parts)\n")).toContain("no block and no '...' spread");
  });

  it("refuses a declaration inside a node body", () => {
    expect(parseFailure('node main() {\n  secret KEY = env("A")\n}\n')).toContain(
      "only be declared at the top level",
    );
  });

  it("refuses a declaration inside a function body", () => {
    expect(parseFailure('def load() {\n  secret KEY = env("A")\n}\n')).toContain(
      "only be declared at the top level",
    );
  });
});

describe("secret declaration: the formatter", () => {
  it("prints the declaration back unchanged, with no const and no type", () => {
    expect(format('secret KEY = env("API_KEY")\n')).toBe('secret KEY = env("API_KEY")');
  });

  it("prints a declaration with 'with approve' back unchanged", () => {
    expect(format('secret KEY = env("API_KEY") with approve\n')).toBe(
      'secret KEY = env("API_KEY") with approve',
    );
  });

  it("prints named arguments back unchanged", () => {
    expect(format('secret KEY = read(name: "a")\n')).toBe('secret KEY = read(name: "a")');
  });
});
