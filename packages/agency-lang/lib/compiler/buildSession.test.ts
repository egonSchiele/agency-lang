import { afterEach, describe, expect, test, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createBuildSession, findCrossConfigConflicts } from "./buildSession.js";
import { loadManifest, MANIFEST_DIR_NAME } from "./buildManifest.js";
import { _internal as parseCacheInternal } from "../parseCache.js";
import { RunStrategy } from "../importStrategy.js";
import { SymbolTable } from "../symbolTable.js";
import type { CompiledToRun } from "./compiledToRun.js";
import { compile, resetCompilationCache } from "./defaultSession.js";
import { getStdlibDir } from "../importPaths.js";
import { deepFreezeTable } from "../symbolTableTestUtils.js";

const TRIVIAL = 'node main() {\n  return "ok"\n}\n';
const HELPER = 'export def helper(): string {\n  return "shared"\n}\n';
const IMPORTS_HELPER =
  'import { helper } from "./helper.agency"\n\nnode main() {\n  return helper()\n}\n';

function writeTempDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-buildsession-"));
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), contents);
  }
  return dir;
}

/** The output path of a compile that must succeed. */
function outputOf(compiled: CompiledToRun<string | null>): string | null {
  if (!compiled.ok) {
    throw new Error(compiled.errors.join("\n"));
  }
  return compiled.scriptPath;
}

/** The error text of a compile that must fail. */
function errorOf(compiled: CompiledToRun<string | null>): string {
  if (compiled.ok) {
    throw new Error(`expected a failed compile, got ${compiled.scriptPath}`);
  }
  // eslint-disable-next-line no-control-regex
  return compiled.errors.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

const CONFIRM_IN_IF =
  'def sure(): boolean {\n  interrupt("sure?")\n  return true\n}\n\nnode main() {\n  if (sure()) {\n    return "deleted"\n  }\n  return "kept"\n}\n';

// Back-date a file so any re-emit measurably moves its mtime, independent
// of filesystem timestamp granularity vs compile duration.
const BACKDATE = new Date("2020-01-01T00:00:00Z");
function backdate(file: string): number {
  fs.utimesSync(file, BACKDATE, BACKDATE);
  return fs.statSync(file).mtimeMs;
}

// Count progress lines ("<input> → <output> (in Nms)") for a source file.
function emitCount(spy: ReturnType<typeof vi.spyOn>, sourceName: string): number {
  return spy.mock.calls.filter(
    (args: unknown[]) => typeof args[0] === "string" && args[0].includes(`${sourceName} → `),
  ).length;
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("a comment that turns the type checker off does not turn AG3032 off (#1764)", () => {
  const source = `// @tc-nocheck\n${CONFIRM_IN_IF.replace("  if (sure", "  // @tc-ignore\n  if (sure")}`;
  const file = path.join(writeTempDir({ "main.agency": source }), "main.agency");
  const compiled = createBuildSession().compile(
    { typechecker: { enabled: true, strict: true } },
    { entries: [file], quiet: true },
  );
  expect(errorOf(compiled)).toContain("AG3032");
});

describe("tree refusals run with the type checker off", () => {
  /** Compile `source` as `gate.agency`, which must be refused, and return
   *  the file's path and the error. */
  function refusal(source: string): { file: string; error: string } {
    const file = path.join(writeTempDir({ "gate.agency": source }), "gate.agency");
    const error = errorOf(
      createBuildSession().compile(
        { typechecker: { enabled: false } },
        { entries: [file], quiet: true },
      ),
    );
    return { file, error };
  }

  test("a ? in an argument of a tried call fails with AG1021, never the codegen tripwire", () => {
    const { file, error } = refusal(
      "def g(): Result<number> {\n  return success(1)\n}\n\ndef f(): Result<number> {\n  const r = try String(g()?)\n  return success(r)\n}\n\nnode main() {\n  return f()\n}\n",
    );
    expect(error).toContain("AG1021");
    // The `?` is on line 6, column 24 of gate.agency; the message must say so.
    expect(error).toContain(`${file}:6:24 - `);
    expect(error).not.toContain("toolchain bug");
  });

  test("a call in a docstring fails with AG6047 (#1101)", () => {
    const { file, error } = refusal(
      'def tagOf(x: number): string {\n  return "v${x}"\n}\n\ndef described(): string {\n  """Version ${tagOf(1)}"""\n  return "ok"\n}\n\nnode main() {\n  print(described())\n}\n',
    );
    expect(error).toContain("AG6047");
    expect(error).toContain(`${file}:6:`);
  });

  test("assigning a for loop's variable fails with AG4016 (#1754)", () => {
    const { file, error } = refusal(
      "node main() {\n  for (n in [1, 2]) {\n    n += 10\n    print(n)\n  }\n}\n",
    );
    expect(error).toContain("AG4016");
    expect(error).toContain(`${file}:3:`);
  });

  test("a call whose rejection would count as true fails with AG3032 (#1764)", () => {
    const { file, error } = refusal(CONFIRM_IN_IF);
    expect(error).toContain("AG3032");
    expect(error).toContain(`${file}:7:`);
  });

  test("declaring a for loop's variable again fails with AG4015 (#1754)", () => {
    const { file, error } = refusal(
      "node main() {\n  for (n in [1, 2]) {\n    let n = 99\n    print(n)\n  }\n}\n",
    );
    expect(error).toContain("AG4015");
    expect(error).toContain(`${file}:3:`);
  });
});

describe("createBuildSession", () => {
  test("compiles a single file and returns the output path", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const session = createBuildSession();
    const out = outputOf(
      session.compile({}, { entries: [path.join(dir, "main.agency")], quiet: true }),
    );
    expect(out).toBe(path.join(dir, "main.js"));
    expect(fs.existsSync(out!)).toBe(true);
  });

  test("dedupes within a session: second compile of the same entry is a no-op", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const session = createBuildSession();
    const entry = path.join(dir, "main.agency");
    session.compile({}, { entries: [entry], quiet: true });
    const stamped = backdate(path.join(dir, "main.js"));
    session.compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBe(stamped);
  });

  test("sessions are isolated: a fresh session recompiles (manifest removed)", () => {
    // The dedupe set is SESSION state; the manifest is durable and would
    // legitimately let a fresh session skip. Remove it so re-emission is
    // the isolation observable again.
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    const first = createBuildSession();
    first.compile({}, { entries: [entry], quiet: true });
    fs.rmSync(path.join(dir, MANIFEST_DIR_NAME), { recursive: true, force: true });
    const stamped = backdate(path.join(dir, "main.js"));
    first.compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBe(stamped); // same session: deduped
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped); // fresh session: re-emits
  });

  test("reset() drops the dedupe state (manifest removed)", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    const session = createBuildSession();
    session.compile({}, { entries: [entry], quiet: true });
    fs.rmSync(path.join(dir, MANIFEST_DIR_NAME), { recursive: true, force: true });
    const stamped = backdate(path.join(dir, "main.js"));
    session.reset();
    session.compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped);
  });

  test("many entries compile a shared import exactly once (union closure)", () => {
    const dir = writeTempDir({
      "helper.agency": HELPER,
      "a.agency": IMPORTS_HELPER,
      "b.agency": IMPORTS_HELPER,
    });
    const spy = vi.spyOn(console, "log");
    createBuildSession().compile(
      {},
      {
        entries: [path.join(dir, "a.agency"), path.join(dir, "b.agency")],
      },
    );
    for (const out of ["a.js", "b.js", "helper.js"]) {
      expect(fs.existsSync(path.join(dir, out))).toBe(true);
    }
    // The property under test: helper compiles ONCE. A closure-per-entry
    // regression compiles it twice and still leaves all files existing.
    expect(emitCount(spy, "helper.agency")).toBe(1);
  });

  test("directory entries compile every member with one union closure", () => {
    const dir = writeTempDir({
      "helper.agency": HELPER,
      "a.agency": IMPORTS_HELPER,
      "b.agency": IMPORTS_HELPER,
    });
    const spy = vi.spyOn(console, "log");
    const result = outputOf(createBuildSession().compile({}, { entries: [dir] }));
    expect(result).toBeNull();
    for (const out of ["a.js", "b.js", "helper.js"]) {
      expect(fs.existsSync(path.join(dir, out))).toBe(true);
    }
    expect(emitCount(spy, "helper.agency")).toBe(1);
  });

  test("a multi-entry compile with a missing import returns the error", () => {
    const dir = writeTempDir({
      "ok.agency": TRIVIAL,
      "main.agency":
        'import { gone } from "./missing.agency"\n\nnode main() {\n  return gone()\n}\n',
    });
    const compiled = createBuildSession().compile(
      {},
      { entries: [path.join(dir, "ok.agency"), path.join(dir, "main.agency")], quiet: true },
    );
    expect(errorOf(compiled)).toContain("missing.agency");
  });

  test("allowTestImports gates import test compilation", () => {
    const dir = writeTempDir({
      "lib.agency": 'def secret(): string {\n  return "s"\n}\n',
      "main.agency":
        'import test { secret } from "./lib.agency"\n\nnode main() {\n  return secret()\n}\n',
    });
    const files = [path.join(dir, "main.agency")];
    expect(errorOf(createBuildSession().compile({}, { entries: files, quiet: true }))).toMatch(
      /only allowed under the test harness/,
    );
    createBuildSession().compile({}, { entries: files, quiet: true, allowTestImports: true });
    expect(fs.existsSync(path.join(dir, "main.js"))).toBe(true);
  });

  test("outDir routes output into the configured directory", () => {
    // The outDir branch joins outDir with the INPUT-derived path, so it is
    // designed for CWD-relative inputs (`agency compile main.agency` with
    // an outDir config). Exercise it the way the CLI does: chdir into the
    // project dir and pass a bare relative path.
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const outDir = path.join(dir, "built");
    const previousCwd = process.cwd();
    try {
      process.chdir(dir);
      const out = outputOf(
        createBuildSession().compile({ outDir }, { entries: ["main.agency"], quiet: true }),
      );
      expect(out).toBe(path.join(outDir, "main.js"));
      expect(fs.existsSync(out!)).toBe(true);
    } finally {
      process.chdir(previousCwd);
    }
  });

  test("single entry returns the output path; multiple entries return null", () => {
    const dir = writeTempDir({ "a.agency": TRIVIAL, "b.agency": TRIVIAL });
    const single = createBuildSession().compile(
      {},
      { entries: [path.join(dir, "a.agency")], quiet: true },
    );
    expect(outputOf(single)).toBe(path.join(dir, "a.js"));
    const multi = createBuildSession().compile(
      {},
      { entries: [path.join(dir, "a.agency"), path.join(dir, "b.agency")], quiet: true },
    );
    expect(outputOf(multi)).toBeNull();
  });

  test("outputFile with multiple entries throws", () => {
    const dir = writeTempDir({ "a.agency": TRIVIAL, "b.agency": TRIVIAL });
    expect(() =>
      createBuildSession().compile(
        {},
        {
          entries: [path.join(dir, "a.agency"), path.join(dir, "b.agency")],
          outputFile: path.join(dir, "out.js"),
          quiet: true,
        },
      ),
    ).toThrow(/outputFile/);
  });
});

describe("findCrossConfigConflicts", () => {
  test("no conflict when groups with the same config share a module", () => {
    const conflicts = findCrossConfigConflicts([
      { label: "a", configKey: "{}", modules: ["/shared.agency"] },
      { label: "b", configKey: "{}", modules: ["/shared.agency"] },
    ]);
    expect(conflicts).toEqual([]);
  });

  test("conflict when groups with differing configs share a module", () => {
    const conflicts = findCrossConfigConflicts([
      { label: "a", configKey: "{}", modules: ["/shared.agency", "/a.agency"] },
      { label: "b", configKey: '{"verbose":true}', modules: ["/shared.agency"] },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].module).toBe("/shared.agency");
    expect(conflicts[0].labels.sort()).toEqual(["a", "b"]);
  });

  test("no conflict when differing-config groups touch disjoint modules", () => {
    const conflicts = findCrossConfigConflicts([
      { label: "a", configKey: "{}", modules: ["/a.agency"] },
      { label: "b", configKey: '{"verbose":true}', modules: ["/b.agency"] },
    ]);
    expect(conflicts).toEqual([]);
  });
});

describe("compileGroups", () => {
  const EVAL_HELPER = 'export def helper(): string {\n  return eval("1")\n}\n';

  test("a config conflict fails only the files that import the shared module", () => {
    const dir = writeTempDir({
      "helper.agency": HELPER,
      "a.agency": IMPORTS_HELPER,
      "b.agency": IMPORTS_HELPER,
      "c.agency": TRIVIAL,
    });
    const [a, b, c] = ["a", "b", "c"].map((name) => path.join(dir, `${name}.agency`));
    const groups = [
      { label: "one", config: {}, files: [a, c] },
      { label: "two", config: { verbose: false }, files: [b] },
    ];
    const failures = createBuildSession().compileGroups(groups, { quiet: true });
    expect(Object.keys(failures).sort()).toEqual([a, b]);
    expect(failures[a][0]).toContain("helper.agency\n    reachable from: one, two");
    expect(fs.existsSync(path.join(dir, "a.js"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "c.js"))).toBe(true);
  });

  test("every file that imports a broken helper fails, and the others compile", () => {
    const dir = writeTempDir({
      "helper.agency": EVAL_HELPER,
      "a.agency": IMPORTS_HELPER,
      "b.agency": IMPORTS_HELPER,
      "c.agency": TRIVIAL,
    });
    const [a, b, c, helper] = ["a", "b", "c", "helper"].map((n) => path.join(dir, `${n}.agency`));
    const failures = createBuildSession().compileGroups(
      [{ label: "all", config: {}, files: [a, b, helper, c] }],
      { quiet: true },
    );
    expect(Object.keys(failures).sort()).toEqual([a, b, helper]);
    expect(failures[b][0]).toContain("AG4014");
    expect(fs.existsSync(path.join(dir, "c.js"))).toBe(true);
  });

  test("files that break the shared import graph are found, and the others compile", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const dir = writeTempDir({
      ...Object.fromEntries(names.map((name) => [`${name}.agency`, TRIVIAL])),
      "b.agency": "node main( {\n",
      "f.agency": `type Result = number\n\n${TRIVIAL}`,
    });
    const files = names.map((name) => path.join(dir, `${name}.agency`));
    const failures = createBuildSession().compileGroups([{ label: "all", config: {}, files }], {
      quiet: true,
    });
    expect(Object.keys(failures).sort()).toEqual([files[1], files[5]]);
    expect(failures[files[5]][0]).toContain("'Result' is a reserved built-in type");
    const compiled = names.filter((name) => fs.existsSync(path.join(dir, `${name}.js`)));
    expect(compiled).toEqual(["a", "c", "d", "e", "g"]);
  });

  test("compiles compatible groups", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const groups = [{ label: "<base config>", config: {}, files: [path.join(dir, "main.agency")] }];
    expect(Object.keys(createBuildSession().compileGroups(groups, { quiet: true }))).toEqual([]);
    expect(fs.existsSync(path.join(dir, "main.js"))).toBe(true);
  });
});

describe("a program that does not compile is returned as errors", () => {
  function failureOf(files: Record<string, string>, config = {}): string {
    const dir = writeTempDir(files);
    return errorOf(
      createBuildSession().compile(config, {
        entries: [path.join(dir, "main.agency")],
        quiet: true,
      }),
    );
  }

  test.each([
    ["a parse error", { "main.agency": "node main( {\n" }, "Failed to parse"],
    ["a missing file", {}, "main.agency' not found"],
    [
      "an unknown import name",
      {
        "helper.agency": HELPER,
        "main.agency": `import { nope } from "./helper.agency"\n\n${TRIVIAL}`,
      },
      "nope",
    ],
    ["eval", { "main.agency": 'node main() {\n  return eval("1")\n}\n' }, "AG4014"],
    [
      "a goto to a node that does not exist",
      { "main.agency": "node main() {\n  goto nowhere()\n}\n" },
      "main.agency - error: goto target 'nowhere' is not a node",
    ],
    [
      "a reserved type name",
      { "main.agency": `type Result = number\n\n${TRIVIAL}` },
      "'Result' is a reserved built-in type",
    ],
    [
      "a re-export cycle",
      {
        "a.agency": 'export { x } from "./b.agency"\n',
        "b.agency": 'export { x } from "./a.agency"\n',
        "main.agency": `import { x } from "./a.agency"\n\n${TRIVIAL}`,
      },
      "Re-export cycle detected",
    ],
  ])("%s", (_name, files: Record<string, string>, expected) => {
    const error = failureOf(files);
    expect(error).toContain(expected);
    expect(error).not.toMatch(/^\s+at /m); // a user mistake prints no stack
  });

  test("a type error in strict mode", () => {
    const error = failureOf(
      { "main.agency": 'node main() {\n  const x: number = "a"\n  return x\n}\n' },
      { typechecker: { enabled: true, strict: true } },
    );
    expect(error).toContain("AG2");
    expect(error).toContain("agency explain");
  });

  test("a TypeError keeps its stack, since it may be a compiler bug", () => {
    const error = failureOf(
      {
        "main.agency":
          'type T = Omit<string, "a">\n\nnode main() {\n  const x: T = 1\n  return x\n}\n',
      },
      { typechecker: { enabled: true, strict: true } },
    );
    expect(error).toContain("Omit expects an object type");
    expect(error).toMatch(/^\s+at /m);
  });
});

describe("a session after a failed compile", () => {
  const BROKEN_B = 'export def x(): number {\n  return eval("1")\n}\n';
  const FIXED_B = 'import { y } from "./c.agency"\n\nexport def x(): number {\n  return y()\n}\n';
  const C = "export def y(): number {\n  return 2\n}\n";

  test("the broken import is not reported as compiled", () => {
    const dir = writeTempDir({
      "a.agency": 'import { x } from "./b.agency"\n\nnode main() {\n  return x()\n}\n',
      "b.agency": BROKEN_B,
    });
    const session = createBuildSession();
    for (const name of ["a.agency", "b.agency", "a.agency"]) {
      const compiled = session.compile({}, { entries: [path.join(dir, name)], quiet: true });
      expect(errorOf(compiled)).toContain("AG4014");
    }
  });

  test("a fix that adds an import compiles", () => {
    const dir = writeTempDir({
      "a.agency": 'import { x } from "./b.agency"\n\nnode main() {\n  return x()\n}\n',
      "b.agency": BROKEN_B,
      "c.agency": C,
    });
    const session = createBuildSession();
    errorOf(session.compile({}, { entries: [path.join(dir, "a.agency")], quiet: true }));
    fs.writeFileSync(path.join(dir, "b.agency"), FIXED_B);
    const compiled = session.compile({}, { entries: [path.join(dir, "b.agency")], quiet: true });
    expect(outputOf(compiled)).toBe(path.join(dir, "b.js"));
  });

  test("the build manifest records the imports the fix added", () => {
    const dir = writeTempDir({
      "a.agency":
        'import { x } from "./b.agency"\nimport { y } from "./c.agency"\n\n' +
        "node main() {\n  return x() + y()\n}\n",
      "b.agency": BROKEN_B,
      "c.agency": C,
    });
    const session = createBuildSession();
    const entry = path.join(dir, "a.agency");
    errorOf(session.compile({}, { entries: [entry], quiet: true }));
    fs.writeFileSync(path.join(dir, "b.agency"), FIXED_B);
    outputOf(session.compile({}, { entries: [entry], quiet: true }));
    expect(loadManifest(dir).entries["b.agency"].deps).toEqual(["c.agency"]);
  });

  test("the next build compiles only what is missing", () => {
    const dir = writeTempDir({ "ok.agency": TRIVIAL, "zbroken.agency": BROKEN_B });
    const entries = ["ok.agency", "zbroken.agency"].map((name) => path.join(dir, name));
    errorOf(createBuildSession().compile({}, { entries, quiet: true }));
    const stamped = backdate(path.join(dir, "ok.js"));
    fs.writeFileSync(entries[1], C);
    outputOf(createBuildSession().compile({}, { entries, quiet: true }));
    expect(fs.statSync(path.join(dir, "ok.js")).mtimeMs).toBe(stamped);
    expect(fs.existsSync(path.join(dir, "zbroken.js"))).toBe(true);
  });
});

test("verbose output goes to stderr", () => {
  const dir = writeTempDir({ "main.agency": TRIVIAL });
  const stdout = vi.spyOn(console, "log");
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  outputOf(
    createBuildSession().compile(
      { verbose: true },
      { entries: [path.join(dir, "main.agency")], quiet: true },
    ),
  );
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalled();
});

describe("defaultSession.ts", () => {
  test("compile prints the errors of a failed compile and exits 1", () => {
    const dir = writeTempDir({ "main.agency": 'node main() {\n  return eval("1")\n}\n' });
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    expect(() => compile({}, path.join(dir, "main.agency"), undefined, { quiet: true })).toThrow(
      "exit",
    );
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(printed.mock.calls[0][0])).toContain("AG4014");
  });

  test("module-level compile + resetCompilationCache re-emits", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    compile({}, entry, undefined, { quiet: true });
    const stamped = backdate(path.join(dir, "main.js"));
    compile({}, entry, undefined, { quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBe(stamped); // deduped
    fs.rmSync(path.join(dir, MANIFEST_DIR_NAME), { recursive: true, force: true });
    resetCompilationCache();
    compile({}, entry, undefined, { quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped);
  });
});

describe("manifest write path", () => {
  test("compiling records an entry per emitted module with recorded deps", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    createBuildSession().compile({}, { entries: [path.join(dir, "main.agency")], quiet: true });
    const manifest = loadManifest(dir);
    expect(manifest.entries["main.agency"].deps).toEqual(["helper.agency"]);
    expect(manifest.entries["main.agency"].outputPath).toBe("main.js");
    expect(manifest.entries["main.agency"].hasPkgImports).toBe(false);
    expect(manifest.entries["helper.agency"].deps).toEqual([]);
  });

  test("allowTestImports sessions write no manifest", () => {
    const dir = writeTempDir({
      "lib.agency": 'def secret(): string {\n  return "s"\n}\n',
      "main.agency":
        'import test { secret } from "./lib.agency"\n\nnode main() {\n  return secret()\n}\n',
    });
    createBuildSession().compile(
      {},
      {
        entries: [path.join(dir, "main.agency")],
        quiet: true,
        allowTestImports: true,
      },
    );
    expect(fs.existsSync(path.join(dir, MANIFEST_DIR_NAME))).toBe(false);
  });

  test("--ts mode writes no manifest", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    createBuildSession().compile(
      {},
      { entries: [path.join(dir, "main.agency")], quiet: true, ts: true },
    );
    expect(fs.existsSync(path.join(dir, MANIFEST_DIR_NAME))).toBe(false);
  });
});

describe("manifest read path (incremental skip)", () => {
  test("second compile skips: no emit, no parse (fully-clean fast path)", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    const stamped = backdate(path.join(dir, "main.js"));
    parseCacheInternal.clear();
    const before = { ...parseCacheInternal.stats };
    const out = createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(outputOf(out)).toBe(path.join(dir, "main.js"));
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBe(stamped);
    expect(parseCacheInternal.stats.misses).toBe(before.misses);
    expect(parseCacheInternal.stats.hits).toBe(before.hits);
  });

  test("editing a dep recompiles the dependent", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    const stamped = backdate(path.join(dir, "main.js"));
    fs.writeFileSync(path.join(dir, "helper.agency"), HELPER.replace("shared", "changed"));
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped);
  });

  test("deleting a DEP output recompiles the entry", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    fs.unlinkSync(path.join(dir, "helper.js"));
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.existsSync(path.join(dir, "helper.js"))).toBe(true); // re-emitted
  });

  test("a caller-supplied importStrategy is never skip-eligible in either direction", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    const stamped = backdate(path.join(dir, "main.js"));
    createBuildSession().compile(
      {},
      {
        entries: [entry],
        quiet: true,
        importStrategy: new RunStrategy(),
      },
    );
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped);
    fs.rmSync(path.join(dir, MANIFEST_DIR_NAME), { recursive: true, force: true });
    createBuildSession().compile(
      {},
      { entries: [entry], quiet: true, importStrategy: new RunStrategy() },
    );
    const runStamped = backdate(path.join(dir, "main.js"));
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(runStamped);
  });

  test("deleting the output recompiles", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    fs.unlinkSync(path.join(dir, "main.js"));
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.existsSync(path.join(dir, "main.js"))).toBe(true);
  });

  test("freshness force recompiles and rewrites the manifest", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    const stamped = backdate(path.join(dir, "main.js"));
    createBuildSession().compile({}, { entries: [entry], quiet: true, freshness: "force" });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped);
    expect(loadManifest(dir).entries["main.agency"]).toBeDefined();
  });

  test("mixed closure: dirty member recompiles, clean sibling skips emit", () => {
    const dir = writeTempDir({
      "helper.agency": HELPER,
      "a.agency": IMPORTS_HELPER,
      "b.agency": TRIVIAL,
    });
    const entries = [path.join(dir, "a.agency"), path.join(dir, "b.agency")];
    createBuildSession().compile({}, { entries, quiet: true });
    const bStamped = backdate(path.join(dir, "b.js"));
    fs.writeFileSync(path.join(dir, "a.agency"), IMPORTS_HELPER + "\n// touched\n");
    createBuildSession().compile({}, { entries, quiet: true });
    expect(fs.statSync(path.join(dir, "b.js")).mtimeMs).toBe(bStamped);
  });

  test("directory entry: fully-clean directory skips with zero parses", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "a.agency": IMPORTS_HELPER });
    createBuildSession().compile({}, { entries: [dir], quiet: true });
    parseCacheInternal.clear();
    const before = { ...parseCacheInternal.stats };
    createBuildSession().compile({}, { entries: [dir], quiet: true });
    expect(parseCacheInternal.stats.misses).toBe(before.misses);
    expect(parseCacheInternal.stats.hits).toBe(before.hits);
  });
});

describe("review hardening (PR #468)", () => {
  test("serve-style compile (threaded symbolTable, no closure) records NO manifest entry", () => {
    // lib/cli/serve.ts compiles with a top-level symbolTable and no
    // closure; deps are unknowable there, and recording deps: [] would
    // poison the manifest into stale skips that outlive serve.
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const entry = path.join(dir, "main.agency");
    const symbolTable = SymbolTable.build(entry, {});
    createBuildSession().compile({}, { entries: [entry], quiet: true, symbolTable });
    expect(loadManifest(dir).entries["main.agency"]).toBeUndefined();
  });

  test("serve-then-edit-dep-then-plain-compile re-emits (no poisoned skip)", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const entry = path.join(dir, "main.agency");
    const symbolTable = SymbolTable.build(entry, {});
    createBuildSession().compile({}, { entries: [entry], quiet: true, symbolTable });
    fs.writeFileSync(path.join(dir, "helper.agency"), HELPER.replace("shared", "changed"));
    const stamped = backdate(path.join(dir, "main.js"));
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(path.join(dir, "main.js")).mtimeMs).toBeGreaterThan(stamped);
  });

  test("an explicit outputFile always writes, even against a fresh entry", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    const entry = path.join(dir, "main.agency");
    createBuildSession().compile({}, { entries: [entry], quiet: true }); // fresh entry recorded
    const requested = path.join(dir, "custom-out.js");
    const out = createBuildSession().compile(
      {},
      { entries: [entry], quiet: true, outputFile: requested },
    );
    expect(outputOf(out)).toBe(requested);
    expect(fs.existsSync(requested)).toBe(true); // must exist — never a skipped phantom path
  });

  test("fast path returns null for a fresh single-DIRECTORY entry", () => {
    const dir = writeTempDir({ "main.agency": TRIVIAL });
    createBuildSession().compile({}, { entries: [dir], quiet: true });
    const out = createBuildSession().compile({}, { entries: [dir], quiet: true });
    expect(outputOf(out)).toBeNull(); // matches the compile path directory contract
  });
});

// Module ids come from the file's path and the root files above it
// (lib/config/moduleId.ts), never from the folder the compiler runs in.
describe("module ids do not depend on the current folder", () => {
  function project(): { dir: string; entry: string; output: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-moduleid-session-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "agency.json"), "{}");
    fs.writeFileSync(path.join(dir, "src", "main.agency"), TRIVIAL);
    return {
      dir,
      entry: path.join(dir, "src", "main.agency"),
      output: path.join(dir, "src", "main.js"),
    };
  }

  test("a compile from a subfolder writes the same file as one from the root", () => {
    const { dir, entry, output } = project();
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    createBuildSession().compile({}, { entries: [entry], quiet: true, freshness: "force" });
    const fromRoot = fs.readFileSync(output, "utf-8");
    expect(fromRoot).toContain('"src/main.agency"');

    vi.spyOn(process, "cwd").mockReturnValue(path.join(dir, "src"));
    createBuildSession().compile({}, { entries: [entry], quiet: true, freshness: "force" });
    expect(fs.readFileSync(output, "utf-8")).toBe(fromRoot);
  });

  test("a compile from an unrelated folder puts no path outside the project in the output", () => {
    const { entry, output } = project();
    vi.spyOn(process, "cwd").mockReturnValue(os.tmpdir());
    createBuildSession().compile({}, { entries: [entry], quiet: true, freshness: "force" });
    const compiled = fs.readFileSync(output, "utf-8");
    expect(compiled).toContain('"src/main.agency"');
    expect(compiled).not.toContain("../");
    expect(compiled).not.toContain(path.basename(path.dirname(path.dirname(entry))));
  });

  test("a skipped module and a rebuilt one agree, so the skip is correct from any folder", () => {
    const { dir, entry, output } = project();
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    const first = fs.readFileSync(output, "utf-8");
    const stamped = backdate(output);

    vi.spyOn(process, "cwd").mockReturnValue(path.join(dir, "src"));
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(output).mtimeMs).toBe(stamped); // skipped
    createBuildSession().compile({}, { entries: [entry], quiet: true, freshness: "force" });
    expect(fs.readFileSync(output, "utf-8")).toBe(first); // and a rebuild writes the same bytes
  });

  test("an agency.json added in a subfolder rebuilds the modules under it", () => {
    const { dir, entry, output } = project();
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.readFileSync(output, "utf-8")).toContain('"src/main.agency"');
    const stamped = backdate(output);

    fs.writeFileSync(path.join(dir, "src", "agency.json"), "{}");
    createBuildSession().compile({}, { entries: [entry], quiet: true });
    expect(fs.statSync(output).mtimeMs).toBeGreaterThan(stamped);
    const rebuilt = fs.readFileSync(output, "utf-8");
    expect(rebuilt).toContain('"main.agency"');
    expect(rebuilt).not.toContain('"src/main.agency"');
  });
});

describe("symbol tables are built once per run", () => {
  /** A scratch outDir for compiling the real stdlib/ui folder. The output path
   *  of an absolute input nests the whole path under outDir, and the compiler
   *  only creates outDir itself, so the nested folder is made here. */
  function stdlibUiOutDir(): string {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-buildsession-out-"));
    fs.mkdirSync(path.join(outDir, getStdlibDir(), "ui"), { recursive: true });
    return outDir;
  }

  test("a user file builds one table: the closure's", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const builds = vi.spyOn(SymbolTable, "build");
    createBuildSession().compile({}, { entries: [path.join(dir, "main.agency")], quiet: true });
    expect(builds).toHaveBeenCalledTimes(1);
  });

  test("a stdlib folder builds one table for all of its files", () => {
    const outDir = stdlibUiOutDir();
    const uiDir = path.join(getStdlibDir(), "ui");
    const uiFiles = fs.readdirSync(uiDir).filter((f) => f.endsWith(".agency"));
    const builds = vi.spyOn(SymbolTable, "build");
    // `ts: true` resolves freshness to "always": no manifest reads or writes.
    // `outDir` keeps the output out of the stdlib folder.
    createBuildSession().compile({ outDir }, { entries: [uiDir], quiet: true, ts: true });
    expect(builds).toHaveBeenCalledTimes(1);
    expect((builds.mock.calls[0][0] as string[]).length).toBe(uiFiles.length);
  });

  test("compiling against a run table never writes into it", () => {
    const outDir = stdlibUiOutDir();
    const realBuildForRun = SymbolTable.buildForRun.bind(SymbolTable);
    let frozen = 0;
    vi.spyOn(SymbolTable, "buildForRun").mockImplementation((entries, config) => {
      const table = realBuildForRun(entries, config);
      if (table) {
        deepFreezeTable(table);
        frozen++;
      }
      return table;
    });
    // A write into the frozen table throws a TypeError, which fails the compile.
    outputOf(
      createBuildSession().compile(
        { outDir },
        { entries: [path.join(getStdlibDir(), "ui")], quiet: true, ts: true },
      ),
    );
    expect(frozen).toBe(1);
  });
});
