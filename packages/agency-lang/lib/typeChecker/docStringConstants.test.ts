import { describe, expect, it } from "vitest";
import { generateTypeScript } from "../backends/typescriptGenerator.js";
import { parseAgency } from "../parser.js";
import { docStringRefusals } from "./docStringConstants.js";
import { typecheckSource } from "./testUtils.js";

function parsed(source: string) {
  const result = parseAgency(source, {}, false);
  if (!result.success) {
    throw new Error(`parse failed: ${result.message}`);
  }
  return result.result;
}

/** `declarations`, then a function whose docstring is `docString`. */
const program = (declarations: string, docString: string) =>
  `${declarations}\n\ndef greet(name: string): string {\n  """${docString}"""\n  return name\n}\n`;

/** The tool definition `greet` compiles to, as generated code. */
function generatedTool(source: string): string {
  const code = generateTypeScript(parsed(source), undefined, undefined, "test.agency");
  const start = code.indexOf("toolDefinition: {");
  return code.slice(start, code.indexOf("}, __toolRegistry)", start));
}

const refused = (source: string) =>
  docStringRefusals(parsed(source).nodes).map((error) => [error.code, Object.values(error.params)]);

describe("a constant in a docstring", () => {
  it.each([
    ["a string", 'const v = "2.0"', "2.0"],
    ["a joined string", 'const v = "2" + ".0"', "2.0"],
    ["a number, as an interpolation prints it", "const v = 1.0", "1"],
    ["a number with no leading digit", "const v = .5", "0.5"],
    ["a number with a trailing zero", "const v = 10.50", "10.5"],
    ["a negative number", "const v = -1", "-1"],
    ["a boolean", "const v = true", "true"],
    ["a static const", 'static const v = "s"', "s"],
    ["an exported static const", "export static const v = 7", "7"],
    ["a constant with a type", 'const v: string = "t"', "t"],
    ["a constant with a handler", 'const v = "a" with approve', "a"],
    [
      "a string that uses an earlier constant",
      'const n = 3\nconst v = "at most ${n}"',
      "at most 3",
    ],
    [
      "a string that uses a number, with the string's own value",
      'const price = 10.50\nconst v = "costs ${price}"',
      "costs 10.5",
    ],
    ["a multi-line string, unchanged", 'const v = """one\n    two"""', "one\n    two"],
  ])("writes in %s", (_name, declaration, text) => {
    const source = program(declaration, "Up to [${v}].");
    expect(refused(source)).toEqual([]);
    expect(generatedTool(source)).toContain(`description: \`Up to [${text}].\``);
  });

  it("escapes what a template literal would read as code", () => {
    const source = program('const v = "a \\"b\\" `c` \\${d}"', "Say ${v}");
    expect(generatedTool(source)).toContain('description: `Say a "b" \\`c\\` \\${d}`');
  });

  it("moves an @param entry with a constant onto the argument", () => {
    const tool = generatedTool(
      program("const max = 5", "Greets.\n\n  @param name - At most ${max} letters\n  "),
    );
    expect(tool).toContain("description: `Greets.`");
    expect(tool).toContain("At most 5 letters");
  });

  it("reads an @param line that a constant holds", () => {
    const tool = generatedTool(program('const doc = "@param name - Who"', "Greets.\n${doc}"));
    expect(tool).toContain("description: `Greets.`");
    expect(tool).toContain("Who");
  });

  it.each(["handoff def", "decorator def"])("works on a %s", (keyword) => {
    const params = keyword === "decorator def" ? "call, block" : "name: string";
    const source = `const v = "2.0"\n\n${keyword} f(${params}) {\n  """Version \${v}."""\n  return 1\n}\n`;
    expect(generatedTool(source)).toContain("description: `Version 2.0.`");
  });
});

describe("AG6047: a docstring that interpolates anything else", () => {
  it.each([
    ["a call", "", "tagOf(1)"],
    ["a let", 'let v = "2.0"', "v"],
    ["a computed constant", "const v = tagOf(1)", "v"],
    ["a calculation", "const v = 5", "v * 2"],
    ["a field", 'const v = { version: "2.0" }', "v.version"],
    ["an object", "const v = { a: 1 }", "v"],
    ["null", "const v = null", "v"],
    ["a duration", "const v = 30s", "v"],
    ["an amount of money", "const v = $5", "v"],
    ["a checked constant, which holds a Result", 'const v: string! = "c"', "v"],
    ["an imported Agency constant", 'import { v } from "./other.agency"', "v"],
    ["an imported JavaScript value", 'import { v } from "./other.js"', "v"],
    ["a JavaScript global", "", "process.env.HOME"],
    ["a string that uses a let", 'let n = 1\nconst v = "x${n}"', "v"],
    ["a name that every object has", "", "constructor"],
    ["a constant whose name a let declares again", 'const v = "first"\nlet v = "second"', "v"],
    ["a constant whose name a call sets again", 'const v = "first"\nconst v = tagOf(1)', "v"],
    ["a string that uses a name set twice", 'const n = 1\nlet n = 2\nconst v = "x${n}"', "v"],
    ["a negative constant, named as written", "const v = 5", "-v"],
    ["a negated constant, named as written", "const v = true", "!v"],
  ])("refuses %s", (_name, declaration, expression) => {
    const source = program(declaration, `Up to \${${expression}}.`);
    expect(refused(source)).toEqual([["AG6047", [expression]]]);
  });

  it("refuses a call that takes a block", () => {
    const source = program("", "Doubled: ${map([1, 2]) as p { return p * 2 }}");
    expect(refused(source).map(([code]) => code)).toEqual(["AG6047"]);
  });

  it("stops code generation when no compile path checked", () => {
    expect(() => generatedTool(program("", "Version ${tagOf(1)}"))).toThrow("AG6047");
  });
});

// `tests/agency-js/test-cli-agency-only/bound-docstring.agency` only looks for
// a refused compile, which AG6047 now gives on its own. This looks for the
// sandbox's error.
it("the --agency-only name check still reads docstrings", () => {
  const source = `${program("", "home is ${process.env.HOME}")}\nnode main() {\n  return 1\n}\n`;
  const codes = (jsGlobals: "sandbox" | "all") =>
    typecheckSource(source, { typechecker: { jsGlobals } }).map((error) => error.code);
  const added = codes("sandbox").filter((code) => !codes("all").includes(code));
  expect(added).toEqual(["AG4007"]);
});

describe("AG6002: a docstring that interpolates a parameter", () => {
  it("wins over a constant with the same name, and is the only error", () => {
    expect(refused(program("const name = 10", "Greets ${name}"))).toEqual([["AG6002", ["name"]]]);
  });
});

describe("a node's docstring", () => {
  const node = (docString: string) =>
    `const version = "2.0"\nlet label = "x"\n\nnode main(user: string) {\n  """${docString}"""\n  return 1\n}\n`;
  const docStringCodes = (source: string) =>
    typecheckSource(source, {})
      .map((error) => error.code)
      .filter((code) => code === "AG6002" || code === "AG6047");

  it("is not refused by the compile path, because it never reaches generated code", () => {
    const source = node("Greets ${user} ${tagOf(1)}");
    expect(refused(source)).toEqual([]);
    expect(() =>
      generateTypeScript(parsed(source), undefined, undefined, "test.agency"),
    ).not.toThrow();
  });

  it.each([
    ["a constant", "Version ${version}", []],
    ["a let", "Greets ${label}", ["AG6047"]],
    ["a call", "Greets ${tagOf(1)}", ["AG6047"]],
    ["a parameter", "Greets ${user}", ["AG6002"]],
  ])("follows the same rule in the type checker: %s", (_name, docString, codes) => {
    expect(docStringCodes(node(docString))).toEqual(codes);
  });
});
