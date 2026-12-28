import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  generateDoc,
  extractSummaryOverride,
  firstParagraph,
  firstSentence,
  sanitizeDescription,
  moduleDescription,
} from "./doc.js";
import { stripDocCommentMarkers } from "../utils/moduleDoc.js";
import type { AgencyMultiLineComment } from "@/types.js";
import * as fs from "fs";
import * as path from "path";

const tmpDir = path.join(process.env.TMPDIR || "/tmp", "agency-doc-test");

function moduleComment(content: string): AgencyMultiLineComment {
  return {
    type: "multiLineComment",
    content,
    isDoc: true,
    isModuleDoc: true,
  } as AgencyMultiLineComment;
}

describe("stripDocCommentMarkers", () => {
  it("removes the leading * from every line of a JSDoc-style comment", () => {
    expect(stripDocCommentMarkers("\n * First line.\n *\n * Second line.\n ")).toBe(
      "\nFirst line.\n\nSecond line.\n ",
    );
  });

  it("keeps a comment that is nothing but Markdown bullets", () => {
    const content = "\n* one\n* two\n";
    expect(stripDocCommentMarkers(content)).toBe(content);
  });

  it("keeps Markdown bullets in a comment that is not JSDoc style", () => {
    const content = "\nThe options:\n\n* one\n* two\n";
    expect(stripDocCommentMarkers(content)).toBe(content);
  });
});

describe("firstParagraph", () => {
  it("takes the leading prose and stops at a blank line", () => {
    expect(firstParagraph("\n  One. Two.\n\n  Later.")).toBe("One. Two.");
  });

  it("stops at an indented code fence (trims before the check)", () => {
    expect(firstParagraph("\n  First line.\n  ```ts\n  code\n  ```\n")).toBe("First line.");
  });

  it("collapses internal whitespace and newlines to single spaces", () => {
    expect(firstParagraph("\n  a\n  b   c\n")).toBe("a b c");
  });

  it("returns empty string when there is no prose", () => {
    expect(firstParagraph("\n\n")).toBe("");
  });
});

describe("extractSummaryOverride", () => {
  it("pulls a leading @summary line and removes it from the body", () => {
    const { override, body } = extractSummaryOverride(
      "\n  @summary Short thing.\n  Long body prose.\n",
    );
    expect(override).toBe("Short thing.");
    expect(body).not.toContain("@summary");
    expect(body).toContain("Long body prose.");
  });

  it("returns null override and unchanged body when there is no @summary", () => {
    const { override, body } = extractSummaryOverride("\n  Just prose.\n");
    expect(override).toBeNull();
    expect(body).toBe("\n  Just prose.\n");
  });

  it("treats a bare @summary with no text as no override", () => {
    const { override } = extractSummaryOverride("\n  @summary\n  Body.\n");
    expect(override).toBeNull();
  });

  it("does not treat @summaryfoo (no boundary) as an override", () => {
    const { override, body } = extractSummaryOverride("\n  @summaryfoo bar\n  Body.\n");
    expect(override).toBeNull();
    expect(body).toContain("@summaryfoo bar");
  });
});

describe("firstSentence", () => {
  it("takes text up to the first sentence terminator", () => {
    expect(firstSentence("Fetch URLs. Returns text, JSON, or Markdown.")).toBe("Fetch URLs.");
  });

  it("returns the whole string when there is no terminator", () => {
    expect(firstSentence("Wikidata — the open knowledge graph")).toBe(
      "Wikidata — the open knowledge graph",
    );
  });

  it("keeps a one-sentence string with an internal colon intact", () => {
    expect(firstSentence("Helpers: round, add, and subtract.")).toBe(
      "Helpers: round, add, and subtract.",
    );
  });
});

describe("sanitizeDescription", () => {
  it("removes double quotes and backslashes", () => {
    expect(sanitizeDescription('e.g. "America/New_York" path\\x')).toBe(
      "e.g. America/New_York pathx",
    );
  });

  it("strips a leading Markdown heading marker", () => {
    expect(sanitizeDescription("## Wikidata — the open knowledge graph")).toBe(
      "Wikidata — the open knowledge graph",
    );
  });

  it("does not cap long text", () => {
    const long = "word ".repeat(60).trim(); // ~299 chars
    const out = sanitizeDescription(long);
    expect(out).toBe(long);
    expect(out).not.toContain("…");
  });
});

describe("moduleDescription", () => {
  it("derives the first sentence when there is no @summary", () => {
    expect(
      moduleDescription(moduleComment("\n  Fetch URLs. Returns text.\n\n  ```ts\n  x\n  ```")),
    ).toBe("Fetch URLs.");
  });

  it("prefers an explicit @summary override", () => {
    expect(moduleDescription(moduleComment("\n  @summary Short.\n  Long prose."))).toBe("Short.");
  });

  it("returns null when the comment is missing", () => {
    expect(moduleDescription(undefined)).toBeNull();
  });
});

beforeEach(() => {
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Collect what a doc run writes to stderr. */
function captureStderr(run: () => void): string[] {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.join(" "));
  };
  try {
    run();
  } finally {
    console.error = original;
  }
  return errors;
}

describe("generateDoc", () => {
  it("writes a constant's text where a docstring interpolates it", () => {
    const inputDir = path.join(tmpDir, "input-docstring-constants");
    const outputDir = path.join(tmpDir, "output-docstring-constants");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "notes.agency"),
      `const maxResults = 10

export def search(query: string): string[] {
  """
  Searches the notes. Returns at most \${maxResults} results.

  @param query - At most \${maxResults} words
  """
  return []
}

export node entry(folder: string) {
  """
  Runs a search for at most \${maxResults} results.
  """
  return search(folder)
}
`,
    );

    generateDoc({}, path.join(inputDir, "notes.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "notes.md"), "utf-8");

    expect(output).toContain("Searches the notes. Returns at most 10 results.");
    expect(output).toContain("| query | `string` |  | At most 10 words |");
    expect(output).toContain("Runs a search for at most 10 results.");
    expect(output).not.toContain("maxResults}");
  });

  it("shows a parameter's aliases on the signature and in the parameter table", () => {
    const inputDir = path.join(tmpDir, "input-aliases");
    const outputDir = path.join(tmpDir, "output-aliases");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "http.agency"),
      `/** @module
 * Fetching.
 */
export def fetch(baseUrl | url: string, path: string = ""): string {
  return baseUrl + path
}
`,
    );

    generateDoc({}, path.join(inputDir, "http.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "http.md"), "utf-8");

    expect(output).toContain("baseUrl | url: string");
    expect(output).toContain("| baseUrl (also `url`) | `string` |");
    expect(output).toContain("| path | `string` |");
  });

  it("keeps a bullet list written inside a JSDoc-style module comment", () => {
    const inputDir = path.join(tmpDir, "input-jsdoc-bullets");
    const outputDir = path.join(tmpDir, "output-jsdoc-bullets");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "modes.agency"),
      `/** @module
 * Modes:
 * * fast
 * * slow
 */
export def run(): string {
  return "x"
}
`,
    );

    generateDoc({}, path.join(inputDir, "modes.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "modes.md"), "utf-8");

    expect(output).toContain("Modes:\n* fast\n* slow");
  });

  it("renders a JSDoc-style doc comment without its * markers", () => {
    const inputDir = path.join(tmpDir, "input-jsdoc-markers");
    const outputDir = path.join(tmpDir, "output-jsdoc-markers");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "jsdoc.agency"),
      `/**
 * Discover commands under dir. Each file
 * becomes one command record.
 */
export def discover(dir: string): string {
  return dir
}
`,
    );

    generateDoc({}, path.join(inputDir, "jsdoc.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "jsdoc.md"), "utf-8");

    expect(output).toContain("Discover commands under dir. Each file\nbecomes one command record.");
    expect(output).not.toContain("* Discover");
    expect(output).not.toContain("* becomes");
  });

  it("keeps alias source trivia but omits function signature trivia", () => {
    const inputDir = path.join(tmpDir, "input-display-types");
    const outputDir = path.join(tmpDir, "output-display-types");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "display.agency"),
      `export type Input = {
  @validate(isPresent)
  @jsonSchema({ description: "stable identifier" })
  id: string, // keep id
  nested: {
    @jsonSchema({ description: "nested value" })
    value: string // keep nested
  }
}

export def load(
  // parameter keep
  input: {
  id: string // keep
}): {
  value: string // keep
} {
  return { value: input.id }
}
`,
    );

    generateDoc({}, path.join(inputDir, "display.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "display.md"), "utf-8");

    expect(output).toContain(`### Input

\`\`\`ts
export type Input = {
  @validate(isPresent)
  @jsonSchema({
    description: "stable identifier"
  })
  id: string; // keep id
  nested: {
    @jsonSchema({
      description: "nested value"
    })
    value: string // keep nested
  }
}
\`\`\``);
    expect(output).toContain(`### load

\`\`\`ts
load(input: { id: string }): { value: string }
\`\`\``);
    expect(output).not.toContain("// parameter keep");
    expect(output).not.toContain("id: string // keep\n}):");
    expect(output).not.toContain("{ value: string // keep }");
  });

  it("renders a function's raises clause and wraps a long signature", () => {
    const inputDir = path.join(tmpDir, "input-raises");
    const outputDir = path.join(tmpDir, "output-raises");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "cfg.agency"),
      "export def load(path: string, encoding: string, fallback: string, retries: number): string raises <std::read> {\n" +
        "  return read(path)\n}\n",
    );

    generateDoc({}, path.join(inputDir, "cfg.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "cfg.md"), "utf-8");

    // The declared raises clause is rendered in the signature.
    expect(output).toContain("raises <std::read>");
    // The long signature wraps one param per line (not one long line).
    expect(output).toContain("load(\n  path: string,");
  });

  it("generates docs for a file with types, functions, and nodes", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "test.agency"),
      `
export type User = {
  @jsonSchema({ description: "The user's name" })
  name: string,
  @jsonSchema({ description: "The user's age" })
  age: number
}

type Internal = {
  id: string
}

export def greet(name: string): string {
  """Greet the user by name."""
  return "Hello, " + name
}

export def add(a: number, b: number): number {
  """
  Add two numbers together.
  """
  return a + b
}

export node main() {
  const result = llm("Say hello")
  print(result)
}
`,
    );

    generateDoc({}, path.join(inputDir, "test.agency"), outputDir);

    const output = fs.readFileSync(path.join(outputDir, "test.md"), "utf-8");

    // Title
    expect(output).toContain("# test");

    // Types section — rendered as code fences via agency generator
    expect(output).toContain("## Types");
    expect(output).toContain("### User");
    expect(output).toContain("```ts\nexport type User =");
    expect(output).toContain("name: string");
    expect(output).toContain("age: number");
    expect(output).not.toContain("### Internal");

    // Functions section — heading is name only, signature in code fence
    expect(output).toContain("## Functions");
    expect(output).toContain("### greet");
    expect(output).toContain("```ts\ngreet(name: string): string\n```");
    expect(output).toContain("Greet the user by name.");
    expect(output).toContain("### add");
    expect(output).toContain("```ts\nadd(a: number, b: number): number\n```");
    expect(output).toContain("Add two numbers together.");
    expect(output).toContain("**Returns:** `number`");

    // Nodes section — heading is name only, signature in code fence
    expect(output).toContain("## Nodes");
    expect(output).toContain("### main");
    expect(output).toContain("```ts\nmain()\n```");
  });

  it("generates docs for a directory recursively", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    const subDir = path.join(inputDir, "agents");
    fs.mkdirSync(subDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "utils.agency"),
      `
export def helper(): string {
  """A helper function."""
  return "help"
}
`,
    );

    fs.writeFileSync(
      path.join(subDir, "chat.agency"),
      `
export node main() {
  print("hello")
}
`,
    );

    generateDoc({}, inputDir, outputDir);

    // Check files exist with mirrored structure
    expect(fs.existsSync(path.join(outputDir, "utils.md"))).toBe(true);
    expect(fs.existsSync(path.join(outputDir, "agents", "chat.md"))).toBe(true);

    const utilsDoc = fs.readFileSync(path.join(outputDir, "utils.md"), "utf-8");
    expect(utilsDoc).toContain("### helper");
    expect(utilsDoc).toContain("```ts\nhelper(): string\n```");
    expect(utilsDoc).toContain("A helper function.");

    const chatDoc = fs.readFileSync(path.join(outputDir, "agents", "chat.md"), "utf-8");
    expect(chatDoc).toContain("### main");
    expect(chatDoc).toContain("```ts\nmain()\n```");
  });

  it("omits empty sections", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "nodetonly.agency"),
      `
export node main() {
  print("hello")
}
`,
    );

    generateDoc({}, path.join(inputDir, "nodetonly.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "nodetonly.md"), "utf-8");

    expect(output).toContain("## Nodes");
    expect(output).not.toContain("## Types");
    expect(output).not.toContain("## Functions");
  });

  it("prints a function's decorators above its signature, and still hides a @hidden one", () => {
    const inputDir = path.join(tmpDir, "input-decorated");
    const outputDir = path.join(tmpDir, "output-decorated");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "decorated.agency"),
      `
def budgeted(cost: number, time: number, block: () -> any): any {
  return block()
}

@budgeted(cost: maxCost, time: maxTime)
export def research(task: string, maxCost: number, maxTime: number): string {
  return task
}

@hidden
@budgeted(cost: 1, time: 2)
export def scaffolding(): string {
  return "x"
}
`,
    );

    generateDoc({}, path.join(inputDir, "decorated.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "decorated.md"), "utf-8");

    expect(output).toContain(
      "```ts\n@budgeted(cost: maxCost, time: maxTime)\nresearch(task: string, maxCost: number, maxTime: number): string\n```",
    );
    expect(output).not.toContain("### scaffolding");
  });

  it("omits @hidden declarations but keeps their plain siblings", () => {
    const inputDir = path.join(tmpDir, "input-hidden");
    const outputDir = path.join(tmpDir, "output-hidden");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "mixed.agency"),
      `
@hidden
export type EvalInput = {
  goal: string
}

export type Report = {
  text: string
}

@hidden
export def evalHelper(): string {
  return "scaffolding"
}

export def realWork(): string {
  return "surface"
}

@hidden
export const EVAL_SEED: number = 7

export const VERSION: number = 1
`,
    );

    generateDoc({}, path.join(inputDir, "mixed.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "mixed.md"), "utf-8");

    // Asserting the SIBLINGS survive is what makes the negatives evidence:
    // a filter that dropped everything would pass the "not.toContain" half.
    expect(output).toContain("### Report");
    expect(output).toContain("### realWork");
    expect(output).toContain("### VERSION");
    expect(output).not.toContain("### EvalInput");
    expect(output).not.toContain("### evalHelper");
    expect(output).not.toContain("### EVAL_SEED");
  });

  it("drops the whole section when every declaration in it is hidden", () => {
    const inputDir = path.join(tmpDir, "input-allhidden");
    const outputDir = path.join(tmpDir, "output-allhidden");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "allhidden.agency"),
      `
@hidden
export type Only = {
  a: number
}

@hidden
export node evalMain(): number {
  return 1
}

export def keepMe(): number {
  return 2
}
`,
    );

    generateDoc({}, path.join(inputDir, "allhidden.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "allhidden.md"), "utf-8");

    expect(output).toContain("## Functions");
    expect(output).not.toContain("## Types");
    expect(output).not.toContain("## Nodes");
  });

  it("omits a node that is not exported", () => {
    const inputDir = path.join(tmpDir, "input-privnode");
    const outputDir = path.join(tmpDir, "output-privnode");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "nodes.agency"),
      `
export node published(): number {
  return 1
}

node internal(): number {
  return 2
}
`,
    );

    generateDoc({}, path.join(inputDir, "nodes.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "nodes.md"), "utf-8");

    expect(output).toContain("### published");
    expect(output).not.toContain("### internal");
  });

  it("does not link to a @hidden type from another page", () => {
    const inputDir = path.join(tmpDir, "input-hiddenlink");
    const outputDir = path.join(tmpDir, "output-hiddenlink");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "types.agency"),
      `
@hidden
export type Secret = {
  a: number
}

export type Public = {
  b: number
}
`,
    );
    fs.writeFileSync(
      path.join(inputDir, "uses.agency"),
      `
export def takesSecret(s: Secret): Public {
  return { b: 1 }
}
`,
    );

    generateDoc({}, inputDir, outputDir);
    const uses = fs.readFileSync(path.join(outputDir, "uses.md"), "utf-8");

    // `Public` still renders a section, so it stays a link target. `Secret`
    // renders none, so a link to it would point at an anchor that does not
    // exist — it must come out as plain code instead.
    expect(uses).toContain("[Public](types.md#public)");
    expect(uses).not.toContain("(types.md#secret)");
    expect(uses).toContain("`Secret`");
  });

  it("hides an effect declaration", () => {
    const inputDir = path.join(tmpDir, "input-hiddeneffect");
    const outputDir = path.join(tmpDir, "output-hiddeneffect");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "effects.agency"),
      `
@hidden
effect myapp::internal { a: string }

effect myapp::confirm { question: string }
`,
    );

    generateDoc({}, path.join(inputDir, "effects.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "effects.md"), "utf-8");

    expect(output).toContain("### myapp::confirm");
    expect(output).not.toContain("### myapp::internal");
  });

  it("warns about a @hidden that has no declaration to attach to", () => {
    const inputDir = path.join(tmpDir, "input-straytag");
    const outputDir = path.join(tmpDir, "output-straytag");
    fs.mkdirSync(inputDir, { recursive: true });

    // Trailing tag: there is no following declaration for it to land on.
    fs.writeFileSync(
      path.join(inputDir, "stray.agency"),
      `
export def f(): number {
  return 1
}

@hidden
`,
    );

    const errors = captureStderr(() =>
      generateDoc({}, path.join(inputDir, "stray.agency"), outputDir),
    );

    const output = fs.readFileSync(path.join(outputDir, "stray.md"), "utf-8");
    expect(output).toContain("### f");
    expect(errors.some((e) => e.includes("@hidden") && e.includes("stray.agency:6"))).toBe(true);
  });

  it("warns about a @hidden stranded inside a function body", () => {
    const inputDir = path.join(tmpDir, "input-bodytag");
    const outputDir = path.join(tmpDir, "output-bodytag");
    fs.mkdirSync(inputDir, { recursive: true });

    // Tag attachment recurses into bodies, so it can strand a tag there
    // too — above a `return`, which is not an attach target.
    fs.writeFileSync(
      path.join(inputDir, "body.agency"),
      `
export def f(): number {
  @hidden
  return 1
}
`,
    );

    const errors = captureStderr(() =>
      generateDoc({}, path.join(inputDir, "body.agency"), outputDir),
    );

    expect(errors.some((e) => e.includes("@hidden") && e.includes("body.agency:3"))).toBe(true);
  });

  it("re-warns about a stray @hidden on a page served from cache", () => {
    const inputDir = path.join(tmpDir, "input-straycache");
    const outputDir = path.join(tmpDir, "output-straycache");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "stray.agency"),
      `
export def f(): number {
  return 1
}

@hidden
`,
    );

    // Directory mode, twice, with nothing touched in between: the second
    // run serves the page from the ledger and must still say so, or the
    // author reruns once and the warning is gone for good.
    const first = captureStderr(() => generateDoc({}, inputDir, outputDir));
    const second = captureStderr(() => generateDoc({}, inputDir, outputDir));

    expect(first.some((e) => e.includes("@hidden"))).toBe(true);
    expect(second.some((e) => e.includes("@hidden"))).toBe(true);
  });

  it("keeps a non-exported node out of the link registry", () => {
    const inputDir = path.join(tmpDir, "input-noderegistry");
    const outputDir = path.join(tmpDir, "output-noderegistry");
    fs.mkdirSync(inputDir, { recursive: true });

    // `a.agency` exports a type named Foo, which renders a section;
    // `z.agency` declares a non-exported node of the same name, which
    // renders none. Registry contributions are last-writer-wins in
    // traversal order, so `z` must sort AFTER `a` — otherwise `a` wins the
    // name anyway and the test passes without the fix.
    fs.writeFileSync(path.join(inputDir, "z.agency"), `\nnode Foo(): number {\n  return 1\n}\n`);
    fs.writeFileSync(
      path.join(inputDir, "a.agency"),
      `
export type Foo = {
  a: number
}

export def takesFoo(f: Foo): number {
  return 1
}
`,
    );

    generateDoc({}, inputDir, outputDir);
    const a = fs.readFileSync(path.join(outputDir, "a.md"), "utf-8");

    expect(a).toContain("[Foo](#foo)");
    expect(a).not.toContain("z.md#foo");
  });

  it("omits underscore-prefixed exports of every kind, not just functions", () => {
    const inputDir = path.join(tmpDir, "input-underscore");
    const outputDir = path.join(tmpDir, "output-underscore");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "u.agency"),
      `
export type _Internal = {
  a: number
}

export type Public = {
  b: number
}

export const _SEED: number = 1

export const LIMIT: number = 2

export node _bootstrap(): number {
  return 1
}

export node start(): number {
  return 2
}
`,
    );

    generateDoc({}, path.join(inputDir, "u.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "u.md"), "utf-8");

    expect(output).toContain("### Public");
    expect(output).toContain("### LIMIT");
    expect(output).toContain("### start");
    expect(output).not.toContain("### _Internal");
    expect(output).not.toContain("### _SEED");
    expect(output).not.toContain("### _bootstrap");
  });

  it("handles functions with default values", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "defaults.agency"),
      `
export def greet(name: string = "world"): string {
  return "Hello, " + name
}
`,
    );

    generateDoc({}, path.join(inputDir, "defaults.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "defaults.md"), "utf-8");

    expect(output).toContain('| name | `string` | "world" |');
  });

  it("renders file-level doc comment after title", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "filedoc.agency"),
      `/** @module This file implements email categorization. */

import { helper } from "./helper.ts"

export node main() {
  print("hello")
}
`,
    );

    generateDoc({}, path.join(inputDir, "filedoc.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "filedoc.md"), "utf-8");

    expect(output).toContain("# filedoc");
    expect(output).toContain("This file implements email categorization.");
    // File doc should come before nodes section
    const fileDocIndex = output.indexOf("This file implements email categorization.");
    const nodesIndex = output.indexOf("## Nodes");
    expect(fileDocIndex).toBeLessThan(nodesIndex);
  });

  it("renders doc comment and docstring on a function (docstring first)", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "funcdoc.agency"),
      `/** Extra context for docs. */
export def add(a: number, b: number): number {
  """Adds two numbers."""
  return a + b
}
`,
    );

    generateDoc({}, path.join(inputDir, "funcdoc.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "funcdoc.md"), "utf-8");

    expect(output).toContain("Adds two numbers.");
    expect(output).toContain("Extra context for docs.");
    // Docstring should come before doc comment
    const docstringIndex = output.indexOf("Adds two numbers.");
    const docCommentIndex = output.indexOf("Extra context for docs.");
    expect(docstringIndex).toBeLessThan(docCommentIndex);
  });

  it("renders doc comment and docstring on a node (docstring first)", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "nodedoc.agency"),
      `/** Extra node context. */
export node main() {
  """Main entry point."""
  print("hello")
}
`,
    );

    generateDoc({}, path.join(inputDir, "nodedoc.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "nodedoc.md"), "utf-8");

    expect(output).toContain("Main entry point.");
    expect(output).toContain("Extra node context.");
    const docstringIndex = output.indexOf("Main entry point.");
    const docCommentIndex = output.indexOf("Extra node context.");
    expect(docstringIndex).toBeLessThan(docCommentIndex);
  });

  it("renders doc comment on a type alias", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "typedoc.agency"),
      `/** Possible message categories. */
export type Category = "reminder" | "todo"
`,
    );

    generateDoc({}, path.join(inputDir, "typedoc.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "typedoc.md"), "utf-8");

    expect(output).toContain("Possible message categories.");
    expect(output).toContain("### Category");
  });

  it("keeps alias doc comments in code blocks without trailing whitespace", () => {
    const inputDir = path.join(tmpDir, "input-long-alias");
    const outputDir = path.join(tmpDir, "output-long-alias");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "choice.agency"),
      `/** Kept in generated code blocks. */
export type Choice = "alpha" | "bravo" | "charlie" | "delta" | "echo" | "foxtrot" | "golf" | "hotel" | "india"
`,
    );

    generateDoc({}, path.join(inputDir, "choice.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "choice.md"), "utf-8");

    expect(output).toContain(`\`\`\`ts
/** Kept in generated code blocks. */
export type Choice =
  | "alpha"
  | "bravo"
  | "charlie"
  | "delta"
  | "echo"
  | "foxtrot"
  | "golf"
  | "hotel"
  | "india"
\`\`\``);
    expect(output).not.toMatch(/[ \t]+$/m);
  });

  it("handles type aliases that are not objects", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "simpletype.agency"),
      `
export type Status = "active" | "inactive"
`,
    );

    generateDoc({}, path.join(inputDir, "simpletype.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "simpletype.md"), "utf-8");

    expect(output).toContain("### Status");
    expect(output).toContain('```ts\nexport type Status = "active" | "inactive"\n```');
  });

  it("omits non-exported type aliases", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "internaltype.agency"),
      `
type Internal = "hidden"
`,
    );

    generateDoc({}, path.join(inputDir, "internaltype.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "internaltype.md"), "utf-8");

    expect(output).not.toContain("### Internal");
    expect(output).not.toContain('type Internal = "hidden"');
  });

  it("generates cross-file type links in directory mode", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "types.agency"),
      `export type User = {
  name: string
  age: number
}
`,
    );

    fs.writeFileSync(
      path.join(inputDir, "funcs.agency"),
      `export type Category = "a" | "b"

export def getCategory(): Category {
  return "a"
}
`,
    );

    generateDoc({ doc: { baseUrl: "https://example.com/src" } }, inputDir, outputDir);

    const funcsOutput = fs.readFileSync(path.join(outputDir, "funcs.md"), "utf-8");

    // Return type Category is defined in same file — anchor link
    expect(funcsOutput).toContain("[Category](#category)");

    const typesOutput = fs.readFileSync(path.join(outputDir, "types.md"), "utf-8");

    // Types file should have User with source link
    expect(typesOutput).toContain("### User");
  });

  it("documents the interrupt kinds a function or node may throw", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "throws.agency"),
      `
export def deploy(): string {
  interrupt myapp::deploy("deploying")
  return "ok"
}

export def helper(): string {
  return deploy()
}

export def safe(): string {
  return "no interrupts here"
}

export node main() {
  interrupt myapp::confirm("confirm?")
  const r = helper()
  print(r)
}
`,
    );

    generateDoc({}, path.join(inputDir, "throws.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "throws.md"), "utf-8");

    // Direct interrupt
    expect(output).toMatch(/### deploy[\s\S]*?\*\*Throws:\*\* `myapp::deploy`/);
    // Transitive — helper calls deploy
    expect(output).toMatch(/### helper[\s\S]*?\*\*Throws:\*\* `myapp::deploy`/);
    // Function with no interrupts has no Throws line — between `### safe`
    // and the next heading, "Throws:" must not appear.
    const safeBlock = output.match(/### safe[\s\S]*?(?=###|## )/);
    expect(safeBlock).not.toBeNull();
    expect(safeBlock![0]).not.toContain("Throws:");
    // Node combines its own + transitive
    expect(output).toMatch(/### main[\s\S]*?\*\*Throws:\*\* `myapp::confirm`, `myapp::deploy`/);
  });

  it("shows @validate and @jsonSchema annotations on type aliases", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "annotated.agency"),
      `import { isEmail } from "std::validation"

// keep
@validate(isEmail)
@jsonSchema({ format: "email", description: "export type email" })
export type Email = string
`,
    );

    generateDoc({}, path.join(inputDir, "annotated.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "annotated.md"), "utf-8");

    expect(output).toContain(`## Types

### Email

\`\`\`ts
@validate(isEmail)
@jsonSchema({
  format: "email",
  description: "export type email"
})
export type Email = string
\`\`\``);
    expect(output).not.toContain("// keep");

    // Structured "Validators:" line should list the validator.
    expect(output).toMatch(/\*\*Validators:\*\* `isEmail`/);

    // JSON Schema metadata code block should include the object literal.
    expect(output).toContain("**JSON Schema metadata:**");
    expect(output).toMatch(/format:\s*"email"/);
  });

  it("includes exported constants in a Constants section", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "consts.agency"),
      `export static const VERSION = "1.0.0"
export static const limits = { max: 10 }

const internal = "not exported"
`,
    );

    generateDoc({}, path.join(inputDir, "consts.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "consts.md"), "utf-8");

    expect(output).toContain("## Constants");
    expect(output).toContain("### VERSION");
    expect(output).toContain('"1.0.0"');
    expect(output).toContain("### limits");
    // Internal (non-exported) const should NOT appear.
    expect(output).not.toContain("### internal");
  });

  it("does not add source links when baseUrl is not configured", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });

    fs.writeFileSync(
      path.join(inputDir, "test.agency"),
      `def foo(): string {
  return "bar"
}
`,
    );

    generateDoc({}, path.join(inputDir, "test.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "test.md"), "utf-8");

    expect(output).not.toContain("[View source]");
    expect(output).not.toContain("[source]");
  });

  it("emits YAML frontmatter with quoted name at the top", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(path.join(inputDir, "array.agency"), `def foo(): string { return "x" }\n`);

    generateDoc({}, path.join(inputDir, "array.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "array.md"), "utf-8");

    expect(output).toMatch(/^---\nname: "array"\n---\n\n# array\n/);
  });

  it("emits exactly one frontmatter block, at the very top", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(path.join(inputDir, "shell.agency"), `def bar(): string { return "y" }\n`);

    generateDoc({}, path.join(inputDir, "shell.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "shell.md"), "utf-8");

    const delimiterCount = (output.match(/^---$/gm) ?? []).length;
    expect(delimiterCount).toBe(2);
    expect(output.indexOf("---\n")).toBe(0);
  });

  it("derives frontmatter name from the input filename", () => {
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(path.join(inputDir, "ui.agency"), `def baz(): string { return "z" }\n`);

    generateDoc({}, path.join(inputDir, "ui.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "ui.md"), "utf-8");

    expect(output).toMatch(/^---\nname: "ui"\n---\n\n# ui\n/);
  });

  it("renders effect declarations under an Effects section with attached doc comments", () => {
    // Covers the new doc-section renderer end-to-end:
    //   * the `## Effects` heading appears,
    //   * each declaration becomes an `### <effect>` subsection,
    //   * the agency-formatted body is fenced,
    //   * the preceding doc comment is attached and rendered.
    // Without this, a regression deleting either `generateEffectSection`
    // or the docComment branch would slip through unnoticed.
    const inputDir = path.join(tmpDir, "input");
    const outputDir = path.join(tmpDir, "output");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "effects.agency"),
      `/** Reads files from a directory. */
effect std::read { dir: string }

node main() { print("hi") }
`,
    );

    generateDoc({}, path.join(inputDir, "effects.agency"), outputDir);
    const output = fs.readFileSync(path.join(outputDir, "effects.md"), "utf-8");

    expect(output).toContain("## Effects");
    expect(output).toContain("### std::read");
    expect(output).toContain("Reads files from a directory.");
    // The agency-formatted body appears inside a `ts` fence (the doc
    // comment is re-emitted there too, matching the type-alias renderer).
    expect(output).toMatch(/```ts[\s\S]*?effect std::read\s*\{/);
    expect(output).toMatch(/dir: string/);
  });

  it("emits the first sentence of the @module comment as the description", () => {
    const inputDir = path.join(tmpDir, "input-desc");
    const outputDir = path.join(tmpDir, "output-desc");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "m.agency"),
      "/** @module\n" +
        "  Fetch URLs from Agency code. Returns text, JSON, or Markdown.\n\n" +
        '  ```ts\n  import { fetch } from "std::http"\n  ```\n*/\n' +
        'export def f(): string { return "" }\n',
    );
    generateDoc({}, path.join(inputDir, "m.agency"), outputDir);
    const out = fs.readFileSync(path.join(outputDir, "m.md"), "utf-8");
    expect(out).toContain('description: "Fetch URLs from Agency code."');
  });

  it("removes quotes but keeps colon-space safe (valid for both YAML parsers)", () => {
    const inputDir = path.join(tmpDir, "input-quote");
    const outputDir = path.join(tmpDir, "output-quote");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "q.agency"),
      "/** @module\n" +
        '  Builds strings like "America/New_York" for callers: timezones and dates.\n*/\n' +
        'export def f(): string { return "" }\n',
    );
    generateDoc({}, path.join(inputDir, "q.agency"), outputDir);
    const out = fs.readFileSync(path.join(outputDir, "q.md"), "utf-8");
    expect(out).toContain(
      'description: "Builds strings like America/New_York for callers: timezones and dates."',
    );
    expect(out).not.toContain('\\"');
  });

  it("uses @summary as the description and strips it from the body", () => {
    const inputDir = path.join(tmpDir, "input-sum");
    const outputDir = path.join(tmpDir, "output-sum");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(
      path.join(inputDir, "s.agency"),
      "/** @module\n" +
        "  @summary Read and write the clipboard.\n" +
        "  The clipboard module exposes copy and paste.\n*/\n" +
        'export def f(): string { return "" }\n',
    );
    generateDoc({}, path.join(inputDir, "s.agency"), outputDir);
    const out = fs.readFileSync(path.join(outputDir, "s.md"), "utf-8");
    expect(out).toContain('description: "Read and write the clipboard."');
    expect(out).toContain("The clipboard module exposes copy and paste.");
    expect(out).not.toContain("@summary");
  });

  it("emits no description when there is no @module comment", () => {
    const inputDir = path.join(tmpDir, "input-nomod");
    const outputDir = path.join(tmpDir, "output-nomod");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.writeFileSync(path.join(inputDir, "n.agency"), 'export def f(): string { return "" }\n');
    generateDoc({}, path.join(inputDir, "n.agency"), outputDir);
    const out = fs.readFileSync(path.join(outputDir, "n.md"), "utf-8");
    expect(out).not.toContain("description:");
  });
});

// ——— incremental-cache seams (registry extraction + link recording) ———

import { extractRegistrySymbols, formatTypeLinked } from "./doc.js";
import { parseAgency } from "../parser.js";
import { TypescriptPreprocessor } from "@/preprocessors/typescriptPreprocessor.js";
import type { AgencyProgram } from "@/types.js";
import type { VariableType } from "@/types/typeHints.js";

/** Parse AND preprocess Agency source for registry tests, matching what
 *  doc's pass 1 feeds `extractRegistrySymbols`. Skipping the preprocess
 *  would leave every tag unattached and silently pass. Throws on a bad
 *  fixture so it fails loudly. */
function parseFixture(src: string): AgencyProgram {
  const result = parseAgency(src, {}, true);
  if (!result.success) {
    throw new Error(`fixture parse failed: ${result.message}`);
  }
  const preprocessor = new TypescriptPreprocessor(result.result, {});
  preprocessor.attachDocComments();
  preprocessor.attachTags();
  return result.result;
}

/** The typeAliasVariable shape formatTypeLinked links. */
function aliasType(name: string): VariableType {
  return { type: "typeAliasVariable", aliasName: name } as VariableType;
}

describe("extractRegistrySymbols", () => {
  it("registers exactly the names that render a section", () => {
    const program = parseFixture(
      [
        "def unexportedFn(): number { return 1 }",
        "export def _guardish(): number { return 2 }",
        "export def visible(): number { return 3 }",
        "node unexportedNode() { return 4 }",
        "export node shownNode() { return 5 }",
        "export type Foo = { a: number }",
        "type Unexported = { b: number }",
        "@hidden",
        "export type Secret = { c: number }",
        "export const BAR: number = 6",
        "const PRIVATE: number = 7",
      ].join("\n"),
    );
    // The registry IS the link-target set, so it must equal what the
    // render sections emit a `###` heading for: exported, not
    // underscore-prefixed, not `@hidden`. A name here with no section is
    // a link to an anchor that does not exist.
    expect(extractRegistrySymbols(program).sort()).toEqual(["BAR", "Foo", "shownNode", "visible"]);
  });
});

describe("link recording", () => {
  it("records hits as target md paths and misses as null", () => {
    const recorder: Record<string, string | null> = {};
    const ctx = {
      symbolRegistry: { Foo: "types.md" },
      currentMdPath: "a.md",
      config: {},
      linkRecorder: recorder,
    };
    formatTypeLinked(aliasType("Foo"), ctx);
    formatTypeLinked(aliasType("Nope"), ctx);
    expect(recorder).toEqual({ Foo: "types.md", Nope: null });
  });

  it("does not record when no recorder is attached (uncached paths)", () => {
    expect(() =>
      formatTypeLinked(aliasType("Foo"), {
        symbolRegistry: {},
        currentMdPath: "a.md",
        config: {},
      }),
    ).not.toThrow();
  });
});

describe("declaration documentation", () => {
  function render(source: string): string {
    const input = path.join(tmpDir, "documented.agency");
    const output = path.join(tmpDir, "output");
    fs.writeFileSync(input, source);
    generateDoc({}, input, output);
    return fs.readFileSync(path.join(output, "documented.md"), "utf8");
  }

  it.each(["", "static "])("renders prose for an exported %sconstant", (modifier) => {
    const output = render(`/**
 * The available modes.
 *
 * - Fast
 * - Careful
 */
export ${modifier}const modes = ["fast", "careful"]
`);
    expect(output).toContain("### modes\n\nThe available modes.\n\n- Fast\n- Careful\n\n");
    expect(output).toContain(`export ${modifier}const modes = ["fast", "careful"]`);
  });

  it("keeps documented constant annotations and hides excluded comments", () => {
    const output = render(`/** Default greeting. */
@jsonSchema({ description: "Greeting value" })
export const greeting: string = "hello"

/** Hidden documentation. */
@hidden
export const hidden = 1

/** Private documentation. */
const internal = 2

/** Internal documentation. */
export const _internal = 3
`);
    expect(output).toContain("### greeting\n\nDefault greeting.");
    expect(output).toContain("**JSON Schema metadata:**");
    expect(output).toContain('description: "Greeting value"');
    expect(output).not.toContain("Hidden documentation.");
    expect(output).not.toContain("Private documentation.");
    expect(output).not.toContain("Internal documentation.");
    expect(output).not.toContain("### hidden");
  });

  it.each(["def", "node"])("puts %s parameter descriptions in the table", (kind) => {
    const output =
      render(`export ${kind} greet(name: string, count: number = 1, suffix: string = "!"): string {
"""
Greet a person.

@param name - Display name with **emphasis** and a | separator,
  continued on the next line.
@param count Number of greetings.

Keep this extra paragraph.
"""
return name
}
`);
    expect(output).toContain("| Name | Type | Default | Description |");
    expect(output).toContain(
      "| name | `string` |  | Display name with **emphasis** and a \\| separator, continued on the next line. |",
    );
    expect(output).toContain("| count | `number` | 1 | Number of greetings. |");
    expect(output).toContain('| suffix | `string` | "!" |  |');
    expect(output).not.toContain("@param name");
    expect(output).not.toContain("@param count");
    expect(output).toContain("Greet a person.\n\nKeep this extra paragraph.");
  });

  it("preserves Markdown outside parameter entries", () => {
    const prose = [
      "A sentence wrapped",
      "onto the next line.",
      "",
      "- First item",
      "- Second item",
      "",
      "| Name | Meaning |",
      "| --- | --- |",
      "| input | A value |",
      "",
      "```text",
      "first line",
      "@param input - An example, not the parameter description.",
      "second line",
      "```",
      "",
    ].join("\n");
    const output = render(`export def echo(input: string): string {
"""
${prose}
@param input - The input.
"""
return input
}
`);
    expect(output).toContain(prose);
    expect(output).toContain("| input | `string` |  | The input. |");
  });

  it("keeps unmatched parameter entries visible", () => {
    const output = render(`export def echo(input: string): string {
"""
Echo text.

@param input - The input.
@param misspelled - Preserve this documentation.
"""
return input
}
`);
    expect(output).toContain("| input | `string` |  | The input. |");
    expect(output).toContain("@param misspelled - Preserve this documentation.");
    expect(output).not.toContain("@param input");
  });

  it("does not use parameter names inside an entry's example as descriptions", () => {
    const description = [
      "Read a file.",
      "",
      "@param path - The file. For example:",
      "```text",
      "first",
      "",
      "@param other - inside the example",
      "```",
      "@param other - Actual option.",
    ].join("\n");
    const output = render(`export def read(path: string, other: string): string {
"""
${description}
"""
return path
}
`);
    expect(output).toContain(
      "| path | `string` |  | The file. For example: ```text first  @param other - inside the example ``` |",
    );
    expect(output).toContain("| other | `string` |  | Actual option. |");
  });

  it("keeps the compact table when no parameters have descriptions", () => {
    const output = render(`export def echo(input: string): string {
"""Echo text."""
return input
}
`);
    expect(output).toContain("| Name | Type | Default |");
    expect(output).not.toContain("| Description |");
  });
});
