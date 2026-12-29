import { describe, expect, it } from "vitest";
import { allCodes, errorsWithCode } from "./castTestUtils.js";
import { unwrapRefusals } from "./unwrapChecks.js";
import { parseAgency } from "../parser.js";

const PRELUDE = `
effect test::ask { n: number }

def parseName(text: string): Result<string> {
  if (text == "") {
    return failure("empty")
  }
  return success(text)
}

def ask(n: number): Result<number> {
  interrupt test::ask("ok?", { n: n })
  return success(n)
}

def use(value: any): any {
  return value
}
`;

const inMain = (body: string) =>
  `${PRELUDE}node main(): Result<string> {\n  const a: any = 1\n${body}\n  return success("ok")\n}\n`;
const count = (source: string, code: string) => errorsWithCode(source, code).length;

describe("AG2024: the enclosing function must be able to return a failure", () => {
  it("a def declared to return string cannot use ?", () => {
    const source = `${PRELUDE}def f(): string {\n  return parseName("x")?\n}\n`;
    expect(count(source, "AG2024")).toBe(1);
  });

  it("a def declared to return Result may", () => {
    const source = `${PRELUDE}def f(): Result<string> {\n  return success(parseName("x")?)\n}\n`;
    expect(count(source, "AG2024")).toBe(0);
  });

  it("a def declared to return string | Result may", () => {
    const source = `${PRELUDE}def f(): string | Result<string> {\n  return parseName("x")?\n}\n`;
    expect(count(source, "AG2024")).toBe(0);
  });

  it("a def with no declared return type is not checked", () => {
    const source = `${PRELUDE}def f() {\n  return parseName("x")?\n}\n`;
    expect(count(source, "AG2024")).toBe(0);
  });

  it("? inside a block argument is not checked against the def", () => {
    const source = `${PRELUDE}def f(): string {\n  const xs = map([1]) as x {\n    return parseName("a")?\n  }\n  return "ok"\n}\n`;
    expect(count(source, "AG2024")).toBe(0);
  });

  it("names the function and its declared type", () => {
    const source = `${PRELUDE}def f(): string {\n  return parseName("x")?\n}\n`;
    const [error] = errorsWithCode(source, "AG2024");
    expect(error.message).toContain("returns a failure from `f`");
    expect(error.message).toContain("declared to return `string`");
  });
});

describe("AG1021: positions the hoist pass cannot lower", () => {
  it.each(['success(1) |> use(parseName("x")?)', 'try use(parseName("x")?)'])(
    "refuses %s",
    (expr) => {
      expect(count(inMain(`  const r = ${expr}`), "AG1021")).toBe(1);
    },
  );

  // The operator becomes an `if`, and the early return a statement in it.
  it.each([
    'a && parseName("x")?',
    'a || parseName("x")?',
    'a ?? parseName("x")?',
    'parseName("x") catch parseName("y")?',
  ])("allows %s", (expr) => {
    expect(count(inMain(`  const r = ${expr}`), "AG1021")).toBe(0);
  });

  // The `?` would leave the function before the `catch` could look at it.
  it.each([
    'parseName("x")? catch ""',
    'use(parseName("x")?) catch ""',
    '(a && parseName("x")?) catch ""',
    '(parseName("x")? catch "") catch ""',
  ])("refuses %s, where the fallback would never be used", (expr) => {
    expect(count(inMain(`  const r = ${expr}`), "AG1021")).toBe(1);
  });

  it("allows a ? in a block body on the left of catch, which returns from the block", () => {
    const line = `  const r = map([1]) as x {\n    return parseName("x")?\n  } catch ""`;
    expect(count(inMain(line), "AG1021")).toBe(0);
  });

  it("allows a ? on the right of +=", () => {
    expect(count(inMain(`  let n = 0\n  n += parseName("x")?.length`), "AG1021")).toBe(0);
  });

  it("refuses a ? on the right of ??=, which the pass leaves alone", () => {
    expect(count(inMain(`  let n: any = null\n  n ??= parseName("x")?`), "AG1021")).toBe(1);
  });

  it("its own line is fine", () => {
    expect(count(inMain(`  const r = parseName("x")?`), "AG1021")).toBe(0);
  });

  it("under with approve is fine", () => {
    expect(count(inMain(`  const r = ask(1)? with approve`), "AG1021")).toBe(0);
  });

  it("after try is fine, because the ? applies to the try and not inside it", () => {
    expect(count(inMain(`  const r = try parseName("x")?`), "AG1021")).toBe(0);
  });

  it("the message names the expression", () => {
    const [error] = errorsWithCode(inMain(`  const r = try use(parseName("x")?)`), "AG1021");
    // expressionToString prints string literals without quotes.
    expect(error.message).toContain("`parseName(x)?` cannot be lowered");
  });

  it("the message stops at the first ? when the chain continues", () => {
    const [error] = errorsWithCode(inMain(`  const r = try use(parseName("x")?.length)`), "AG1021");
    expect(error.message).toContain("`parseName(x)?` cannot be lowered");
    expect(error.message).toContain("`const value = parseName(x)?`");
  });
});

describe("AG1022: outside every body", () => {
  it("a module-level initializer", () => {
    const source = `${PRELUDE}const top = parseName("x")?\nnode main() {\n  return top\n}\n`;
    expect(count(source, "AG1022")).toBe(1);
  });

  it("a parameter default", () => {
    // A default is a literal; an array literal may hold any expression.
    const source = `${PRELUDE}def f(names: any = [parseName("x")?]): any {\n  return names\n}\n`;
    expect(count(source, "AG1022")).toBe(1);
  });
});

describe("AG1023: a handler body", () => {
  it("refuses ? inside with (intr) { ... }", () => {
    const source = inMain(
      `  handle {\n    use(1)\n  } with (intr) {\n    const r = parseName("x")?\n    return approve()\n  }`,
    );
    expect(count(source, "AG1023")).toBe(1);
  });
});

describe("AG1024: a parallel arm", () => {
  it("refuses ? at the top level of an arm", () => {
    const source = inMain(
      `  parallel {\n    const p = parseName("x")?\n    const q = parseName("y")\n  }`,
    );
    expect(count(source, "AG1024")).toBe(1);
  });

  it("allows ? inside a block argument in an arm", () => {
    const source = inMain(
      `  parallel {\n    const p = map([1]) as n {\n      return parseName("x")?\n    }\n    const q = parseName("y")\n  }`,
    );
    expect(count(source, "AG1024")).toBe(0);
  });
});

describe("AG1025: an assignment target", () => {
  it("refuses obj?.field = 1", () => {
    expect(count(inMain(`  let o: any = {}\n  o?.field = 1`), "AG1025")).toBe(1);
  });
});

describe("unwrapRefusals runs on the bare tree, so the compile path can call it with the checker off", () => {
  it("reports AG1021 for a ? in a tried call without any type information", () => {
    const parsed = parseAgency(
      `def g(): Result<number> {\n  return success(1)\n}\n\ndef f(): Result<number> {\n  const r = try use(g()?)\n  return success(r)\n}\n`,
      {},
      false,
    );
    if (!parsed.success) throw new Error(parsed.message);
    const codes = unwrapRefusals(parsed.result.nodes).map((error) => error.code);
    expect(codes).toEqual(["AG1021"]);
  });

  it("reports nothing for a ? on its own line", () => {
    const parsed = parseAgency(
      `def g(): Result<number> {\n  return success(1)\n}\n\ndef f(): Result<number> {\n  const r = g()?\n  return success(r)\n}\n`,
      {},
      false,
    );
    if (!parsed.success) throw new Error(parsed.message);
    expect(unwrapRefusals(parsed.result.nodes)).toEqual([]);
  });
});

describe("a clean program", () => {
  it("reports nothing", () => {
    expect(
      allCodes(inMain(`  const r = parseName("x")?\n  const s = ask(2)? with approve`)),
    ).toEqual([]);
  });
});
