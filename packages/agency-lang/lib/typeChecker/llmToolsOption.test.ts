import { describe, it, expect } from "vitest";
import { writeFileSync, unlinkSync } from "fs";
import path from "path";
import os from "os";
import { parseAgency } from "../parser.js";
import { SymbolTable } from "../symbolTable.js";
import { buildCompilationUnit } from "../compilationUnit.js";
import { typeCheck } from "./index.js";
import type { TypeCheckError } from "./types.js";

function errorsFrom(source: string): TypeCheckError[] {
  const file = path.join(
    os.tmpdir(),
    `tc-tools-${Date.now()}-${Math.random().toString(36).slice(2)}.agency`,
  );
  writeFileSync(file, source);
  try {
    const absPath = path.resolve(file);
    const symbolTable = SymbolTable.build(absPath, {});
    const parseResult = parseAgency(source, {});
    if (!parseResult.success) throw new Error("Parse failed");
    const info = buildCompilationUnit(parseResult.result, symbolTable, absPath, source);
    return typeCheck(parseResult.result, {}, info).errors;
  } finally {
    unlinkSync(file);
  }
}

const PROGRAM = (tools: string) => `def note(text: string): string {
  """
  Write a note.
  """
  return text
}

def myTools(): any[] {
  return [note]
}

def toolsFor(extra: any[]): any[] {
  return [note, ...extra]
}

node main() {
  const reply: string = llm("hi", tools: ${tools})
  return reply
}
`;

describe("llm() tools option", () => {
  it("accepts a list", () => {
    expect(errorsFrom(PROGRAM("[note]"))).toHaveLength(0);
  });

  it("accepts a function that returns the list", () => {
    expect(errorsFrom(PROGRAM("myTools"))).toHaveLength(0);
  });

  it("accepts a function with its parameters bound", () => {
    expect(errorsFrom(PROGRAM("toolsFor.partial(extra: [])"))).toHaveLength(0);
  });

  it("refuses a string", () => {
    expect(errorsFrom(PROGRAM(`"note"`)).length).toBeGreaterThan(0);
  });
});
