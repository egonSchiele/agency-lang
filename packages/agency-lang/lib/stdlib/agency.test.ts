import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  realpathSync,
} from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import {
  _compileFile,
  _describe,
  _getEffects,
  _parseAST,
  _writeAST,
  _format,
  _formatFile,
  _walkAST,
  _getNodesOfType,
  _filterImports,
  _exactVerdictFeedback,
  _typecheck,
  reExportedHiddenNames,
} from "./agency.js";
import type { AgencyNode } from "../types.js";
import type { ImportStatement } from "../types/importStatement.js";
import type { NamedExportBody } from "../types/exportFromStatement.js";

// Sentinel string baked into the inside-the-sandbox source. The compiled JS
// has to contain it — that's what proves _compileFile actually read THIS
// file (and not, say, accidentally read outside.agency because the
// containment check was broken open).
const INSIDE_SENTINEL = "sentinel_inside_payload_xyz";

describe("_compileFile sandbox containment", () => {
  let sandbox: string;
  let outsideFile: string;
  // Sibling directory whose path shares a prefix with `sandbox`. Used to
  // attack the `+ sep` defense — without the trailing separator,
  // "/tmp/sandbox-abc".startsWith("/tmp/sandbox-ab") would be true.
  let siblingDir: string;
  let siblingFile: string;

  beforeAll(() => {
    // Layout:
    //   <tmp>/
    //     sandbox-XXXX/
    //       inside.agency      <- legal target
    //     sandbox-XXXX-evil/   <- shares string prefix with sandbox
    //       sneaky.agency      <- sibling-prefix attack target
    //     outside.agency        <- target the sandbox must NOT reach
    sandbox = mkdtempSync(join(realpathSync(tmpdir()), "agency-sandbox-"));
    writeFileSync(
      join(sandbox, "inside.agency"),
      `node main() { return "${INSIDE_SENTINEL}" }`,
      "utf-8",
    );
    outsideFile = join(sandbox, "..", "outside.agency");
    writeFileSync(outsideFile, `node main() { return "should not be reachable" }`, "utf-8");
    siblingDir = `${sandbox}-evil`;
    mkdirSync(siblingDir);
    siblingFile = join(siblingDir, "sneaky.agency");
    writeFileSync(siblingFile, `node main() { return "should not be reachable" }`, "utf-8");
  });

  afterAll(() => {
    try {
      rmSync(sandbox, { recursive: true });
    } catch (_) {
      /* best effort */
    }
    try {
      rmSync(outsideFile);
    } catch (_) {
      /* best effort */
    }
    try {
      rmSync(siblingDir, { recursive: true });
    } catch (_) {
      /* best effort */
    }
  });

  it("compiles a file that lives inside the sandbox dir, and produces JS derived from THAT file", () => {
    const result = _compileFile(sandbox, "inside.agency");
    expect(result.moduleId).toBeTruthy();
    // Crucial: prove the compiled output came from inside.agency and not,
    // e.g., outside.agency. The sentinel string from inside.agency must
    // appear in the emitted JS (carried in the value, not written to disk).
    expect(result.code).toContain(INSIDE_SENTINEL);
  });

  it("rejects a filename containing .. that escapes the sandbox", () => {
    expect(() => _compileFile(sandbox, "../outside.agency")).toThrowError(/Sandbox violation/);
  });

  it("rejects an absolute filename outside the sandbox", () => {
    expect(() => _compileFile(sandbox, outsideFile)).toThrowError(/Sandbox violation/);
  });

  it("rejects a sibling directory whose path shares a prefix with the sandbox", () => {
    // Without the trailing `+ sep` on the prefix check, this would slip
    // through: "/tmp/sandbox-abc-evil/sneaky.agency" startsWith
    // "/tmp/sandbox-abc" is true. The `+ sep` is what makes this fail.
    expect(() =>
      _compileFile(sandbox, join("..", `${sandbox.split("/").pop()}-evil`, "sneaky.agency")),
    ).toThrowError(/Sandbox violation/);
  });

  it("rejects a symlink that points outside the sandbox", (ctx) => {
    // Create a symlink inside the sandbox that points to a file outside.
    // realpath on the symlink should resolve to the outside path, which
    // then fails the startsWith check.
    const link = join(sandbox, "evil.agency");
    try {
      symlinkSync(outsideFile, link);
    } catch (_) {
      // Symlink creation may fail on some CI environments / restricted
      // filesystems / Windows. Skip rather than silently pass — a real
      // regression in the symlink defense should be visible.
      ctx.skip();
      return;
    }
    expect(() => _compileFile(sandbox, "evil.agency")).toThrowError(/Sandbox violation/);
  });

  it("calls compileSource with stdlib-only import policy (subprocess code can't import 'fs')", () => {
    // If _compileFile ever stops passing the stdlib-only import policy,
    // this test catches it. We write an inside-the-sandbox file that
    // imports 'fs' and assert _compileFile rejects it.
    writeFileSync(
      join(sandbox, "imports-fs.agency"),
      `import { readFileSync } from "fs"\nnode main() { return "x" }`,
      "utf-8",
    );
    expect(() => _compileFile(sandbox, "imports-fs.agency")).toThrowError(
      /imports 'fs', which is not Agency source/,
    );
  });
});

// ---------------------------------------------------------------------------
// _parseAST
// ---------------------------------------------------------------------------
describe("_parseAST", () => {
  it("returns an AgencyProgram with parsed nodes", () => {
    const ast = _parseAST("node main() { return 1 }");
    expect(ast.type).toBe("agencyProgram");
    expect(Array.isArray(ast.nodes)).toBe(true);
    const graphNode = ast.nodes.find((n) => n.type === "graphNode");
    expect(graphNode).toBeDefined();
    expect((graphNode as { nodeName: string }).nodeName).toBe("main");
  });

  it("throws on invalid source", () => {
    expect(() => _parseAST(")))")).toThrowError();
  });

  it("returns a JSON-serializable AST (deep-equal after stringify/parse)", () => {
    const ast = _parseAST("node main() { return 42 }");
    const roundtripped = JSON.parse(JSON.stringify(ast));
    expect(roundtripped).toEqual(ast);
  });

  it("does NOT lower patterns (so the AST round-trips through writeAST)", () => {
    // If `lower: true` were used, patterns would be desugared and the AST
    // would no longer round-trip back to the original source via the
    // formatter. We assert that fact indirectly by parsing+formatting and
    // checking the result is byte-identical to the formatted input (i.e.
    // the format function is idempotent — a property only the lower:false
    // / applyTemplate:false combo preserves).
    const src = `node main() { return 1 }`;
    const formatted = _format(src);
    expect(_format(formatted)).toBe(formatted);
  });
});

// ---------------------------------------------------------------------------
// _writeAST + _format + _formatFile
// ---------------------------------------------------------------------------
describe("_writeAST / _format / _formatFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "agency-fmt-"));
  });

  afterEach(() => {
    try {
      rmSync(dir, { recursive: true });
    } catch (_) {
      /* best effort */
    }
  });

  it("_format is idempotent on already-formatted source", () => {
    const formatted = _format(`node main() { return 1 }`);
    expect(_format(formatted)).toBe(formatted);
  });

  it("_format throws on parse failure", () => {
    expect(() => _format("def {")).toThrowError();
  });

  it("_format preserves single-line comments", () => {
    const formatted = _format(`// keep me\nnode main() { return 1 }`);
    expect(formatted).toContain("// keep me");
  });

  it("_format canonicalizes whitespace", () => {
    const ugly = `node    main(  ) {return    1}`;
    const formatted = _format(ugly);
    // Whatever the exact canonical form is, formatting should produce a
    // distinct shape from the ugly input.
    expect(formatted).not.toBe(ugly);
    // And re-formatting should be a no-op.
    expect(_format(formatted)).toBe(formatted);
  });

  it("_writeAST round-trips: parse → write → re-parse produces structurally equivalent AST", async () => {
    const src = `node main() { return 42 }`;
    const ast = _parseAST(src);
    await _writeAST(ast, dir, "out.agency", true);
    const reparsed = _parseAST(readFileSync(join(dir, "out.agency"), "utf-8"));
    // Compare structures modulo source locations — the formatter may add
    // a trailing newline / shift positions, but the semantic AST must
    // match.
    const stripLoc = (x: unknown): unknown => {
      if (Array.isArray(x)) return x.map(stripLoc);
      if (x && typeof x === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
          if (k === "loc") continue;
          out[k] = stripLoc(v);
        }
        return out;
      }
      return x;
    };
    expect(stripLoc(reparsed)).toEqual(stripLoc(ast));
  });

  it("_writeAST with overwrite=true replaces an existing file", async () => {
    writeFileSync(join(dir, "out.agency"), `node old() { return 0 }`, "utf-8");
    const ast = _parseAST(`node fresh() { return 1 }`);
    await _writeAST(ast, dir, "out.agency", true);
    const written = readFileSync(join(dir, "out.agency"), "utf-8");
    expect(written).toContain("node fresh");
    expect(written).not.toContain("node old");
  });

  it("_writeAST with overwrite=false succeeds when file does not exist", async () => {
    const ast = _parseAST(`node main() { return 1 }`);
    await _writeAST(ast, dir, "new.agency", false);
    expect(existsSync(join(dir, "new.agency"))).toBe(true);
  });

  it("_writeAST with overwrite=false fails when the file already exists", async () => {
    writeFileSync(join(dir, "exists.agency"), `node x() {}`, "utf-8");
    const ast = _parseAST(`node main() { return 1 }`);
    await expect(_writeAST(ast, dir, "exists.agency", false)).rejects.toThrow(/already exists/);
  });

  it("_writeAST refuses upward traversal via .. segments", async () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const ast = _parseAST(`node main() { return 1 }`);
    await expect(_writeAST(ast, sub, "../upward.agency", true)).rejects.toThrow(/outside/);
    expect(existsSync(join(dir, "upward.agency"))).toBe(false);
  });

  it("_writeAST refuses an absolute filename", async () => {
    const ast = _parseAST(`node main() { return 1 }`);
    const outPath = join(dir, "abs-out.agency");
    await expect(_writeAST(ast, join(dir, "ignored-when-abs"), outPath, true)).rejects.toThrow(
      /outside/,
    );
    expect(existsSync(outPath)).toBe(false);
  });

  it("_formatFile formats a file in place", () => {
    const ugly = `node    main(  ) {return    1}`;
    writeFileSync(join(dir, "x.agency"), ugly, "utf-8");
    _formatFile(dir, "x.agency");
    const after = readFileSync(join(dir, "x.agency"), "utf-8");
    expect(after).not.toBe(ugly);
    expect(_format(after)).toBe(after);
  });

  it("_formatFile does NOT touch mtime when the file is already formatted", async () => {
    const src = _format(`node main() { return 1 }`);
    writeFileSync(join(dir, "x.agency"), src, "utf-8");
    const fs = await import("fs");
    const before = fs.statSync(join(dir, "x.agency")).mtimeMs;
    // Wait a moment so any actual write would yield a different mtime.
    await new Promise((r) => setTimeout(r, 20));
    _formatFile(dir, "x.agency");
    const after = fs.statSync(join(dir, "x.agency")).mtimeMs;
    expect(after).toBe(before);
  });

  it("_formatFile throws on missing file (mustExist:true sandbox)", () => {
    expect(() => _formatFile(dir, "missing.agency")).toThrowError();
  });

  it("_formatFile rejects path traversal", () => {
    // Create a file in the PARENT of the sandbox so `../outside.agency`
    // would resolve to an existing file. The realpath check must still
    // reject it because the resolved path lives outside `dir`.
    const outsidePath = join(dir, "..", "outside.agency");
    writeFileSync(outsidePath, `node x() {}`, "utf-8");
    try {
      expect(() => _formatFile(dir, "../outside.agency")).toThrowError(/Sandbox violation/);
    } finally {
      try {
        rmSync(outsidePath);
      } catch (_) {
        /* best effort */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// _walkAST
// ---------------------------------------------------------------------------
describe("_walkAST", () => {
  it("returns a clone — original AST is not mutated", () => {
    const ast = _parseAST(`node main() { return 1 }`);
    const originalSnapshot = JSON.parse(JSON.stringify(ast));
    const { visits } = _walkAST(ast);
    for (const v of visits) {
      (v.node as { type: string }).type = "MUTATED";
    }
    expect(ast).toEqual(originalSnapshot);
  });

  it("clone IS mutated through the visits' references", () => {
    const ast = _parseAST(`node main() { return 1 }`);
    const { clone, visits } = _walkAST(ast);
    for (const v of visits) {
      (v.node as { type: string }).type = "MUTATED";
    }
    // Every node in clone should now read as MUTATED via the visit refs.
    expect(visits.every((v) => v.node.type === ("MUTATED" as never))).toBe(true);
    // And the clone's top-level nodes reflect the mutation.
    expect(clone.nodes.every((n) => n.type === ("MUTATED" as never))).toBe(true);
  });

  it("visits in pre-order: parent appears before its descendants", () => {
    const ast = _parseAST(`node main() { return 1 }`);
    const { visits } = _walkAST(ast);
    const types = visits.map((v) => v.node.type);
    const graphNodeIdx = types.indexOf("graphNode");
    const returnIdx = types.indexOf("returnStatement");
    expect(graphNodeIdx).toBeGreaterThanOrEqual(0);
    expect(returnIdx).toBeGreaterThan(graphNodeIdx);
  });

  it("ancestors are populated correctly: returnStatement's ancestors end with graphNode", () => {
    const ast = _parseAST(`node main() { return 1 }`);
    const { visits } = _walkAST(ast);
    const ret = visits.find((v) => v.node.type === "returnStatement");
    expect(ret).toBeDefined();
    const ancestorTypes = ret!.ancestors.map((a) => a.type);
    expect(ancestorTypes).toContain("graphNode");
  });

  it("mutating a parent does NOT affect the rest of the iteration (visits are buffered)", () => {
    const ast = _parseAST(`node main() { return 1 }`);
    const { visits } = _walkAST(ast);
    const originalCount = visits.length;
    // Clobbering the graphNode's body shouldn't shrink the visit list — it's
    // already been collected.
    const graphNode = visits.find((v) => v.node.type === "graphNode")!.node as {
      body: AgencyNode[];
    };
    graphNode.body = [];
    // We can still iterate every original visit without crashing.
    for (const v of visits) {
      expect(v.node).toBeDefined();
    }
    expect(visits.length).toBe(originalCount);
  });
});

// ---------------------------------------------------------------------------
// _getNodesOfType + convenience wrappers
// ---------------------------------------------------------------------------
describe("_getNodesOfType and convenience wrappers", () => {
  const fixture = `
import { foo } from "./bar.agency"
import { exists } from "std::shell"

def helper(): number {
  return 1
}

def other(): string {
  return "x"
}

node main() {
  return helper()
}

node aux() {
  return 1
}
`;

  it("_getNodesOfType with an empty types array returns []", () => {
    expect(_getNodesOfType(fixture, [])).toEqual([]);
  });

  it("_getNodesOfType walks deeply (functionCall lives inside a body)", () => {
    const calls = _getNodesOfType(fixture, ["functionCall"]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((n) => n.type === "functionCall")).toBe(true);
  });

  it("_getNodesOfType accepts multiple types in one call (union)", () => {
    const both = _getNodesOfType(fixture, ["function", "graphNode"]);
    const types = both.map((n) => n.type).sort();
    expect(types).toEqual(["function", "function", "graphNode", "graphNode"]);
  });

  it("_getNodesOfType returns [] for unknown type strings (no error)", () => {
    expect(_getNodesOfType(fixture, ["definitely-not-a-real-type"])).toEqual([]);
  });

  it("_getNodesOfType throws on parse failure", () => {
    expect(() => _getNodesOfType(")))", ["function"])).toThrowError();
  });

  // The Agency-level convenience wrappers (getImports / getFunctions /
  // getGraphNodes) are one-liners that call getNodesOfType with a single
  // type string. We exercise the underlying TS primitive here; the Agency
  // wrappers themselves live in stdlib/agency.agency.

  it("getNodesOfType(['importStatement']) returns all importStatement nodes", () => {
    const imports = _getNodesOfType(fixture, ["importStatement"]);
    expect(imports.length).toBe(2);
    const paths = imports.map((n) => (n as ImportStatement).modulePath).sort();
    expect(paths).toEqual(["./bar.agency", "std::shell"]);
  });

  it("getNodesOfType(['function']) returns all function definitions", () => {
    const fns = _getNodesOfType(fixture, ["function"]);
    expect(fns.length).toBe(2);
    expect(fns.every((n) => n.type === "function")).toBe(true);
  });

  it("getNodesOfType(['graphNode']) returns all graph node definitions", () => {
    const nodes = _getNodesOfType(fixture, ["graphNode"]);
    expect(nodes.length).toBe(2);
    expect(nodes.every((n) => n.type === "graphNode")).toBe(true);
  });

  it("returns empty arrays for an empty source", () => {
    expect(_getNodesOfType("", ["importStatement"])).toEqual([]);
    expect(_getNodesOfType("", ["function"])).toEqual([]);
    expect(_getNodesOfType("", ["graphNode"])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// _filterImports
// ---------------------------------------------------------------------------
describe("_filterImports", () => {
  const fixture = `import { foo } from "./bar.agency"
import { exists } from "std::shell"
import { thing } from "pkg::wikipedia"
import * as fs from "fs"

node main() { return 1 }`;

  it("all four lists empty → no filtering, filtered=false", () => {
    const result = _filterImports(fixture, [], [], [], []);
    expect(result.filtered).toBe(false);
    // Source should be the formatted version of the original.
    expect(result.source).toBe(_format(fixture));
  });

  it("allowKinds=['stdlib'] keeps only stdlib imports", () => {
    const result = _filterImports(fixture, [], [], ["stdlib"], []);
    expect(result.filtered).toBe(true);
    expect(result.source).toContain("std::shell");
    expect(result.source).not.toContain("./bar.agency");
    expect(result.source).not.toContain("pkg::wikipedia");
    expect(result.source).not.toContain('"fs"');
  });

  it("excludeKinds=['node'] drops bare-specifier imports only", () => {
    const result = _filterImports(fixture, [], [], [], ["node"]);
    expect(result.filtered).toBe(true);
    expect(result.source).not.toContain('"fs"');
    expect(result.source).toContain("./bar.agency");
    expect(result.source).toContain("std::shell");
    expect(result.source).toContain("pkg::wikipedia");
  });

  it("allowedPackages exact-list passes only matching imports", () => {
    const result = _filterImports(fixture, ["std::shell", "pkg::wikipedia"], [], [], []);
    expect(result.filtered).toBe(true);
    expect(result.source).toContain("std::shell");
    expect(result.source).toContain("pkg::wikipedia");
    expect(result.source).not.toContain("./bar.agency");
    expect(result.source).not.toContain('"fs"');
  });

  it("exclude wins over allow: excludedPackages=['std::shell'] + allowKinds=['stdlib']", () => {
    const src = `import { exists } from "std::shell"
import { print } from "std::index"

node main() { return 1 }`;
    const result = _filterImports(src, [], ["std::shell"], ["stdlib"], []);
    expect(result.filtered).toBe(true);
    expect(result.source).not.toContain("std::shell");
    expect(result.source).toContain("std::index");
  });

  it("union semantics: allowKinds + allowedPackages both pass", () => {
    const result = _filterImports(fixture, ["pkg::wikipedia"], [], ["stdlib"], []);
    expect(result.filtered).toBe(true);
    expect(result.source).toContain("std::shell");
    expect(result.source).toContain("pkg::wikipedia");
    expect(result.source).not.toContain("./bar.agency");
    expect(result.source).not.toContain('"fs"');
  });

  it("unknown kind in allowKinds is inert (matches nothing) — non-empty allow still gates", () => {
    // allowKinds=['bogus'] + everything else empty = no allow rule matches
    // anything → everything fails the allow check → all imports dropped.
    const result = _filterImports(fixture, [], [], ["bogus"], []);
    expect(result.filtered).toBe(true);
    expect(result.source).not.toContain("std::shell");
    expect(result.source).not.toContain("./bar.agency");
    expect(result.source).not.toContain("pkg::wikipedia");
    expect(result.source).not.toContain('"fs"');
  });

  it("glob: allowedPackages=['std::*'] passes all stdlib imports", () => {
    const result = _filterImports(fixture, ["std::*"], [], [], []);
    expect(result.filtered).toBe(true);
    expect(result.source).toContain("std::shell");
    expect(result.source).not.toContain("pkg::wikipedia");
    expect(result.source).not.toContain("./bar.agency");
    expect(result.source).not.toContain('"fs"');
  });

  it("empty source / no imports → filtered=false, byte-equal to format()", () => {
    const src = `node main() { return 1 }`;
    const result = _filterImports(src, [], [], ["stdlib"], []);
    expect(result.filtered).toBe(false);
    expect(result.source).toBe(_format(src));
  });
});

// These three raise no interrupt, so an agent can call them on code it was
// handed with nobody asked. The generator works, so any of them that ran it
// would return a clean answer instead of throwing.
describe("checking source with a splice", () => {
  let dir: string;

  beforeAll(() => {
    dir = join(process.cwd(), ".agency-tmp", `stdlib-splice-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "gen.agency"),
      `import { Code } from "std::agency"\n\nexport def makeGreet(): Code {\n  return [|\n    def greet(): string {\n      return "hi"\n    }\n  |]\n}\n`,
    );
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function source(generatorPath: string): string {
    return `import { makeGreet } from "${generatorPath}"\n\n$( makeGreet() )\n\nexport def f(): string {\n  return greet()\n}\n`;
  }

  it("_typecheck refuses", () => {
    expect(() => _typecheck(source("./gen.agency"), dir, false)).toThrow(/AG8016/);
  });

  // The draft is checked at a made-up path inside dir. A model reads this
  // message, and would go looking for a file with that name.
  it("_typecheck names the draft as the entry source", () => {
    expect(() => _typecheck(source("./gen.agency"), dir, false)).toThrow(
      /AG8016: `<entry source>` contains a splice/,
    );
  });

  // With no directory, the source is checked at a made-up path one folder
  // below .agency-tmp, so a relative import can still find a real file.
  it("_getEffects refuses", () => {
    expect(() => _getEffects(source(`../${basename(dir)}/gen.agency`))).toThrow(/AG8016/);
  });

  it("_describe refuses", () => {
    expect(() => _describe(source(`../${basename(dir)}/gen.agency`))).toThrow(/AG8016/);
  });
});

describe("_describe (reify)", () => {
  const source = [
    "/** @module",
    "  @summary Tools for the news agent.",
    "*/",
    "",
    "/** Fetches one article. */",
    "export idempotent def fetchArticle(url: string): string {",
    '  """',
    "  Fetch one article body by URL.",
    '  """',
    '  return "body"',
    "}",
    "",
    "export destructive def saveNote(text: string) {",
    '  write("notes.txt", text)',
    "}",
    "",
    "def helper(): number {",
    "  return 1",
    "}",
    "",
    "export def _plumbing(): number {",
    "  return 2",
    "}",
    "",
    "/** One extracted article. */",
    "export type Article = {",
    "  title: string,",
    "  words: number",
    "}",
    "",
    "export node main(): string {",
    '  return fetchArticle("x")',
    "}",
    "",
  ].join("\n");

  it("lists exported defs, nodes, and types in source order, skipping non-exports and underscore plumbing", () => {
    const info = _describe(source);
    expect(info.exports.map((e) => [e.name, e.kind])).toEqual([
      ["fetchArticle", "def"],
      ["saveNote", "def"],
      ["Article", "type"],
      ["main", "node"],
    ]);
  });

  it("carries signatures, docstrings, and tool markers", () => {
    const info = _describe(source);
    const fetch = info.exports.find((e) => e.name === "fetchArticle");
    expect(fetch?.signature).toContain("fetchArticle(url: string): string");
    expect(fetch?.signature).not.toContain("export");
    expect(fetch?.docstring).toContain("Fetch one article body");
    expect(fetch?.idempotent).toBe(true);
    expect(fetch?.destructive).toBe(false);
    const save = info.exports.find((e) => e.name === "saveNote");
    expect(save?.destructive).toBe(true);
    expect(save?.docstring).toBe(null);
  });

  it("writes a constant's text where a docstring interpolates it", () => {
    const info = _describe(
      [
        "const maxResults = 10",
        "",
        "export def search(query: string): string[] {",
        '  """',
        "  Returns at most ${maxResults} results.",
        "",
        "  @param query - At most ${maxResults} words",
        '  """',
        "  return []",
        "}",
        "",
        "export node entry(folder: string) {",
        '  """Searches for at most ${maxResults} results."""',
        "  return search(folder)",
        "}",
        "",
      ].join("\n"),
    );
    const search = info.exports.find((entry) => entry.name === "search");
    expect(search?.docstring).toContain("Returns at most 10 results.");
    expect(search?.params[0].description).toBe("At most 10 words");
    const entry = info.exports.find((exported) => exported.name === "entry");
    expect(entry?.docstring).toBe("Searches for at most 10 results.");
  });

  it("reports transitive effects with the same names getEffects uses", () => {
    const info = _describe(source);
    const save = info.exports.find((e) => e.name === "saveNote");
    expect(save?.effects).toEqual(["std::write"]);
    const article = info.exports.find((e) => e.name === "Article");
    expect(article?.effects).toEqual([]);
  });

  it("prints the declared return type on its own", () => {
    const info = _describe(
      "export def f(q: string): Result<string[]> { return success([q]) }\nexport def g(q: string) { return q }",
    );
    expect(info.exports.map((e) => [e.name, e.returnType])).toEqual([
      ["f", "Result<string[]>"],
      ["g", null],
    ]);
  });

  it("gives a type alias no return type", () => {
    const info = _describe(source);
    expect(info.exports.find((e) => e.name === "Article")?.returnType).toBe(null);
  });

  it("prints a type alias signature without the export keyword", () => {
    const info = _describe(source);
    const article = info.exports.find((e) => e.name === "Article");
    expect(article?.signature).toMatch(/^type Article = \{/);
    expect(article?.signature).toContain("title: string");
    expect(article?.docstring).toContain("One extracted article");
  });

  it("uses plain display signatures for commented object types", () => {
    const info = _describe(`export type Input = {
  @validate(isPresent)
  @jsonSchema({ description: "stable identifier" })
  id: string,
  nested: {
    @jsonSchema({ description: "nested value" })
    value: string // keep
  }
}
export def load(input: {
  id: string // keep
}): {
  value: string // keep
} {
  return { value: input.id }
}
export node inspect(input: {
  id: string // keep
}): {
  value: string // keep
} {
  return { value: input.id }
}`);

    expect(info.exports.map(({ name, signature }) => [name, signature])).toEqual([
      [
        "Input",
        `type Input = {
  @validate(isPresent)
  @jsonSchema({
    description: "stable identifier"
  })
  id: string;
  nested: {
    @jsonSchema({
      description: "nested value"
    })
    value: string
  }
}`,
      ],
      ["load", "load(input: { id: string }): { value: string }"],
      ["inspect", "inspect(input: { id: string }): { value: string }"],
    ]);
  });

  it("omits multiline parameter comments from describe signatures", () => {
    const info = _describe(`export def configure(
  // keep
  host: string,
  port: number
): string {
  return host
}`);

    expect(info.exports.find(({ name }) => name === "configure")?.signature).toBe(
      "configure(host: string, port: number): string",
    );
  });

  it("surfaces the module doc comment as the description", () => {
    const info = _describe(source);
    expect(info.description).toContain("Tools for the news agent");
  });

  it("omits @hidden exports, matching what agency doc renders", () => {
    const info = _describe(
      [
        "@hidden",
        "export type EvalInput = {",
        "  goal: string",
        "}",
        "export type Report = {",
        "  text: string",
        "}",
        "@hidden",
        'export def evalHelper(): string { return "scaffolding" }',
        'export def realWork(): string { return "surface" }',
        "",
      ].join("\n"),
    );
    // Both halves matter: the plain siblings prove the filter is not just
    // dropping everything with a tag near it.
    expect(info.exports.map((e) => e.name)).toEqual(["Report", "realWork"]);
  });

  it("returns no description and no exports for a bare program", () => {
    const info = _describe("node main() {\n  return 1\n}\n");
    expect(info).toEqual({ description: null, exports: [] });
  });
});

describe("_describe (reify): re-exports, consts, module summary", () => {
  it("resolves std:: re-exports to real entries with reexportedFrom", () => {
    const info = _describe('export { map, filter as keep } from "std::index"\n');
    expect(info.exports.map((e) => [e.name, e.kind, e.reexportedFrom])).toEqual([
      ["map", "def", "std::index"],
      ["keep", "def", "std::index"],
    ]);
    expect(info.exports[0].signature).toContain("map(");
  });

  it("hides a @hidden name from BOTH re-export forms", () => {
    // `CodingEvalInput` is `@hidden` in std::agents/agency/coding. A named
    // re-export used to report it anyway: absent from the source module's
    // surface looked like "not exported there", which falls through to a
    // thin `kind: "reexport"` / `effects: ["unknown"]` entry. The star form
    // took a different path and hid it, so the same tag gave opposite
    // answers depending on how you re-exported it.
    const named = _describe('export { CodingEvalInput } from "std::agents/agency/coding"\n');
    expect(named.exports.map((e) => e.name)).toEqual([]);

    const star = _describe('export * from "std::agents/agency/coding"\n');
    expect(star.exports.map((e) => e.name)).not.toContain("CodingEvalInput");
    // A real export from the same module still comes through, so this is
    // not just an empty result.
    expect(star.exports.map((e) => e.name)).toContain("agencyCodingAgent");
  });

  it("passes a hidden name on through a re-export, so a chain stays hidden", () => {
    // The two-hop case: A hides X, B re-exports A, C re-exports X from B.
    // If B does not report X as hidden, C sees "absent" — which means
    // "not exported there" — and resurrects X as a thin entry.
    // No stdlib module re-exports from one carrying a `@hidden`, so the
    // chain is not reachable end to end; this covers the rule itself.
    const body = { names: ["X", "keep"], aliases: {} } as NamedExportBody;
    expect(reExportedHiddenNames(body, ["X"])).toEqual(["X"]);
    expect(reExportedHiddenNames(body, [])).toEqual([]);

    // Under an alias the outer module asks for the LOCAL name, so that is
    // the one that has to be reported hidden.
    const aliased = { names: ["X"], aliases: { X: "Y" } } as NamedExportBody;
    expect(reExportedHiddenNames(aliased, ["X"])).toEqual(["Y"]);
  });

  it("star re-exports from std:: enumerate the source module, outermost path winning", () => {
    // std::array is nothing but a re-export block over std::index — the
    // module shape that motivated re-export support (it used to describe
    // as an empty surface).
    const info = _describe('export * from "std::array"\n');
    expect(info.exports.length).toBeGreaterThan(3);
    expect(info.exports.every((e) => e.reexportedFrom === "std::array")).toBe(true);
    expect(info.exports.some((e) => e.name === "map" && e.kind === "def")).toBe(true);
  });

  it("unresolvable re-exports come back thin with the unknown sentinel, markers applied", () => {
    const info = _describe('export { helper, destructive rmrf } from "./local.agency"\n');
    expect(info.exports.map((e) => [e.name, e.kind])).toEqual([
      ["helper", "reexport"],
      ["rmrf", "reexport"],
    ]);
    expect(info.exports[0].effects).toEqual(["unknown"]);
    expect(info.exports[0].reexportedFrom).toBe("./local.agency");
    expect(info.exports[1].destructive).toBe(true);
  });

  it("exported consts are surface, one entry per bound name", () => {
    const src = [
      'export const version: string = "1.0"',
      "",
      "def pair(): { a: number, b: number } {",
      "  return { a: 1, b: 2 }",
      "}",
      "",
      "export const { a, b } = pair()",
      "",
      "node main() {",
      "  return version",
      "}",
      "",
    ].join("\n");
    const info = _describe(src);
    const consts = info.exports.filter((e) => e.kind === "const");
    expect(consts.map((e) => e.name)).toEqual(["version", "a", "b"]);
    expect(consts[0].signature).toBe("const version: string");
    expect(consts[1].signature).toBe("const a");
  });

  it("description is the summary line only, never glued to the body prose", () => {
    const src = [
      "/** @module",
      "@summary News tools.",
      "Longer prose about the news tools that must not be glued on.",
      "*/",
      "",
      "node main() {",
      "  return 1",
      "}",
      "",
    ].join("\n");
    expect(_describe(src).description).toBe("News tools.");
  });
});

describe("_exactVerdictFeedback", () => {
  it("returns empty on a structural match and a diff on mismatch", () => {
    expect(_exactVerdictFeedback({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe("");
    const feedback = _exactVerdictFeedback(5, 6);
    expect(feedback).toContain("6");
    expect(feedback).toContain("5");
  });
});

// Issue #959. None of these imports raise an interrupt, so a clean strict
// report for one would have let a tool run a shell lookup with no approval.
describe("_typecheck import policy", () => {
  const SHELL_IMPORT = `import { _which } from "agency-lang/stdlib-lib/shell.js"
node main() { return _which("ls") }`;

  const codes = (source: string, strict: boolean): string[] =>
    _typecheck(source, "", strict).errors.map((error) => error.code);

  it("strict refuses a JavaScript import that compile would refuse", () => {
    const report = _typecheck(SHELL_IMPORT, "", true);
    expect(report.errors.map((error) => error.code)).toEqual(["AG4013"]);
    expect(report.errors[0].message).toContain("agency-lang/stdlib-lib/shell.js");
  });

  it("strict refuses a pkg:: import and a Node module", () => {
    expect(codes(`import { thing } from "pkg::wikipedia"\nnode main() { return 1 }`, true)).toEqual(
      ["AG4013"],
    );
    expect(codes(`import * as fs from "fs"\nnode main() { return 1 }`, true)).toEqual(["AG4013"]);
  });

  it("strict refuses a local import when there is no dir to confine it to", () => {
    expect(
      codes(`import { helper } from "./helper.agency"\nnode main() { return 1 }`, true),
    ).toEqual(["AG4013"]);
  });

  it("strict accepts std:: imports", () => {
    const source = `import { exists } from "std::shell"\nnode main() { return 1 }`;
    expect(codes(source, true)).not.toContain("AG4013");
  });

  it("the plain check applies no import policy", () => {
    expect(codes(SHELL_IMPORT, false)).not.toContain("AG4013");
  });
});

describe("_describe: parameters", () => {
  const source = `export def fetchPage(url: string, raw, retries: number = 3, note?: string) {
  """
  Fetch a page.

  @param url - The page to fetch
  @param retries The number of tries.
      Zero means one try.
  """
  return url
}

export node main(name: string) {
  return name
}

export type Page = { url: string }
`;

  it("lists each parameter's name, type, default, and @param text", () => {
    expect(_describe(source).exports[0].params).toEqual([
      { name: "url", type: "string", default: null, description: "The page to fetch" },
      { name: "raw", type: null, default: null, description: null },
      {
        name: "retries",
        type: "number",
        default: "3",
        description: "The number of tries. Zero means one try.",
      },
      { name: "note", type: "string | null", default: "null", description: null },
    ]);
  });

  it("lists a node's parameters and gives other kinds an empty list", () => {
    const rows = _describe(source).exports.map((entry) => [
      entry.name,
      entry.params.map((param) => param.name),
    ]);
    expect(rows).toEqual([
      ["fetchPage", ["url", "raw", "retries", "note"]],
      ["main", ["name"]],
      ["Page", []],
    ]);
  });

  it("carries a std:: re-export's parameters", () => {
    const info = _describe('export { round } from "std::math"');
    expect(info.exports[0].params.map((param) => [param.name, param.default])).toEqual([
      ["num", null],
      ["precision", "0"],
    ]);
  });
});

describe("_describe with a file path", () => {
  let dir: string;

  const write = (name: string, text: string) => {
    writeFileSync(join(dir, name), text, "utf-8");
    return text;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "agency-describe-"));
    write(
      "helper.agency",
      `effect test::helper::ask { q: string }
export def helper(q: string): string {
  return interrupt test::helper::ask("ask?", { q: q })
  return q
}
`,
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const MAIN = `import { helper } from "./helper.agency"
export def wrapped(q: string): string {
  return helper(q)
}
`;

  it("resolves a local import from the file's folder and counts the helper's effects", () => {
    const source = write("main.agency", MAIN);
    const wrapped = _describe(source, dir, "main.agency").exports.find(
      (entry) => entry.name === "wrapped",
    );
    expect(wrapped?.kind).toBe("def");
    expect(wrapped?.effects).toContain("test::helper::ask");
  });

  it("still cannot resolve a local import without a path", () => {
    const source = write("main.agency", MAIN);
    expect(() => _describe(source)).toThrow(/Cannot find module/);
  });

  it("refuses a module that imports a TypeScript file", () => {
    write("helper.ts", "export const x = 1;\n");
    const source = write(
      "main.agency",
      `import { x } from "./helper.ts"
export def f(): number {
  return 1
}
`,
    );
    expect(() => _describe(source, dir, "main.agency")).toThrow(/describe refused main.agency/);
  });

  it("refuses a module that imports a file outside dir", () => {
    mkdirSync(join(dir, "inner"));
    const source = `import { helper } from "../helper.agency"
export def f(q: string): string {
  return helper(q)
}
`;
    writeFileSync(join(dir, "inner", "main.agency"), source, "utf-8");
    expect(() => _describe(source, join(dir, "inner"), "main.agency")).toThrow(
      /describe refused main.agency/,
    );
  });

  it("refuses text that is not the file's contents", () => {
    write("main.agency", MAIN);
    expect(() => _describe(MAIN + "\n// changed\n", dir, "main.agency")).toThrow(
      /not the contents of main.agency/,
    );
  });

  it("needs both dir and filename", () => {
    expect(() => _describe(MAIN, dir)).toThrow(/both dir and filename/);
  });
});
