import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "child_process";
import { promisify } from "util";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import path from "path";
import { makeAgencyTempDir } from "../../utils/agencyTempDir.js";

const execFileAsync = promisify(execFile);

// End-to-end: run the BUILT CLI in a small project. Mirrors
// budgetRun.spawn.test.ts's harness.
const CLI = path.resolve("dist/scripts/agency.js");
const FIXTURES = path.resolve("tests/agency/workflow/fixtures/tools");

const addOne = (listId: string) => ({
  workflow: {
    format: 1,
    name: "addOne",
    description: "Find the weekly list and add soup to it.",
    inputs: "{ noteTitle: string }",
    steps: [
      {
        id: "note",
        kind: "tool",
        module: "./tools/notes.agency",
        tool: "searchNotes",
        args: { query: { $ref: "inputs.noteTitle" } },
      },
      {
        id: "list",
        kind: "tool",
        module: "./tools/lists.agency",
        tool: "findLists",
        args: { query: "weekly" },
      },
      {
        id: "add",
        kind: "tool",
        module: "./tools/lists.agency",
        tool: "addListItems",
        args: { listId: { $ref: listId }, items: ["soup"], section: "Meals" },
      },
    ],
  },
});

async function runCli(dir: string, args: string[], env: Record<string, string> = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, "workflow", ...args], {
      cwd: dir,
      timeout: 120_000,
      env: { ...process.env, ...env },
    });
    return { stdout, stderr, code: 0 };
  } catch (e: any) {
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code ?? 1 };
  }
}

// Requires the built CLI; skip in a clean checkout (CI runs make first).
describe.skipIf(!existsSync(CLI))("agency workflow (end-to-end)", () => {
  let project: string;

  beforeAll(() => {
    // Inside the package, so the driver's compiled imports of agency-lang
    // resolve, as they do in a project that has agency-lang installed.
    project = makeAgencyTempDir("wf-spawn");
    mkdirSync(path.join(project, "tools"));
    mkdirSync(path.join(project, "workflows"));
    for (const file of ["notes.agency", "lists.agency", "slow.agency"]) {
      cpSync(path.join(FIXTURES, file), path.join(project, "tools", file));
    }
    const save = (name: string, value: unknown) =>
      writeFileSync(
        path.join(project, "workflows", `${name}.json`),
        JSON.stringify(value, null, 2),
      );
    save("addOne", addOne("steps.list[0].id"));
    const broken = addOne("steps.lists[0].id");
    broken.workflow.name = "broken";
    save("broken", broken);
    // The only tool step is inside a case of a match.
    save("nested", {
      workflow: {
        format: 1,
        name: "nested",
        description: "Add soup to a list when the level is urgent.",
        inputs: "{ level: string }",
        steps: [
          {
            id: "route",
            kind: "match",
            on: { $ref: "inputs.level" },
            cases: [
              {
                is: "urgent",
                steps: [
                  {
                    id: "urgentAdd",
                    kind: "tool",
                    module: "./tools/lists.agency",
                    tool: "addListItems",
                    args: { listId: "l1", items: ["soup"], section: "Meals" },
                  },
                ],
              },
            ],
            otherwise: [],
          },
        ],
        result: "done",
      },
    });
    writeFileSync(
      path.join(project, "reject-add.json"),
      JSON.stringify({ "test::lists::add": [{ action: "reject" }] }),
    );
    // Covers test::lists::add, so there is no prompt, but approves only a
    // section the workflow never uses.
    writeFileSync(
      path.join(project, "other-section.json"),
      JSON.stringify({
        "test::lists::add": [{ match: { section: "Other" }, action: "approve" }],
      }),
    );
    // A model step, then a two-second tool, for the cost budget.
    save("costly", {
      workflow: {
        format: 1,
        name: "costly",
        description: "Ask a model, then echo the reply slowly.",
        inputs: "{ text: string }",
        steps: [
          { id: "ask", kind: "llm", prompt: "Say something.", context: [], output: "string" },
          {
            id: "slow",
            kind: "tool",
            module: "./tools/slow.agency",
            tool: "slowEcho",
            args: { text: { $ref: "steps.ask" } },
          },
        ],
      },
    });
  });

  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
  });

  /** No command leaves its driver's folder behind. */
  const noDriverLeft = () => {
    const tmp = path.join(project, ".agency-tmp");
    const left = existsSync(tmp)
      ? readdirSync(tmp).filter((name) => name.startsWith("workflow-"))
      : [];
    expect(left).toEqual([]);
  };

  it("tools prints a local module's signatures and effects", async () => {
    const r = await runCli(project, ["tools", "./tools/lists.agency"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "addListItems(listId: string, items: string[], section: string): Result<string>",
    );
    expect(r.stdout).toContain("raises test::lists::add");
    noDriverLeft();
  });

  it("tools prints a standard module's catalog as JSON", async () => {
    const r = await runCli(project, ["tools", "std::math", "--json"]);
    expect(r.code).toBe(0);
    const names = JSON.parse(r.stdout).value.map((entry: { name: string }) => entry.name);
    expect(names).toContain("round");
    noDriverLeft();
  });

  it("check prints no problems and what the workflow can raise", async () => {
    const r = await runCli(project, ["check", "addOne"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("workflows/addOne.json: no problems");
    expect(r.stdout).toMatch(/test::lists::add\s+add\s+addListItems/);
    noDriverLeft();
  });

  it("check prints no typechecker warning about the driver when the project turns typechecking on", async () => {
    // Its own project, since an agency.json in the shared one would change
    // every other test.
    const typechecked = makeAgencyTempDir("wf-spawn-tc");
    try {
      mkdirSync(path.join(typechecked, "workflows"));
      writeFileSync(
        path.join(typechecked, "agency.json"),
        JSON.stringify({ typechecker: { enabled: true } }),
      );
      writeFileSync(
        path.join(typechecked, "workflows", "roundIt.json"),
        JSON.stringify({
          workflow: {
            format: 1,
            name: "roundIt",
            description: "Round a number.",
            inputs: "{ n: number }",
            steps: [
              {
                id: "rounded",
                kind: "tool",
                module: "std::math",
                tool: "round",
                args: { num: { $ref: "inputs.n" } },
              },
            ],
          },
        }),
      );
      const r = await runCli(typechecked, ["check", "roundIt"]);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
    } finally {
      rmSync(typechecked, { recursive: true, force: true });
    }
  });

  it("check leaves a compiled .js beside each tool, as agency run does", async () => {
    expect(existsSync(path.join(project, "tools", "lists.js"))).toBe(true);
  });

  it("imports a trusted tool module from its compiled directory, in tools, check, and run", async () => {
    // A host's layout: sources in src/, the build in dist/, and the
    // TypeScript the tool imports only in dist/. Compiled from source, the
    // tool's `./helper.js` would point into src/, where nothing exists.
    const split = makeAgencyTempDir("wf-split");
    try {
      for (const folder of ["src", "dist", "workflows"]) {
        mkdirSync(path.join(split, folder));
      }
      writeFileSync(
        path.join(split, "src", "shout.agency"),
        'import { shout } from "./helper.js"\n\n/** Shout the text. */\nexport def shoutViaJs(text: string): string {\n  return shout(text)\n}\n',
      );
      writeFileSync(
        path.join(split, "dist", "helper.js"),
        "export const shout = (text) => `${text.toUpperCase()}!`;\n",
      );
      writeFileSync(
        path.join(split, "agency.json"),
        JSON.stringify({ sandbox: { trustedModules: [{ source: "src", compiled: "dist" }] } }),
      );
      writeFileSync(
        path.join(split, "workflows", "shoutHi.json"),
        JSON.stringify({
          workflow: {
            format: 1,
            name: "shoutHi",
            description: "Shout the text.",
            inputs: "{ text: string }",
            steps: [
              {
                id: "loud",
                kind: "tool",
                module: "./src/shout.agency",
                tool: "shoutViaJs",
                args: { text: { $ref: "inputs.text" } },
              },
            ],
            result: { $ref: "steps.loud" },
          },
        }),
      );
      // Build as a host does: compile, then move the output into dist/.
      await execFileAsync(process.execPath, [CLI, "compile", "src/shout.agency"], { cwd: split });
      renameSync(path.join(split, "src", "shout.js"), path.join(split, "dist", "shout.js"));

      const tools = await runCli(split, ["tools", "src/shout.agency"]);
      expect(tools.stderr).toBe("");
      expect(tools.code).toBe(0);
      expect(tools.stdout).toContain("shoutViaJs(text: string)");

      const check = await runCli(split, ["check", "shoutHi"]);
      expect(check.stderr).toBe("");
      expect(check.code).toBe(0);

      const run = await runCli(split, [
        "run",
        "shoutHi",
        "--inputs",
        JSON.stringify({ text: "hi" }),
      ]);
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      expect(run.stdout.trim()).toBe("HI!");
    } finally {
      rmSync(split, { recursive: true, force: true });
    }
    // Four starts of the CLI. On CI's runner that is 19 to 23 seconds on a
    // quiet run and past the default 30 on a busy one.
  }, 90_000);

  it("check imports a tool used only inside a case, and lists what that step can raise", async () => {
    const r = await runCli(project, ["check", "nested"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("workflows/nested.json: no problems");
    expect(r.stdout).toMatch(/test::lists::add\s+urgentAdd\s+addListItems/);
    noDriverLeft();
  });

  it("check reports a broken reference on its step and exits 1", async () => {
    const r = await runCli(project, ["check", "workflows/broken.json"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^ {2}step add, args\.listId:/m);
    noDriverLeft();
  });

  it("compile prints the program", async () => {
    const r = await runCli(project, ["compile", "addOne"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('import { addListItems, findLists } from "./tools/lists.agency"');
    noDriverLeft();
  });

  it("list names both saved workflows", async () => {
    const r = await runCli(project, ["list"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("addOne(noteTitle: string)");
    expect(r.stdout).toContain("broken(noteTitle: string)");
    noDriverLeft();
  });

  describe("run", () => {
    const INPUTS = ["--inputs", JSON.stringify({ noteTitle: "Groceries" })];
    const runAddOne = (...flags: string[]) =>
      runCli(project, ["run", "addOne", ...INPUTS, ...flags]);

    it("runs with the step's effect approved, approves the start prompts itself, and writes the child's log events to --log-file", async () => {
      const log = path.join(project, "run.jsonl");
      const r = await runAddOne("--approve", "test::lists::add", "--log-file", log);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("added 1 items to l1/Meals");
      // The child's own run starts at the workflow's main node.
      expect(readFileSync(log, "utf-8")).toContain('"entryNode":"main"');
      noDriverLeft();
    });

    it("runs nothing without a terminal when the policy does not cover an effect", async () => {
      const r = await runAddOne();
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/test::lists::add\s+add\s+addListItems/);
      expect(r.stderr).toContain("Run this in a terminal to approve them");
      expect(r.stdout).toBe("");
      noDriverLeft();
    });

    it("lets the person's rejection of a start prompt win", async () => {
      const log = path.join(project, "rejected-start.jsonl");
      const r = await runAddOne(
        "--approve",
        "test::lists::add",
        "--reject",
        "std::workflow::run",
        "--log-file",
        log,
      );
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).not.toContain("added");
      // The log records each handler's answer; std::workflow::run was rejected.
      const rejected = readFileSync(log, "utf-8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line).data)
        .filter((data) => data.type === "handlerDecision" && data.decision === "reject")
        .map((data) => data.interrupt.effect);
      expect(rejected).toContain("std::workflow::run");
      noDriverLeft();
    });

    it("says a step the run's catch-all rejected was not approved", async () => {
      const r = await runAddOne("--policy", "other-section.json");
      expect(r.code).toBe(1);
      expect(r.stderr).not.toContain("does not cover");
      expect(r.stderr).toContain("rejected by agency workflow run");
      noDriverLeft();
    });

    it("stops at a step the person's policy rejects, without asking", async () => {
      const r = await runAddOne("--policy", "reject-add.json");
      expect(r.code).toBe(1);
      expect(r.stderr).not.toContain("does not cover");
      expect(r.stderr).toMatch(/step add/);
      noDriverLeft();
    });

    it("prints the result as JSON with --json", async () => {
      const r = await runAddOne("--approve", "test::lists::add", "--json");
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ success: true, value: "added 1 items to l1/Meals" });
    });

    it("stops a run whose model spend passes --max-cost, with one line and no stack trace", async () => {
      const r = await runCli(
        project,
        ["run", "costly", "--inputs", JSON.stringify({ text: "x" }), "--max-cost", "0.000001"],
        { AGENCY_USE_TEST_LLM_PROVIDER: "1", AGENCY_LLM_MOCKS: JSON.stringify([{ return: "hi" }]) },
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/exceeded its cost budget/);
      expect(r.stderr).not.toMatch(/^\s+at /m);
      noDriverLeft();
    });

    // A root time budget does not stop a run that is waiting on a
    // subprocess, so `workflow run` does not take --max-time yet.
    it("refuses --max-time, which cannot stop a workflow mid-step yet", async () => {
      const r = await runAddOne("--max-time", "1m");
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/unknown option '--max-time'/);
    });

    it("refuses --draft, which a workflow run does not take", async () => {
      const r = await runAddOne("--draft", "x");
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/unknown option '--draft'/);
    });
  });
});
