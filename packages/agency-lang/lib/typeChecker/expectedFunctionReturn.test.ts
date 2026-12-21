import { describe, it, expect } from "vitest";
import { typecheckSource } from "./testUtils.js";

const codes = (source: string) => typecheckSource(source).map((error) => error.code);

describe("the return type of an expected function", () => {
  it("cannot be a union with a Result in it", () => {
    expect(codes("expected def find(name: string): Result<string> | null\n")).toContain("AG2025");
  });

  it("cannot be one through an alias", () => {
    const source =
      "type Found = Result<string>\ntype Maybe = Found | null\nexpected def find(name: string): Maybe\n";
    expect(codes(source)).toContain("AG2025");
  });

  it("can be a Result, a union inside a Result, or a plain union", () => {
    const allowed = ["Result<string>", "Result<string | null>", "string | null"];
    const found = allowed.flatMap((type) => codes(`expected def find(name: string): ${type}\n`));
    expect(found).not.toContain("AG2025");
  });

  it("does not limit an ordinary def", () => {
    expect(
      codes("def find(name: string): Result<string> | null {\n  return null\n}\n"),
    ).not.toContain("AG2025");
  });
});
