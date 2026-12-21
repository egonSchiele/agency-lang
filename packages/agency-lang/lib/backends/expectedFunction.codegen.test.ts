import { describe, it, expect } from "vitest";
import { parseAgency } from "../parser.js";
import { TypeScriptBuilder } from "./typescriptBuilder.js";
import { TypescriptPreprocessor } from "@/preprocessors/typescriptPreprocessor.js";
import { buildCompilationUnit } from "@/compilationUnit.js";
import { printTs } from "../ir/prettyPrint.js";
import type { AgencyConfig } from "@/config/config.js";

function generate(source: string): string {
  const parseResult = parseAgency(source, {}, false);
  if (!parseResult.success) throw new Error(`Failed to parse: ${parseResult.message}`);
  const info = buildCompilationUnit(parseResult.result);
  const preprocessor = new TypescriptPreprocessor(parseResult.result, {}, info);
  const pre = preprocessor.preprocess();
  const builder = new TypeScriptBuilder({} as AgencyConfig, info, "test.agency");
  return printTs(builder.build(pre));
}

/** The last argument of the generated `hostCall`: whether the host's value
 *  is wrapped in a success. */
function wrapsResult(source: string): string | undefined {
  return generate(source).match(/\.hostCall\([^;]*?,\s*(true|false)\s*\)/)?.[1];
}

describe("whether a host's value is wrapped in a success", () => {
  it("is, for a Result", () => {
    expect(wrapsResult("expected def find(name: string): Result<string>\n")).toBe("true");
  });

  it("is, for an alias of an alias of a Result", () => {
    const source =
      "type Found = Result<string>\ntype Answer = Found\nexpected def find(name: string): Answer\n";
    expect(wrapsResult(source)).toBe("true");
  });

  it("is not, for a plain type or an alias of one", () => {
    expect(wrapsResult("expected def find(name: string): string\n")).toBe("false");
    expect(
      wrapsResult("type Found = string | null\nexpected def find(name: string): Found\n"),
    ).toBe("false");
  });

  // The type checker reports this first. This is the builder's own refusal,
  // for a path with no type check in front of it.
  it("is refused for a union with a Result in it, written directly or through an alias", () => {
    const direct = "expected def find(name: string): Result<string> | null\n";
    const aliased =
      "type Found = Result<string>\ntype Maybe = Found | null\nexpected def find(name: string): Maybe\n";
    expect(() => generate(direct)).toThrow(/AG2025/);
    expect(() => generate(aliased)).toThrow(/AG2025/);
  });
});
