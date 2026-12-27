import { describe, it, expect } from "vitest";
import { typecheckSource } from "./testUtils.js";

const notAssignable = (src: string) =>
  typecheckSource(src).filter((e) => /not assignable/.test(e.message));

describe("try expression: Result typing", () => {
  it("wraps a plain return type in a Result", () => {
    const src = (annotation: string) => `def f(): number { return 1 }
node main() {
  const x: Result<${annotation}> = try f()
  return "ok"
}`;
    expect(notAssignable(src("number"))).toHaveLength(0);
    expect(notAssignable(src("string")).length).toBeGreaterThan(0);
  });

  it("passes a Result named by a type alias through", () => {
    const src = (annotation: string) => `type R = Result<number>
def f(): R { return success(1) }
node main() {
  const x: Result<${annotation}> = try f()
  return "ok"
}`;
    expect(notAssignable(src("number"))).toHaveLength(0);
    expect(notAssignable(src("string")).length).toBeGreaterThan(0);
  });

  it("takes the success type from each Result in a union", () => {
    const src = (annotation: string) => `def f(): Result<number> | string { return success(1) }
node main() {
  const x: Result<${annotation}> = try f()
  return "ok"
}`;
    expect(notAssignable(src("number | string"))).toHaveLength(0);
    expect(notAssignable(src("boolean")).length).toBeGreaterThan(0);
  });
});

describe("try llm(...) where a Result is expected", () => {
  const declarations = `type Count = { n: number }
type Outcome = Result<Count>
def countToThree(): Count {
  return llm("Count to three.")
}
`;
  const errorCodes = (body: string) => typecheckSource(declarations + body).map((e) => e.code);

  it.each([
    [
      "an assignment",
      'node main() {\n  const result: Result<Count> = try llm("Count.")\n  return result\n}\n',
    ],
    [
      "an assignment to an alias of a Result",
      'node main() {\n  const result: Outcome = try llm("Count.")\n  return result\n}\n',
    ],
    ["a return", 'def counted(): Result<Count> {\n  return try llm("Count.")\n}\n'],
  ])("names the workaround once, in place of AG2001: %s", (_where, body) => {
    expect(errorCodes(body)).toEqual(["AG2026"]);
  });

  it("names the type the function should return", () => {
    const [error] = typecheckSource(
      declarations + 'node main() {\n  const result: Outcome = try llm("Count.")\n}\n',
    );
    expect(error.message).toBe(
      "`try llm(...)` always returns text, so it does not fit 'Outcome'. " +
        "Put the `llm()` call in a function that returns 'Count', and use `try` on that function.",
    );
  });

  it.each([
    ["a Result of text", 'const result: Result<string> = try llm("Count.")'],
    ["the workaround", "const result: Result<Count> = try countToThree()"],
  ])("accepts %s", (_what, statement) => {
    expect(errorCodes(`node main() {\n  ${statement}\n  return result\n}\n`)).toEqual([]);
  });

  it("leaves a target that is not a Result to AG2001", () => {
    const body = 'node main() {\n  const result: Count = try llm("Count.")\n  return result\n}\n';
    expect(errorCodes(body)).toEqual(["AG2001"]);
  });
});
