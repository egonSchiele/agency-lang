import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { safeDeleteDirectory } from "../utils.js";
import { compileSource } from "./compile.js";
import { typeCheckSource } from "./typecheck.js";
import type { AgencyConfig } from "@/config/config.js";

/**
 * Type checking source refuses splices, with nothing asked for in the config.
 *
 * This pipeline hands the checker a real on-disk path so relative imports
 * resolve, and that is also what would let a splice find its generator and
 * run it. The generator below works, so a check that ran it would come back
 * clean instead of throwing.
 */
let dir: string;

beforeEach(() => {
  dir = path.join(process.cwd(), ".agency-tmp", `tc-refuse-${nanoid()}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "gen.agency"),
    `import { Code } from "std::agency"\n\nexport def makeGreet(): Code {\n  return [|\n    type Greeting = string\n\n    def greet(): Greeting {\n      return "hi"\n    }\n  |]\n}\n`,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "host.agency"),
    `import { makeGreet } from "./gen.agency"\n\n$( makeGreet() )\n\nnode main() {\n  const g: Greeting = greet()\n  print(g)\n}\n`,
    "utf-8",
  );
});

afterEach(() => {
  safeDeleteDirectory(dir, false);
});

function check(file: string, config: AgencyConfig = {}) {
  const target = path.join(dir, file);
  const source = fs.readFileSync(target, "utf-8");
  return typeCheckSource(source, target, config);
}

describe("type checking a file with a splice", () => {
  // A refusal is not a diagnostic in the report: continuing would answer as
  // though the file had no splice, reporting every generated name as
  // undefined. It throws, joining this pipeline's rule that a throw means
  // "could not check this".
  it("refuses and names the generator", () => {
    expect(() => check("host.agency")).toThrow(/AG8016.*makeGreet/);
  });

  it("refuses even when the config sets refuseSplices to false", () => {
    // The config can come from a cloned repository, which must not be able
    // to run its own generator.
    expect(() => check("host.agency", { refuseSplices: false })).toThrow(/AG8016/);
  });

  it("names source that has no path as the entry source", () => {
    // Such source is checked at a made-up path. The reader never chose that
    // file's name, so the message must not show it.
    const source = fs.readFileSync(path.join(dir, "host.agency"), "utf-8");
    expect(() => typeCheckSource(source)).toThrow(/AG8016: `<entry source>` contains a splice/);
  });

  it("costs a splice-free file nothing", () => {
    fs.writeFileSync(path.join(dir, "plain.agency"), `node main() {\n  print("hi")\n}\n`, "utf-8");
    expect(check("plain.agency").errors).toHaveLength(0);
  });
});

describe("compiling a file with a splice", () => {
  // The other caller of prepareProgram's splice step. A build has to run
  // generators, and tests/agency/splices does not cover this path: those
  // programs compile through BuildSession.
  it("still runs the generator", () => {
    const target = path.join(dir, "host.agency");
    const source = fs.readFileSync(target, "utf-8");
    const result = compileSource(source, { sourcePath: target });
    expect(result.success).toBe(true);
  }, 60_000);

  it("refuses when the config asks it to", () => {
    const target = path.join(dir, "host.agency");
    const source = fs.readFileSync(target, "utf-8");
    const result = compileSource(source, { sourcePath: target, refuseSplices: true });
    expect(result.success).toBe(false);
  });
});
