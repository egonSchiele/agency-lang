import * as fs from "fs";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runAgencyNode } from "./util.js";

// Agency files must run from inside the package tree so the compiled module can
// resolve the `agency-lang` runtime (see CLAUDE.md: cannot run agents from /tmp).
describe("runAgencyNode", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(process.cwd(), "run-node-test-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runs a node and returns its value as data, with no test-LLM env required", async () => {
    const agent = path.join(dir, "const.agency");
    fs.writeFileSync(agent, "node main() {\n  return 42\n}\n");
    const { data } = await runAgencyNode({
      config: {},
      agencyFile: agent,
      nodeName: "main",
      hasArgs: false,
      argsString: "",
      scratchDir: dir,
      quietCompile: true,
    });
    expect(data).toBe(42);
  });

  it.each(["linked.evaluate.js", "linked.evaluate.json"])(
    "refuses to write through a symlink named %s, and leaves the link",
    async (linkName) => {
      const program = path.join(dir, "program");
      const outside = path.join(dir, "outside");
      fs.mkdirSync(program);
      fs.mkdirSync(outside);
      const target = path.join(outside, "kept.txt");
      fs.writeFileSync(target, "KEEP ME");
      const agencyFile = path.join(program, "linked.agency");
      fs.writeFileSync(agencyFile, "node main() {\n  return 42\n}\n");
      const link = path.join(program, linkName);
      fs.symlinkSync(target, link);
      const run = runAgencyNode({
        config: {},
        agencyFile,
        nodeName: "main",
        hasArgs: false,
        argsString: "",
        quietCompile: true,
      });
      await expect(run).rejects.toThrow(/is a symlink/);
      expect(fs.readFileSync(target, "utf-8")).toBe("KEEP ME");
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    },
  );

  // A test run compiles the file before its cases start, and an earlier case
  // can delete the result. Running one is covered from the command line in
  // tests/agency-js/test-cli-agency-only, because the flag's resolver needs the
  // built package.
  it("compiles through the validator under --agency-only when there is no compiled file", async () => {
    fs.writeFileSync(path.join(dir, "helper.mjs"), "export function helped() { return 1 }\n");
    const agent = path.join(dir, "imports.agency");
    fs.writeFileSync(
      agent,
      'import { helped } from "./helper.mjs"\nnode main() {\n  return helped()\n}\n',
    );
    const run = runAgencyNode({
      config: {},
      agencyFile: agent,
      nodeName: "main",
      hasArgs: false,
      argsString: "",
      scratchDir: dir,
      quietCompile: true,
      preferCompiled: true,
      rootCarriers: { agencyOnly: true },
    });
    await expect(run).rejects.toThrow(/not Agency source/);
  });
});
