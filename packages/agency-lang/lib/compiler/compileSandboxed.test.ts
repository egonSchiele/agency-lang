import { describe, test, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import {
  compileAgencyOnly,
  compileSandboxed,
  compileValidatedClosure,
} from "./compileSandboxed.js";
import { validateClosure } from "./closureValidator.js";
import { compileSource } from "./compile.js";
import { safeDeleteDirectoryWithin } from "../utils.js";

// ESM live bindings can't be spied on after the fact, so wrap runGenerator
// at module-mock time: the wrapper counts calls and delegates to the real
// implementation, giving the splice tests their observable.
const generatorCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("./splice/runGenerator.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./splice/runGenerator.js")>();
  return {
    ...mod,
    runGenerator: (...args: Parameters<typeof mod.runGenerator>) => {
      generatorCalls.count++;
      return mod.runGenerator(...args);
    },
  };
});

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(process.cwd(), prefix));
}

/** Run `body` with os.tmpdir() pointing at `tmp`, then put the variables back. */
function withTempDir<T>(tmp: string, body: () => T): T {
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = tmp;
  process.env.TEMP = tmp;
  process.env.TMP = tmp;
  try {
    return body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function cleanup(dir: string): void {
  expect(safeDeleteDirectoryWithin(process.cwd(), dir).success).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
});

const HELPER = "export def helperValue(): number { return 7 }\n";
const MAIN =
  'import { helperValue } from "./helper.agency"\nexport node main(): number { return helperValue() }\n';

/** A generator pair modeled on tests/agency/splices/builtWithFill*: the
 *  generator is pure (splice generators are effect-blocked), so the
 *  observable side effect of expansion is runGenerator executing at all. */
function writeSpliceFixture(dir: string): void {
  fs.writeFileSync(
    path.join(dir, "gen.agency"),
    'import { Code, fill } from "std::agency"\n' +
      "export def makeNamed(): Code {\n" +
      "  const tpl = [|\n" +
      "    def #fnName(): string {\n" +
      "      return #greeting: string\n" +
      "    }\n" +
      "  |]\n" +
      '  const filled = fill(tpl, { fnName: "describe", greeting: "spliced" })\n' +
      "  if (isFailure(filled)) {\n" +
      "    return [| 0 |]\n" +
      "  }\n" +
      "  return filled.value\n" +
      "}\n",
  );
  // The splice sits in the ENTRY file: compileSource expands entry-file
  // splices at lib/compiler/compile.ts:142, which is the execution this
  // fixture exists to observe.
  fs.writeFileSync(
    path.join(dir, "main.agency"),
    'import { makeNamed } from "./gen.agency"\n\n$( makeNamed() )\n\nexport node main(): string {\n  return describe()\n}\n',
  );
}

describe("compileSandboxed", () => {
  test("two-file relative import compiles", () => {
    const dir = makeDir(".cs-rel-");
    try {
      fs.writeFileSync(path.join(dir, "helper.agency"), HELPER);
      fs.writeFileSync(path.join(dir, "main.agency"), MAIN);
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir });
      expect(result.success).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  test("a relative import compiles from the mirror, never re-reading the caller file", () => {
    const dir = makeDir(".cs-toctou-");
    try {
      fs.writeFileSync(path.join(dir, "helper.agency"), HELPER);
      fs.writeFileSync(path.join(dir, "main.agency"), MAIN);
      const closure = validateClosure({ entry: { file: "main.agency" }, dir });
      // The TOCTOU boundary: after validation the caller's file turns hostile.
      fs.writeFileSync(path.join(dir, "helper.agency"), "this is not agency source :::\n");
      const result = compileValidatedClosure(closure);
      expect(result.success).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  test("an absolute import inside dir is refused: it would bypass the mirror", () => {
    const dir = makeDir(".cs-abs-");
    try {
      fs.writeFileSync(path.join(dir, "helper.agency"), HELPER);
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        `import { helperValue } from "${path.join(dir, "helper.agency")}"\n` +
          "export node main(): number { return helperValue() }\n",
      );
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errors.join("\n")).toMatch(/absolute path/);
      }
    } finally {
      cleanup(dir);
    }
  });

  test("swap seam: a splice swapped in after validation never executes its generator", () => {
    const dir = makeDir(".cs-swap-");
    try {
      fs.writeFileSync(path.join(dir, "helper.agency"), HELPER);
      fs.writeFileSync(path.join(dir, "main.agency"), MAIN);
      const closure = validateClosure({ entry: { file: "main.agency" }, dir });
      // Swap BOTH validated files for content that would run a generator at
      // compile time if anything re-read them (the entry is where
      // compileSource expands splices, so swapping it is the sharp case).
      writeSpliceFixture(dir);
      fs.writeFileSync(
        path.join(dir, "helper.agency"),
        'import { makeNamed } from "./gen.agency"\n\n$( makeNamed() )\n\nexport def helperValue(): number { return 7 }\n',
      );
      const callsBefore = generatorCalls.count;
      const result = compileValidatedClosure(closure);
      expect(result.success).toBe(true);
      expect(generatorCalls.count).toBe(callsBefore);
    } finally {
      cleanup(dir);
    }
  });

  test("positive control: trusted compileSource runs the generator; sandboxed compile refuses without running it", () => {
    const trustedDir = makeDir(".cs-splice-pos-");
    const sandboxDir = makeDir(".cs-splice-neg-");
    try {
      // Positive control proves this fixture's generator actually executes
      // under the trusted pipeline — otherwise the zero-calls assertion
      // below could never fail.
      writeSpliceFixture(trustedDir);
      const controlBefore = generatorCalls.count;
      const trusted = compileSource(
        fs.readFileSync(path.join(trustedDir, "main.agency"), "utf-8"),
        {
          typechecker: { enabled: true },
          sourcePath: path.join(trustedDir, "main.agency"),
        },
      );
      expect(trusted.success).toBe(true);
      expect(generatorCalls.count).toBeGreaterThan(controlBefore);

      // Fresh copy in a different dir: a different generator path is a
      // different splice-cache slot, so a cache hit cannot mask a call.
      writeSpliceFixture(sandboxDir);
      const callsBefore = generatorCalls.count;
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir: sandboxDir });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errors.join("\n")).toMatch(/compile-time splice/);
      }
      expect(generatorCalls.count).toBe(callsBefore);
    } finally {
      cleanup(trustedDir);
      cleanup(sandboxDir);
    }
  });

  test("a nested entry keeps its place in the layout so its sibling import resolves", () => {
    const dir = makeDir(".cs-nested-");
    try {
      fs.mkdirSync(path.join(dir, "sub"));
      fs.writeFileSync(path.join(dir, "sub", "helper.agency"), HELPER);
      fs.writeFileSync(path.join(dir, "sub", "main.agency"), MAIN);
      const result = compileSandboxed({ entry: { file: "sub/main.agency" }, dir });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.entryPath).toBe("sub/main.js");
        expect(Object.keys(result.modules ?? {})).toEqual(["sub/helper.js"]);
      }
    } finally {
      cleanup(dir);
    }
  });

  test("two modules with the same file name in different folders keep separate ids", () => {
    // The mirror sits in the temp folder, which has no root file above it.
    // Without a root of its own, both modules' ids would be "util.agency",
    // and one module's global setup would replace the other's.
    const dir = makeDir(".cs-same-name-");
    try {
      fs.mkdirSync(path.join(dir, "tools"));
      fs.mkdirSync(path.join(dir, "agents"));
      fs.writeFileSync(
        path.join(dir, "tools", "util.agency"),
        "let toolCount = 1\nexport def toolValue(): number { return toolCount }\n",
      );
      fs.writeFileSync(
        path.join(dir, "agents", "util.agency"),
        "let agentCount = 2\nexport def agentValue(): number { return agentCount }\n",
      );
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        'import { toolValue } from "./tools/util.agency"\n' +
          'import { agentValue } from "./agents/util.agency"\n' +
          "export node main(): number { return toolValue() + agentValue() }\n",
      );
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir });
      expect(result.success).toBe(true);
      if (result.success) {
        const modules = result.modules ?? {};
        expect(modules["tools/util.js"]).toContain('__registerGlobalsInit("tools/util.agency"');
        expect(modules["agents/util.js"]).toContain('__registerGlobalsInit("agents/util.agency"');
      }
    } finally {
      cleanup(dir);
    }
  });

  test("dir '' with a relative import fails from validation", () => {
    const result = compileSandboxed({
      entry: {
        source: 'import { x } from "./x.agency"\nexport node main(): number { return 1 }\n',
      },
      dir: "",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.join("\n")).toMatch(/no sandbox dir/i);
    }
  });

  test("missing imports, broken symlinks, and parse errors come back as diagnostics, not throws", () => {
    const dir = makeDir(".cs-diag-");
    try {
      fs.symlinkSync(path.join(dir, "nowhere.agency"), path.join(dir, "broken.agency"));
      fs.writeFileSync(path.join(dir, "bad.agency"), "def oops(:::\n");
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        'import { a } from "./missing.agency"\nimport { b } from "./broken.agency"\nimport { c } from "./bad.agency"\nexport node main(): number { return 1 }\n',
      );
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir });
      expect(result.success).toBe(false);
      if (!result.success) {
        const text = result.errors.join("\n");
        expect(text).toContain("./missing.agency");
        expect(text).toContain("./broken.agency");
        expect(text).toContain("bad.agency");
      }
    } finally {
      cleanup(dir);
    }
  });

  test("unexpected validation exceptions become CompileResult failures", () => {
    const result = compileSandboxed({
      entry: { file: "main.agency" },
      dir: path.join(process.cwd(), ".does-not-exist-anywhere"),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  test("the mirror is removed on success and on compile failure", () => {
    const dir = makeDir(".cs-clean-");
    try {
      fs.writeFileSync(path.join(dir, "helper.agency"), HELPER);
      fs.writeFileSync(path.join(dir, "main.agency"), MAIN);
      // Node builtins cannot be spied on under ESM, so the observable is the
      // temp directory: no agency-sandbox-* mirror survives either compile.
      // The system temp directory is shared with every other test worker,
      // whose own mirrors would show up as leaks here, so this test points
      // os.tmpdir() at a private folder for the two compiles. os.tmpdir()
      // reads TMPDIR (TEMP and TMP on Windows) on every call.
      const tmp = path.join(dir, "tmp");
      fs.mkdirSync(tmp);
      const listMirrors = () =>
        fs.readdirSync(tmp).filter((name) => name.startsWith("agency-sandbox-"));
      const ok = withTempDir(tmp, () => compileSandboxed({ entry: { file: "main.agency" }, dir }));
      expect(ok.success).toBe(true);

      // Type error inside the entry: compile fails after the mirror exists.
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        'import { helperValue } from "./helper.agency"\nexport node main(): number {\n  const x: number = "not a number"\n  return helperValue()\n}\n',
      );
      const bad = withTempDir(tmp, () => compileSandboxed({ entry: { file: "main.agency" }, dir }));
      expect(bad.success).toBe(false);

      expect(listMirrors()).toEqual([]);
    } finally {
      cleanup(dir);
    }
  });
});

describe("compileAgencyOnly", () => {
  test("writes the entry and each module in its closure beside the sources", () => {
    const dir = makeDir(".aoc-ok-");
    try {
      fs.mkdirSync(path.join(dir, "sub"));
      fs.writeFileSync(path.join(dir, "sub", "helper.agency"), HELPER);
      fs.writeFileSync(path.join(dir, "sub", "main.agency"), MAIN);
      const result = compileAgencyOnly(path.join(dir, "sub", "main.agency"));
      expect(result).toEqual({ ok: true, scriptPath: path.join(dir, "sub", "main.js") });
      expect(fs.existsSync(path.join(dir, "sub", "helper.js"))).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  test("compiles a program that offers tools to other agents", () => {
    // The compiler adds a node to such a program, and what that node
    // calls must be allowed here too.
    const dir = makeDir(".aoc-offer-");
    try {
      const source = [
        'import { Caller } from "std::connect"',
        "def greet(name: string): string {",
        '  """',
        "  Greet someone by name.",
        '  """',
        '  return "Hello, " + name',
        "}",
        "public node tools(caller: Caller) {",
        "  return [greet]",
        "}",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(dir, "main.agency"), source);
      const result = compileAgencyOnly(path.join(dir, "main.agency"));
      expect(result).toEqual({ ok: true, scriptPath: path.join(dir, "main.js") });
      const compiled = fs.readFileSync(path.join(dir, "main.js"), "utf-8");
      expect(compiled).toContain('__offeredCallNode = "__callOffered"');
    } finally {
      cleanup(dir);
    }
  });

  test("refuses to write through a symlink named like an output", () => {
    const outside = makeDir(".aoc-outside-");
    try {
      const target = path.join(outside, "kept.txt");
      fs.writeFileSync(target, "KEEP ME");
      // The entry is written last, so a link there must be found before the
      // helper is written.
      for (const linked of ["main.js", "helper.js"]) {
        const dir = makeDir(".aoc-link-");
        try {
          fs.writeFileSync(path.join(dir, "helper.agency"), HELPER);
          fs.writeFileSync(path.join(dir, "main.agency"), MAIN);
          fs.symlinkSync(target, path.join(dir, linked));
          const result = compileAgencyOnly(path.join(dir, "main.agency"));
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.errors.join("\n")).toMatch(`cannot write '${linked}'`);
            expect(result.errors.join("\n")).toMatch(/is a symlink/);
          }
          expect(fs.readFileSync(target, "utf-8")).toBe("KEEP ME");
          const other = linked === "main.js" ? "helper.js" : "main.js";
          expect(fs.existsSync(path.join(dir, other))).toBe(false);
        } finally {
          cleanup(dir);
        }
      }
    } finally {
      cleanup(outside);
    }
  });

  test("replaces the output of an earlier compile", () => {
    const dir = makeDir(".aoc-again-");
    try {
      fs.writeFileSync(path.join(dir, "main.agency"), "node main(): number {\n  return 1\n}\n");
      fs.writeFileSync(path.join(dir, "main.js"), "old output");
      expect(compileAgencyOnly(path.join(dir, "main.agency")).ok).toBe(true);
      expect(fs.readFileSync(path.join(dir, "main.js"), "utf-8")).not.toContain("old output");
      expect(fs.readdirSync(dir).sort()).toEqual(["main.agency", "main.js"]);
    } finally {
      cleanup(dir);
    }
  });

  test("takes no provider module from the agency.json beside the file", () => {
    const dir = makeDir(".aoc-config-");
    try {
      const config = { client: { providerModules: ["./provider.mjs"] } };
      fs.writeFileSync(path.join(dir, "agency.json"), JSON.stringify(config));
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        "export node main(): number {\n  return 1\n}\n",
      );
      const result = compileAgencyOnly(path.join(dir, "main.agency"));
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(path.join(dir, "main.js"), "utf-8")).not.toContain("providerModules");
    } finally {
      cleanup(dir);
    }
  });

  test("a refusal comes back as errors and writes nothing", () => {
    const dir = makeDir(".aoc-fs-");
    try {
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        'import fs from "fs"\nexport node main(): number { return 1 }\n',
      );
      const result = compileAgencyOnly(path.join(dir, "main.agency"));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toMatch(/not Agency source/);
      expect(fs.existsSync(path.join(dir, "main.js"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });
});

// --- Bound-names under --agency-only (SANDBOX_JS_GLOBALS). See
// docs/dev/security/roadmap.md A1. Each refused fixture names a capability;
// none performs a side effect, so a regression that lets one compile still
// cannot do harm when the test asserts only the compile result. ---
describe("bound names under --agency-only", () => {
  function compileOne(source: string) {
    // No local imports, so dir "" is fine; the closure is a single source.
    // enforceJsGlobals is what `--agency-only` sets; the bound-names check is
    // off for the trusted runtime fork path that shares compileSandboxed.
    return compileSandboxed({ entry: { source }, dir: "", enforceJsGlobals: true });
  }
  function refused(source: string): string[] {
    const r = compileOne(source);
    expect(r.success, `expected refusal for: ${source}`).toBe(false);
    return r.success ? [] : r.errors;
  }
  function allowed(source: string): void {
    const r = compileOne(source);
    expect(
      r.success,
      `expected to compile: ${source}\n${r.success ? "" : r.errors.join("\n")}`,
    ).toBe(true);
  }

  test("refuses host globals and code-from-strings", () => {
    refused("node main() { print(process.env.HOME) }");
    refused('node main() { let m = process.getBuiltinModule("fs") }');
    refused('node main() { eval("print(1)") }');
    refused('node main() { fetch("http://x") }');
    refused("node main() { print(globalThis) }");
  });

  test("refuses new-expression capability constructors", () => {
    refused('node main() { let f = new Function("return 1") }');
    refused("node main() { let p = new Proxy({}, {}) }");
    refused('node main() { let w = new WebSocket("ws://x") }');
    refused("node main() { let x = new XMLHttpRequest() }");
  });

  test("refuses the constructor / prototype walk (literal spellings)", () => {
    refused(
      'def id(x) { return x }\nnode main() { let k = id("a")\n let f = k.constructor.constructor }',
    );
    refused('def id(x) { return x }\nnode main() { let k = id("a")\n let f = k["constructor"] }');
    // The method-call spelling. The refusal must be the bound-names one, not
    // a crash in the checker.
    const errors = refused(
      'def id(x) { return x }\nnode main() { let k = id("a")\n let f = k.constructor("x") }',
    );
    expect(errors.join("\n")).toContain("AG4011");
  });

  test("refuses capability names in tag arguments and default values", () => {
    refused(
      'type Foo = {\n  @jsonSchema({ x: process })\n  value: number,\n}\nnode main() { print("hi") }',
    );
    refused('node main(xs = [process]) { print("hi") }');
    // Interpolated string default: the interpolation reaches a host global.
    refused('node main(x = "${process.env.HOME}") { print(x) }');
  });

  test("allows pure values, methods, and safe constructors", () => {
    allowed(
      "node main() {\n  let xs = [3, 1, 2]\n  print(Math.floor(2.5))\n  print(JSON.stringify(xs))\n  print(xs.length)\n}",
    );
    allowed(
      'node main() {\n  let s = new Set()\n  let m = new Map()\n  let d = new Date()\n  let r = new RegExp("a")\n  print("ok")\n}',
    );
    allowed(
      'node main() {\n  let o = { a: 1 }\n  print(Object.keys(o))\n  let ks = "abc"\n  print(o[ks])\n}',
    );
    allowed(
      'def isPositive(n: number): Result<number> {\n  if (n > 0) { return success(n) }\n  return failure("no")\n}\n@validate(isPositive)\ntype Pos = number\nnode main() { let x: Pos = 5 }',
    );
    allowed("node main(xs = [1, 2]) { print(xs) }");
    // A top-level const resolves inside a tag argument (module scope).
    allowed(
      'const MAXLEN = 5\n@jsonSchema({ maxLength: MAXLEN })\ndef f(x: string): string { return x }\nnode main() { print("hi") }',
    );
    // A type alias's value parameter resolves inside its own tag argument.
    allowed(
      '@jsonSchema({ minimum: low, maximum: high })\ntype Bounded(low: number, high: number) = number\nnode main() { print("hi") }',
    );
  });
});

describe("compileSandboxed with trusted modules", () => {
  // tools/tools.agency imports a .js helper and a non-trusted .agency file
  // that itself imports .js: the case where the closure builder and the
  // typechecker need every reachable .agency file in the mirror.
  function layout(dir: string) {
    fs.mkdirSync(path.join(dir, "tools"));
    fs.mkdirSync(path.join(dir, "shared"));
    fs.mkdirSync(path.join(dir, "dist", "tools"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tools", "tools.agency"),
      'import { shout } from "./helper.js"\nimport { Loud } from "../shared/types.agency"\nexport def shoutViaJs(text: string): Loud { return shout(text) }\n',
    );
    fs.writeFileSync(path.join(dir, "tools", "helper.js"), "export const shout = (t) => t;\n");
    fs.writeFileSync(
      path.join(dir, "shared", "types.agency"),
      'import { util } from "./util.js"\nexport type Loud = string\n',
    );
    fs.writeFileSync(path.join(dir, "shared", "util.js"), "export const util = 1;\n");
    fs.writeFileSync(path.join(dir, "dist", "tools", "tools.js"), "export {};\n");
    fs.writeFileSync(
      path.join(dir, "main.agency"),
      'import { shoutViaJs } from "./tools/tools.agency"\nexport node main(): string { return shoutViaJs("hi") }\n',
    );
    const real = fs.realpathSync(dir);
    return {
      trustedModules: [
        { source: path.join(real, "tools"), compiled: path.join(real, "dist", "tools") },
      ],
      compiled: path.join(real, "dist", "tools", "tools.js"),
    };
  }

  test("a trusted import is emitted as the compiled path, nothing trusted is compiled, and the program is marked", () => {
    const dir = makeDir(".cs-trust-");
    try {
      const { trustedModules, compiled } = layout(dir);
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir, trustedModules });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.code).toContain(JSON.stringify(pathToFileURL(compiled).href));
      expect(Object.keys(result.modules ?? {})).toEqual([]);
      expect(result.trustedModules).toEqual([compiled]);
    } finally {
      cleanup(dir);
    }
  });

  test("a node import from a trusted module is emitted as the compiled file too", () => {
    const dir = makeDir(".cs-trust-node-");
    try {
      const { trustedModules, compiled } = layout(dir);
      fs.appendFileSync(
        path.join(dir, "tools", "tools.agency"),
        "export node shoutNode(text: string): Loud { return shout(text) }\n",
      );
      fs.writeFileSync(
        path.join(dir, "main.agency"),
        'import node { shoutNode } from "./tools/tools.agency"\nexport node main(): string { return shoutNode("hi") }\n',
      );
      const result = compileSandboxed({ entry: { file: "main.agency" }, dir, trustedModules });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.code).toContain(JSON.stringify(pathToFileURL(compiled).href));
      expect(result.code).not.toContain('"./tools/tools.js"');
      expect(result.trustedModules).toEqual([compiled]);
    } finally {
      cleanup(dir);
    }
  });

  test("a program with no trusted import has an empty mark", () => {
    const dir = makeDir(".cs-trust-none-");
    try {
      const { trustedModules } = layout(dir);
      fs.writeFileSync(path.join(dir, "plain.agency"), "export node main(): number { return 1 }\n");
      const result = compileSandboxed({ entry: { file: "plain.agency" }, dir, trustedModules });
      expect(result.success).toBe(true);
      if (result.success) expect(result.trustedModules).toEqual([]);
    } finally {
      cleanup(dir);
    }
  });

  test("the compiled path does not depend on the mirror's temp directory", () => {
    const dir = makeDir(".cs-trust-stable-");
    try {
      const { trustedModules, compiled } = layout(dir);
      const compile = () =>
        compileSandboxed({
          entry: { file: "main.agency" },
          dir,
          trustedModules,
          fingerprintModuleIds: true,
        });
      const first = compile();
      const second = compile();
      expect(first.success && second.success).toBe(true);
      if (!first.success || !second.success) return;
      const importOf = (code: string) => code.split("\n").find((line) => line.includes(compiled));
      expect(importOf(first.code)).toBeDefined();
      expect(importOf(first.code)).toEqual(importOf(second.code));
    } finally {
      cleanup(dir);
    }
  });

  test("--agency-only passes no list, so a trusted import is refused", () => {
    const dir = makeDir(".aoc-trust-");
    try {
      layout(dir);
      const result = compileAgencyOnly(path.join(dir, "main.agency"));
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.errors.join("\n")).toMatch(/only .agency files may be imported/);
    } finally {
      cleanup(dir);
    }
  });
});
