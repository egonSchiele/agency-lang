import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { compileSource, typeCheckSource } from "./compile.js";

describe("compileSource", () => {
  it("records no source file for a program that runs from somewhere else", () => {
    const result = compileSource(
      `export def shout(text: string): string {\n  return text\n}\n`,
      {},
    );
    expect(result.success && result.code).toContain("const __sourceFile = null;");
  });

  it("compiles valid Agency source to JavaScript", () => {
    const source = `node main() { return "hello" }`;
    const result = compileSource(source, {});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.code).toContain("function");
      expect(result.moduleId).toBeTruthy();
    }
  });

  it.each([
    ["eval", `node main() { return eval("1 + 2") }`],
    ["new Function", `node main() { return new Function("return 1") }`],
  ])("refuses %s with the type checker off", (_name, source) => {
    const result = compileSource(source, {});
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errors.join("\n")).toContain("AG4014");
  });

  // #1101: this used to compile, and crash when the program loaded.
  it.each([
    ["a call", "AG6047", 'def tagOf(): string { return "v" }\ndef f() {\n  """V ${tagOf()}"""\n}'],
    ["a parameter", "AG6002", 'const max = 1\ndef f(max: string) {\n  """V ${max}"""\n}'],
  ])("refuses %s in a docstring with the type checker off", (_name, code, source) => {
    const result = compileSource(`${source}\nnode main() { return 1 }\n`, {});
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errors.join("\n")).toContain(code);
  });

  // Each would be what the code the compiler writes calls: every guard, or
  // every tool another agent calls. The type checker reports it too, but
  // its errors stop a compile only under --strict.
  it.each([
    ["a def named _invokeOffered", `def _invokeOffered(tool: any, args: any): any { return 1 }`],
    ["a def named _guard", `def _guard(x: any): any { return 1 }`],
    ["a global named _invokeOffered", `let _invokeOffered = 1`],
  ])("refuses %s with the type checker off", (_name, source) => {
    const result = compileSource(`${source}\nnode main() { return 1 }\n`, {});
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errors.join("\n")).toContain("AG4002");
  });

  describe("sourcePath — resolving relative imports", () => {
    const HELPERS = `export def helper(x: string): string {\n  """h"""\n  return x\n}\n`;
    const MAIN = `import { helper } from "./helpers.agency"\n\nexport node main(x: string) {\n  return helper(x)\n}\n`;

    it("resolves a relative .agency import when sourcePath is given", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compile-sourcepath-"));
      try {
        fs.writeFileSync(path.join(dir, "helpers.agency"), HELPERS);
        const mainPath = path.join(dir, "main.agency");
        fs.writeFileSync(mainPath, MAIN);

        const result = compileSource(MAIN, { sourcePath: mainPath });
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.code).toContain('from "./helpers.js"');
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("finds a pkg:: package from sourcePath, not from the temp output path", () => {
      // The deploy pre-flight compiles a file on disk this way. Package
      // lookup must start from that file, because the generated code is
      // written under the OS temp directory, where no node_modules exists.
      const mainPath = path.resolve(__dirname, "..", "..", "tests", "pkg-imports", "main.agency");
      const result = compileSource(fs.readFileSync(mainPath, "utf-8"), { sourcePath: mainPath });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.code).toContain('from "test-agency-pkg/index.js"');
      }
    });

    it("cannot resolve the relative import without sourcePath (single-file compile)", () => {
      const result = compileSource(MAIN, {});
      expect(result.success).toBe(false);
    });

    it("treats the on-disk file as authoritative when source and disk disagree", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compile-sourcepath-"));
      try {
        const onDisk = `export node main(): string {\n  return "from-disk"\n}\n`;
        const mainPath = path.join(dir, "main.agency");
        fs.writeFileSync(mainPath, onDisk);

        // Pass a DIFFERENT source string; the file at sourcePath must win.
        const stale = `export node main(): string {\n  return "from-arg"\n}\n`;
        const result = compileSource(stale, { sourcePath: mainPath });
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.code).toContain("from-disk");
          expect(result.code).not.toContain("from-arg");
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("returns errors for invalid syntax", () => {
    const source = `node main( { return "hello" }`;
    const result = compileSource(source, {});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("returns errors for type check failures when typeCheck is enabled", () => {
    const source = `
def foo(x: number): string { return x }
node main() { return foo(42) }
`;
    const result = compileSource(source, { typechecker: { enabled: true } });
    expect(result.success).toBe(false);
  });

  it("rejects compilation when a raise payload violates an effect declaration", () => {
    // End-to-end: the typed-effect-declarations feature is only useful if a
    // bad payload actually *blocks* compilation, not just produces a
    // typechecker diagnostic that gets ignored. This covers the wiring
    // from \`checkEffectPayloads\` → \`ctx.errors\` → compile failure.
    const source = `
effect app::read { dir: string }
node main() { raise app::read("m", { dir: 5 }) }
`;
    const result = compileSource(source, { typechecker: { enabled: true } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.errors.some((e) => /Effect 'app::read' data field 'dir' has the wrong type/.test(e)),
      ).toBe(true);
    }
  });

  it("compiles cleanly when a raise payload matches its effect declaration", () => {
    // Companion to the previous test — proves the typecheck wiring isn't
    // simply broken-on (rejecting everything).
    const source = `
effect app::read { dir: string }
node main() { raise app::read("m", { dir: "/tmp" }) }
`;
    const result = compileSource(source, { typechecker: { enabled: true } });
    expect(result.success).toBe(true);
  });

  it("rejects local relative imports when imports policy is stdlib-only", () => {
    const source = `
import { foo } from "./bar.agency"
node main() { return foo() }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("not allowed");
      expect(result.errors[0]).toContain("'./bar.agency'");
    }
  });

  it("rejects absolute-path .agency imports when imports policy is stdlib-only", () => {
    const source = `
import { foo } from "/abs/path/bar.agency"
node main() { return foo() }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("not allowed");
      expect(result.errors[0]).toContain("'/abs/path/bar.agency'");
    }
  });

  it("allows stdlib imports with stdlib-only imports policy", () => {
    const source = `
import { exists } from "std::shell"
node main() { return exists("/tmp") }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(true);
  });

  // --- Coverage for the previously-undetected hole: getImports() filters
  // out non-agency imports, which let raw npm/Node modules sail past the
  // restriction. compileSource now uses getAllImports() instead.
  it("rejects raw npm/Node module imports when imports policy is stdlib-only", () => {
    const source = `
import * as fs from "fs"
node main() { return "hi" }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("not allowed");
      expect(result.errors[0]).toContain("'fs'");
    }
  });

  it("rejects child_process imports when imports policy is stdlib-only", () => {
    const source = `
import { execSync } from "child_process"
node main() { return "hi" }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("'child_process'");
    }
  });

  it("rejects pkg:: imports when imports policy is stdlib-only", () => {
    const source = `
import { foo } from "pkg::some-package"
node main() { return foo() }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("not allowed");
      expect(result.errors[0]).toContain("'pkg::some-package'");
    }
  });

  // Negative control: without imports policy, raw npm/Node imports must
  // be allowed. This proves the rejection in the tests above is gated by
  // the flag, not happening unconditionally.
  it("allows raw npm/Node module imports when imports policy is unset", () => {
    const source = `
import * as fs from "fs"
node main() { return "hi" }
`;
    const result = compileSource(source, {});
    expect(result.success).toBe(true);
  });

  it("rejects 'import nodes' (importNodeStatement) when imports policy is stdlib-only", () => {
    const source = `
import nodes { helper } from "./helpers.agency"
node main() { return "hi" }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("not allowed");
      expect(result.errors[0]).toContain("helpers.agency");
    }
  });
});

describe("compileSource imports policy (Task 8)", () => {
  it("imports: { allowKinds: ['stdlib'] } matches legacy behavior", () => {
    const source = `
import { foo } from "./bar.agency"
node main() { return foo() }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("not allowed");
      expect(result.errors[0]).toContain("'./bar.agency'");
    }
  });

  it("imports policy reports EVERY violation, not just the first", () => {
    const source = `
import { foo } from "./bar.agency"
import * as fs from "fs"
import { x } from "pkg::y"
node main() { return foo() }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.length).toBe(3);
      const all = result.errors.join("\n");
      expect(all).toContain("'./bar.agency'");
      expect(all).toContain("'fs'");
      expect(all).toContain("'pkg::y'");
    }
  });

  it("allows pkg:: imports when included in allowKinds", () => {
    const source = `
import { x } from "pkg::y"
node main() { return 1 }
`;
    const result = compileSource(source, {
      imports: { allowKinds: ["stdlib", "pkg"] },
    });
    // Should pass the import check; further compilation may still fail on
    // missing pkg, but we expect the failure to NOT be about the import
    // policy itself.
    if (!result.success) {
      // Make sure the failure (if any) is not the policy rejecting the pkg.
      for (const err of result.errors) {
        expect(err).not.toMatch(/'pkg::y' is not allowed/);
      }
    }
  });
});

describe("compileSource test-only imports", () => {
  // Regression guard for the sandbox trust boundary, added while green:
  // compileSource must never honor `import test` (it compiles agent-authored
  // source for the run() subprocess sandbox). `littlesisFetch` is a REAL
  // non-exported stdlib symbol, so if the privilege ever leaks, compilation
  // would SUCCEED and the success assertion below fails unambiguously.
  it("rejects import test under compileSource (subprocess sandbox never gets test-mode privilege)", () => {
    const source = `
import test { littlesisFetch } from "std::data/people/littlesis"
node main() { return 1 }
`;
    const result = compileSource(source, { imports: { allowKinds: ["stdlib"] } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]).toContain("only allowed under the test harness");
    }
  });

  // typeCheckSource is agent-reachable via std::agency typecheck, so it must
  // agree with execution: import test code that run() rejects must not
  // typecheck as valid. (The LSP allows it independently for editor DX.)
  it("rejects import test under typeCheckSource (agent-reachable typecheck agrees with execution)", () => {
    const source = `
import test { littlesisFetch } from "std::data/people/littlesis"
node main() { return 1 }
`;
    expect(() => typeCheckSource(source)).toThrow(/only allowed under the test harness/);
  });
});
