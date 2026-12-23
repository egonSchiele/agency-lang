import { describe, it, expect } from "vitest";
import { withModifierParser } from "./parsers.js";
import { normalizeCode } from "@/index.js";
import { parseAgency } from "../parser.js";

function messageFor(body: string): string {
  const parsed = parseAgency(`def f(y: number): string {\n${body}\n}\n`, {}, false);
  return parsed.success ? "" : (parsed.message ?? "");
}

const MATCH = 'match(y) {\n    2 => "big"\n    _ => "small"\n  }';

describe("with after a statement whose value is a match or an if expression", () => {
  it.each([
    ["a returned match", `  return ${MATCH} with approve`, "a `match`"],
    ["a declared match", `  const x = ${MATCH} with approve\n  return x`, "a `match`"],
    ["an assigned match", `  let x = "a"\n  x = ${MATCH} with reject\n  return x`, "a `match`"],
    [
      "a returned if",
      "  return if y > 1 then a() else b() with approve",
      "an `if ... then ... else`",
    ],
    [
      "a declared if",
      '  const x = if y > 1 then "p" else "q" with propagate\n  return x',
      "an `if ... then ... else`",
    ],
  ])("refuses %s and names the construct", (_name, body, construct) => {
    const handler = /with (approve|reject|propagate)/.exec(body)?.[0];
    expect(messageFor(body)).toContain(`\`${handler}\` cannot follow ${construct}`);
    expect(messageFor(body)).toContain("`handle` block");
  });

  it.each([
    ["a call", '  return read("f") with approve'],
    ["a handle block around a match", `  handle {\n  return ${MATCH}\n  } with approve`],
    [
      "a block arm",
      '  return match(y) {\n    2 => {\n      const r = a() with approve\n      return r\n    }\n    _ => "s"\n  }',
    ],
  ])("still parses with after %s", (_name, body) => {
    expect(messageFor(body)).toBe("");
  });
});

describe("withModifierParser", () => {
  it("should parse const assignment with approve", () => {
    const input = 'const text = read("file.txt") with approve';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.result.type).toBe("withModifier");
      expect(result.result.handlerName).toBe("approve");
      expect(result.result.statement.type).toBe("assignment");
    }
  });

  it("should parse assignment with reject", () => {
    const input = 'const text = read("file.txt") with reject';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.result.handlerName).toBe("reject");
    }
  });

  it("should parse assignment with propagate", () => {
    const input = 'const text = read("file.txt") with propagate';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.result.handlerName).toBe("propagate");
    }
  });

  it("should parse let assignment with approve", () => {
    const input = 'let text = read("file.txt") with approve';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.result.statement.type).toBe("assignment");
    }
  });

  it("should parse bare function call with approve", () => {
    const input = "doSomething() with approve";
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.result.type).toBe("withModifier");
      expect(result.result.handlerName).toBe("approve");
    }
  });

  it("should fail without handler name", () => {
    const input = 'const text = read("file.txt") with';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(false);
  });

  it("should fail with non-builtin handler name", () => {
    const input = 'const text = read("file.txt") with myHandler';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(false);
  });

  it("should not interfere with regular assignments", () => {
    const input = 'const text = read("file.txt")';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(false);
  });

  it("should parse return with approve", () => {
    const input = 'return read("file.txt") with approve';
    const result = withModifierParser(normalizeCode(input));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.result.type).toBe("withModifier");
      expect(result.result.handlerName).toBe("approve");
      expect(result.result.statement.type).toBe("returnStatement");
    }
  });
});
