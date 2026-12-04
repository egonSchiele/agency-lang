import { afterEach, describe, expect, test } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { buildCompiledClosure, CompileClosureError } from "./compileClosure.js";
import { findDuplicateModuleId } from "./duplicateModuleIds.js";

const UTIL = (value: number): string =>
  `export def value${value}(): number {\n  return ${value}\n}\n`;
const MAIN = (first: string, second: string): string =>
  `import { value1 } from "${first}"\nimport { value2 } from "${second}"\n` +
  "node main() {\n  return value1() + value2()\n}\n";

const made: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-dupid-"));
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

function closureError(entry: string | string[]): string {
  try {
    buildCompiledClosure(entry, {});
  } catch (e) {
    if (e instanceof CompileClosureError) return e.message;
    throw e;
  }
  return "";
}

describe("two modules with the same id", () => {
  test("two loose files with the same name are refused, naming the folder that holds both", () => {
    const dir = tree({
      "main.agency": MAIN("./tools/util.agency", "./agents/util.agency"),
      "tools/util.agency": UTIL(1),
      "agents/util.agency": UTIL(2),
    });
    const message = closureError(path.join(dir, "main.agency"));
    expect(message).toContain('Two modules have the id "util.agency"');
    expect(message).toContain(path.join(dir, "tools", "util.agency"));
    expect(message).toContain(path.join(dir, "agents", "util.agency"));
    expect(message).toContain(`Add an agency.json to ${dir}, the folder that holds both.`);
  });

  test("after adding that agency.json, the same program compiles", () => {
    const dir = tree({
      "agency.json": "{}",
      "main.agency": MAIN("./tools/util.agency", "./agents/util.agency"),
      "tools/util.agency": UTIL(1),
      "agents/util.agency": UTIL(2),
    });
    expect(closureError(path.join(dir, "main.agency"))).toBe("");
  });

  test("two files under separate roots are refused, and the fix is a rename", () => {
    const dir = tree({
      "agency.json": "{}",
      "main.agency": MAIN("./packages/a/index.agency", "./packages/b/index.agency"),
      "packages/a/package.json": "{}",
      "packages/a/index.agency": UTIL(1),
      "packages/b/package.json": "{}",
      "packages/b/index.agency": UTIL(2),
    });
    const message = closureError(path.join(dir, "main.agency"));
    expect(message).toContain('Two modules have the id "index.agency"');
    expect(message).toContain(`(root: ${path.join(dir, "packages", "a")})`);
    expect(message).toContain("Rename one of the files.");
    expect(message).not.toContain("Add an agency.json");
  });

  test("a loose file beside a rooted one cannot be fixed by a root file, so the fix is a rename", () => {
    // An agency.json in the shared folder would leave util.agency's id as
    // it is, since the file sits directly in that folder.
    const dir = tree({
      "util.agency": UTIL(1),
      "main.agency": MAIN("./util.agency", "./pkg/util.agency"),
      "pkg/package.json": "{}",
      "pkg/util.agency": UTIL(2),
    });
    const message = closureError(path.join(dir, "main.agency"));
    expect(message).toContain("Rename one of the files.");
  });

  test("two programs compiled together may each have a file with the same id", () => {
    // A compile of a whole directory holds many programs. Only files that
    // one module reaches load into one program.
    const dir = tree({
      "one/agency.json": "{}",
      "one/agent.agency": "node main() {\n  return 1\n}\n",
      "two/agency.json": "{}",
      "two/agent.agency": "node main() {\n  return 2\n}\n",
    });
    const entries = [path.join(dir, "one", "agent.agency"), path.join(dir, "two", "agent.agency")];
    expect(closureError(entries)).toBe("");
  });
});

describe("findDuplicateModuleId", () => {
  test("null when every id is different", () => {
    const dir = tree({ "package.json": "{}", "a.agency": "", "lib/a.agency": "" });
    const a = path.join(dir, "a.agency");
    const libA = path.join(dir, "lib", "a.agency");
    expect(findDuplicateModuleId({ [a]: [libA], [libA]: [] })).toBeNull();
  });

  test("finds a pair that is reached only through another module", () => {
    const dir = tree({ "main.agency": "", "mid.agency": "", "x/u.agency": "", "y/u.agency": "" });
    const main = path.join(dir, "main.agency");
    const mid = path.join(dir, "mid.agency");
    const xu = path.join(dir, "x", "u.agency");
    const yu = path.join(dir, "y", "u.agency");
    const found = findDuplicateModuleId({ [main]: [mid, xu], [mid]: [yu], [xu]: [], [yu]: [] });
    expect(found?.id).toBe("u.agency");
    expect([...(found?.files ?? [])].sort()).toEqual([xu, yu].sort());
  });
});
