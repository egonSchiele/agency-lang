import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "path";
import fs from "fs";
import { pathToFileURL } from "url";
import { compile } from "../compiler/defaultSession.js";

// Loads a compiled file whose docstrings interpolate a constant, and reads
// the tool descriptions. Loading must run none of the file's top-level code.
//
// We invoke the in-process `compile()` from `lib/cli/commands.ts`
// rather than shelling out to `./dist/scripts/agency.js`, so the test
// always exercises the current source rather than a stale build.
// The compiled `.js` is written next to the `.agency` fixture because
// the generated module imports from `agency-lang/...` and so must sit
// inside the workspace's `node_modules` reach. All `.js` files in the
// repo are gitignored, but we still clean up the artifact in afterAll.
describe("doc string interpolation in a loaded module", () => {
  const repoRoot = path.resolve(__dirname, "../..");
  const agencyFile = path.join(repoRoot, "tests/agency/docstring-interpolation.agency");
  const jsFile = agencyFile.replace(/\.agency$/, ".js");

  beforeAll(() => {
    compile({}, agencyFile);
  });

  afterAll(() => {
    fs.rmSync(jsFile, { force: true });
  });

  it("has no code that runs top-level statements while the file loads", () => {
    const compiled = fs.readFileSync(jsFile, "utf-8");
    expect(compiled).not.toContain("InBootstrapFrame(__globalCtx");
  });

  it.each([
    ["versionedGreet", "Greets someone. Tool version: 2.0."],
    ["guardedGreet", "Greets under a guard. Tool version: 2.0."],
    ["hostGreet", "Greets through the host. Tool version: 2.0."],
  ])("describes %s with the constant's text", async (name, description) => {
    // pathToFileURL so this works on Windows as well.
    const mod = await import(pathToFileURL(jsFile).href);
    const tools = Object.values(mod.__toolRegistry as Record<string, any>);
    const tool = tools.find((entry) => entry?.name === name);
    expect(tool.toolDefinition.description).toBe(description);
  });
});
