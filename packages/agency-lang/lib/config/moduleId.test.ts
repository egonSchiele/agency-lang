import { afterEach, describe, expect, test } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  moduleIdFor,
  moduleRootFor,
  sourcePathForModuleId,
  type ModuleRootCache,
} from "./moduleId.js";

// The system temp folder, because a home folder can hold a stray
// package.json, which would become the root of every folder made here.
const made: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-moduleid-"));
  made.push(dir);
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(dir, ...name.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("moduleIdFor", () => {
  test("a file below an agency.json gets its path from that folder", () => {
    const dir = tree({ "agency.json": "{}", "src/main.agency": "" });
    expect(moduleIdFor(path.join(dir, "src", "main.agency"))).toBe("src/main.agency");
  });

  test("a file below a package.json and no agency.json gets its path from the package.json folder", () => {
    const dir = tree({ "package.json": "{}", "lib/util.agency": "" });
    expect(moduleIdFor(path.join(dir, "lib", "util.agency"))).toBe("lib/util.agency");
  });

  test("the nearest root file wins: a package folder below an unrelated agency.json", () => {
    // The worktree case. A package built below a folder that happens to
    // have an agency.json must not get that folder's path in its ids.
    const dir = tree({
      "agency.json": "{}",
      "worktrees/task/packages/kokoro/package.json": "{}",
      "worktrees/task/packages/kokoro/index.agency": "",
    });
    const file = path.join(dir, "worktrees", "task", "packages", "kokoro", "index.agency");
    expect(moduleIdFor(file)).toBe("index.agency");
  });

  test("a nested agency.json wins over one further up", () => {
    const dir = tree({
      "agency.json": "{}",
      "tests/one/agency.json": "{}",
      "tests/one/agent.agency": "",
    });
    expect(moduleIdFor(path.join(dir, "tests", "one", "agent.agency"))).toBe("agent.agency");
  });

  test("an agency.local.json alone marks a root", () => {
    const dir = tree({ "agency.local.json": "{}", "src/main.agency": "" });
    expect(moduleIdFor(path.join(dir, "src", "main.agency"))).toBe("src/main.agency");
  });

  test("a file with no root file above it gets its file name", () => {
    const dir = tree({ "a.agency": "", "lib/b.agency": "" });
    expect(moduleIdFor(path.join(dir, "a.agency"))).toBe("a.agency");
    expect(moduleIdFor(path.join(dir, "lib", "b.agency"))).toBe("b.agency");
    expect(moduleRootFor(path.join(dir, "lib", "b.agency"))).toBe(path.join(dir, "lib"));
  });

  test("the id is written with / and never starts with ..", () => {
    const dir = tree({ "package.json": "{}", "a/b/c.agency": "" });
    const id = moduleIdFor(path.join(dir, "a", "b", "c.agency"));
    expect(id).toBe("a/b/c.agency");
    expect(id).not.toContain("\\");
  });

  test("a shared cache answers a second lookup without reading the file system", () => {
    const dir = tree({ "agency.json": "{}", "src/a.agency": "", "src/b.agency": "" });
    const cache: ModuleRootCache = {};
    expect(moduleIdFor(path.join(dir, "src", "a.agency"), cache)).toBe("src/a.agency");
    fs.unlinkSync(path.join(dir, "agency.json"));
    // The cached root, although its root file is gone.
    expect(moduleIdFor(path.join(dir, "src", "b.agency"), cache)).toBe("src/b.agency");
    // A new cache reads the file system again.
    expect(moduleIdFor(path.join(dir, "src", "b.agency"), {})).toBe("b.agency");
  });

  test("a cache remembers a folder with no root, without giving it to a deeper folder", () => {
    const dir = tree({ "a.agency": "", "lib/b.agency": "" });
    const cache: ModuleRootCache = {};
    expect(moduleIdFor(path.join(dir, "a.agency"), cache)).toBe("a.agency");
    expect(moduleIdFor(path.join(dir, "lib", "b.agency"), cache)).toBe("b.agency");
  });
});

describe("sourcePathForModuleId", () => {
  test("is the inverse of moduleIdFor for a module under the program's root", () => {
    const dir = tree({ "agency.json": "{}", "src/main.agency": "", "src/lib/util.agency": "" });
    const util = path.join(dir, "src", "lib", "util.agency");
    const program = path.join(dir, "src", "main.agency");
    expect(sourcePathForModuleId(moduleIdFor(util), program)).toBe(util);
  });

  test("a compiled file beside the source gives the same root", () => {
    const dir = tree({ "package.json": "{}", "src/main.agency": "", "src/main.js": "" });
    expect(sourcePathForModuleId("src/main.agency", path.join(dir, "src", "main.js"))).toBe(
      path.join(dir, "src", "main.agency"),
    );
  });
});
