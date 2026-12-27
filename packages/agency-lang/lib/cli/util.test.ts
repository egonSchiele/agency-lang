import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { executeJudgeAsync, jsonOrString, nodeCallScript, runAgencyNode } from "./util.js";
import { safeDeleteDirectoryWithin } from "../utils.js";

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
      args: [],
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
        args: [],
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
      args: [],
      scratchDir: dir,
      quietCompile: true,
      preferCompiled: true,
      rootCarriers: { agencyOnly: true },
    });
    await expect(run).rejects.toThrow(/not Agency source/);
  });
});

describe("nodeCallScript", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-call-script-"));
  });
  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), dir);
  });

  it("holds every value inside a string literal", () => {
    const hostile = '"); throw new Error("ran"); ("\n`${1}`';
    const compiled = path.join(dir, 'a"?#%41.js');
    fs.writeFileSync(compiled, "");
    const call = {
      nodeName: hostile,
      args: [hostile],
      ignoreScriptedApprovals: true,
      resultsFile: hostile,
    };
    const lines = nodeCallScript(compiled, call).trimEnd().split("\n");

    expect(lines).toHaveLength(4);
    const program = /^import \* as program from (".*");$/.exec(lines[0]);
    expect(fileURLToPath(JSON.parse(program![1]))).toBe(fs.realpathSync(compiled));
    expect(lines[1]).toMatch(/^import \{ runNodeCall \} from "file:[^"]*nodeCall\.js";$/);
    const json = /^runNodeCall\(program, JSON\.parse\((".*")\)\);$/.exec(lines[3]);
    expect(JSON.parse(JSON.parse(json![1]))).toEqual(call);
  });
});

describe("executeJudgeAsync", () => {
  it("runs the judge when the tested file's name holds JavaScript", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-name-"));
    const mocks = process.env.AGENCY_LLM_MOCKS;
    process.env.AGENCY_LLM_MOCKS = JSON.stringify([{ return: { score: 90, reasoning: "ok" } }]);
    try {
      // Pasted into `writeFileSync("<name>.judge_evaluate.json", …)`, this
      // name would close the string and write a file called x.
      const { score } = await executeJudgeAsync(path.join(dir, 'x","");("'), {
        actualOutput: "a",
        expectedOutput: "b",
        judgePrompt: "c",
      });
      expect(score).toBe(90);
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      if (mocks === undefined) delete process.env.AGENCY_LLM_MOCKS;
      else process.env.AGENCY_LLM_MOCKS = mocks;
      safeDeleteDirectoryWithin(os.tmpdir(), dir);
    }
  });
});

describe("executeJudgeAsync beside a planted symlink", () => {
  it.each(["x.judge_evaluate.js", "x.judge_evaluate.json"])(
    "refuses to write through a symlink named %s, and leaves the link",
    async (linkName) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "judge-link-"));
      try {
        const target = path.join(dir, "kept.txt");
        fs.writeFileSync(target, "KEEP ME");
        const folder = path.join(dir, "program");
        fs.mkdirSync(folder);
        const link = path.join(folder, linkName);
        fs.symlinkSync(target, link);
        const judged = executeJudgeAsync(path.join(folder, "x"), {
          actualOutput: "a",
          expectedOutput: "b",
          judgePrompt: "c",
        });
        await expect(judged).rejects.toThrow(/is a symlink/);
        expect(fs.readFileSync(target, "utf-8")).toBe("KEEP ME");
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      } finally {
        safeDeleteDirectoryWithin(os.tmpdir(), dir);
      }
    },
  );
});

describe("jsonOrString", () => {
  it("reads JSON, and keeps anything else as text", () => {
    expect(["10", "[1]", '"10"', "hello there"].map(jsonOrString)).toEqual([
      10,
      [1],
      "10",
      "hello there",
    ]);
  });
});
