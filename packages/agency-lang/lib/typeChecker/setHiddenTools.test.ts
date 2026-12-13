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
    `tc-hidden-${Date.now()}-${Math.random().toString(36).slice(2)}.agency`,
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

const PROGRAM = (argument: string) => `import { setHiddenTools } from "std::thread"

def catalog(): any[] {
  return []
}

node main() {
  setHiddenTools(${argument})
}
`;

describe("setHiddenTools argument", () => {
  it("accepts the function itself", () => {
    expect(errorsFrom(PROGRAM("catalog"))).toHaveLength(0);
  });

  it("refuses the list the function returns, and says it wants a function", () => {
    const errors = errorsFrom(PROGRAM("catalog()"));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/\(\) => any\[\]|\(\) -> any\[\]/);
  });
});
