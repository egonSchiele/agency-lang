import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { SymbolTable } from "../symbolTable.js";
import { spliceWarnings, uniqueInterruptEffects } from "./policy.js";
import { makeAgencyTempDir } from "../utils/agencyTempDir.js";
import { safeDeleteDirectory } from "../utils.js";

let dir: string;
beforeEach(() => {
  dir = makeAgencyTempDir("policycross");
});
afterEach(() => {
  safeDeleteDirectory(dir, false);
});

describe("agency policy gen across a file boundary", () => {
  it("lists an effect reached through an imported helper", () => {
    // policyGen writes files and calls process.exit, so this drives the
    // function that decides what goes in the policy rather than the command.
    // An empty list is what makes it print "No policy needed" and write
    // nothing, which is what this program used to do.
    fs.writeFileSync(
      path.join(dir, "helper.agency"),
      `export def h(): string {\n  return read("data.txt")\n}\n`,
      "utf-8",
    );
    const main = path.join(dir, "main.agency");
    fs.writeFileSync(
      main,
      `import { h } from "./helper.agency"\nnode main() {\n  const x = h()\n}\n`,
      "utf-8",
    );

    const table = SymbolTable.build(main, {});
    // Passing an empty type-checker map on purpose: it proves the symbol
    // table's list alone is now sufficient, which is the whole change.
    const effects = uniqueInterruptEffects(table.getFile(path.resolve(main)), {});
    expect(effects).toEqual(["std::read"]);
  });
});

describe("agency policy gen on a program with a splice", () => {
  const GENERATOR = `export def makeGreet(): number {\n  return 1\n}\n`;
  const SPLICED = `import { makeGreet } from "./gen.agency"\n\n$( makeGreet() )\n\nexport def f(): number {\n  return 1\n}\n`;

  it("warns that the policy may be short, for a splice in an imported file", () => {
    // The command does not run generators, so whatever the generated code
    // raises is missing from the policy. Saying nothing reads as "complete".
    fs.writeFileSync(path.join(dir, "gen.agency"), GENERATOR, "utf-8");
    fs.writeFileSync(path.join(dir, "tools.agency"), SPLICED, "utf-8");
    const main = path.join(dir, "main.agency");
    fs.writeFileSync(
      main,
      `import { f } from "./tools.agency"\nnode main() {\n  const x = f()\n}\n`,
      "utf-8",
    );

    const lines = spliceWarnings(SymbolTable.build(main, {}).filePaths(), {});
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("tools.agency:3:1");
    expect(lines[0]).toContain("AG8016");
    expect(lines[1]).toContain("the policy may be missing");
  });

  it("says nothing for a program with no splice", () => {
    const main = path.join(dir, "main.agency");
    fs.writeFileSync(main, `node main() {\n  print("hi")\n}\n`, "utf-8");
    expect(spliceWarnings(SymbolTable.build(main, {}).filePaths(), {})).toEqual([]);
  });
});
