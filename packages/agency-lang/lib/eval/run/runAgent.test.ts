import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { EvalTarget } from "@/agentTarget.js";
import { extractEvalRecord } from "@/eval/extract.js";
import { finishedTraceLines } from "@/runDirectory/testFixtures.js";
import { readTraces } from "@/runDirectory/traces.js";
import { failure } from "@/runtime/result.js";

import { runAgent } from "./runAgent.js";
import type { EvalRunnerJob } from "./subprocess.js";

const dirs: string[] = [];
afterEach(() => {
  // Raw rmSync, not safeDelete: mkdtemp paths sit outside any project root,
  // which safeDelete refuses by design. Same reasoning as runArtifacts.ts.
  for (const tempDir of dirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function tmp(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "runagent-"));
  dirs.push(tempDir);
  return tempDir;
}

function makeAgentProject(): { agentPath: string; baseDir: string } {
  const baseDir = tmp();
  fs.mkdirSync(path.join(baseDir, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(baseDir, "lib", "helper.agency"),
    'export def helper(): string { return "hi" }\n',
  );
  fs.writeFileSync(
    path.join(baseDir, "agent.agency"),
    'import { helper } from "./lib/helper.agency"\nnode main() {}\n',
  );
  return { agentPath: path.join(baseDir, "agent.agency"), baseDir };
}

/** File target for a test agent — the label is never load-bearing here. */
function fileTarget(agentPath: string): EvalTarget {
  return { kind: "file", agentFile: agentPath, node: "main", label: `${agentPath}:main` };
}

/** A fake runner that behaves like a real child: writes a finished trace under
 *  the trace id the harness handed it, with `output` as the return value. */
function traceWritingRunner(output: unknown, observe?: (job: EvalRunnerJob) => void) {
  return async (job: EvalRunnerJob) => {
    observe?.(job);
    fs.writeFileSync(
      job.statelogPath,
      finishedTraceLines(job.traceId, { output }).join("\n") + "\n",
    );
    return { ok: true as const };
  };
}

describe("runAgent", () => {
  it("runs the recipe: seeds, compiles, executes with cwd=workdir, reads the trace, returns the output", async () => {
    const { agentPath } = makeAgentProject();
    const runDir = path.join(tmp(), "run-1");
    let observed: EvalRunnerJob | undefined;

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir, traceId: "trace-1", config: {} },
      { runner: traceWritingRunner("New Delhi", (job) => (observed = job)) },
    );

    expect(run.status).toBe("success");
    if (run.status === "success") {
      expect(run.output).toBe("New Delhi");
      expect(run.workdir).toBe(path.join(runDir, "workdir"));
      expect(run.statelogPath).toBe(path.join(runDir, "agent", "statelog.jsonl"));
      expect(run.seededAgentEntry).toBe(path.join(runDir, "workdir", "agent.agency"));
    }
    expect(observed?.cwd).toBe(path.join(runDir, "workdir"));
    // The harness-minted trace id and the seeded code's identity reach the child.
    expect(observed?.traceId).toBe("trace-1");
    expect(observed?.kind === "file" && observed.code.entry).toBe("agent.agency");
  });

  // An agent that throws does not crash the run: the entry node returns the
  // error as a failure value. Without this check the run counted as a
  // success and the graders were handed the failure as the output.
  it("an entry node that returns a failure is an error, with the failure's message", async () => {
    const { agentPath } = makeAgentProject();
    const runDir = path.join(tmp(), "run-1");
    const returned = failure("the search index is missing");

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir, traceId: "trace-1", config: {} },
      { runner: traceWritingRunner(JSON.parse(JSON.stringify(returned))) },
    );

    expect(run.status).toBe("error");
    if (run.status === "error") {
      expect(run.errorMessage).toBe(
        "the entry node returned a failure: the search index is missing",
      );
      // The trace is kept: it is the evidence of what the agent did.
      expect(run.statelogPath).toBe(path.join(runDir, "agent", "statelog.jsonl"));
    }
  });

  // A policy that refused an action is an outcome a test may be checking
  // for, so the graders see the rejection.
  it("an entry node that returns a rejected interrupt is still a success", async () => {
    const { agentPath } = makeAgentProject();
    const runDir = path.join(tmp(), "run-1");
    const returned = failure("interrupt rejected", null, { rejected: true });

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir, traceId: "trace-1", config: {} },
      { runner: traceWritingRunner(JSON.parse(JSON.stringify(returned))) },
    );

    expect(run.status).toBe("success");
    if (run.status === "success") {
      expect(run.output).toMatchObject({ success: false, rejected: true });
    }
  });

  it("an output that only looks like a failure in part is still a success", async () => {
    const { agentPath } = makeAgentProject();
    const runDir = path.join(tmp(), "run-1");

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir, traceId: "trace-1", config: {} },
      { runner: traceWritingRunner({ success: false, error: "the agent's own answer shape" }) },
    );

    expect(run.status).toBe("success");
  });

  it("seedFiles land in the workdir; a failed run lists what was seeded and leaves no statelog", async () => {
    const { agentPath } = makeAgentProject();
    const seedFiles = tmp();
    fs.writeFileSync(path.join(seedFiles, "hint.txt"), "Paris");
    const runDir = path.join(tmp(), "run-2");

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir, traceId: "trace-2", config: {}, seedFiles },
      {
        runner: async () => ({ ok: false, errorMessage: "boom" }),
      },
    );

    expect(run.status).toBe("error");
    if (run.status === "error") {
      expect(run.errorMessage).toMatch(/^boom\n\nWorkdir was seeded with/);
      expect(run.statelogPath).toBeNull();
    }
    expect(fs.existsSync(path.join(runDir, "workdir", "hint.txt"))).toBe(true);
  });

  it("a seeding failure (collision) is an error result, not a throw", async () => {
    const { agentPath } = makeAgentProject();
    const seedFiles = tmp();
    fs.writeFileSync(path.join(seedFiles, "agent.agency"), "node main() {}\n");

    const run = await runAgent(fileTarget(agentPath), "t", {
      runDir: path.join(tmp(), "run-3"),
      traceId: "trace-3",
      config: {},
      seedFiles,
    });

    expect(run.status).toBe("error");
    if (run.status === "error") {
      expect(run.errorMessage).toMatch(/Seed collision/);
    }
  });

  it("a clean exit that left no statelog is an error — a completed run always records one", async () => {
    const run4Dir = path.join(tmp(), "run-4");
    const { agentPath } = makeAgentProject();

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir: run4Dir, traceId: "trace-4", config: {} },
      {
        runner: async () => ({ ok: true }),
      },
    );

    expect(run.status).toBe("error");
    if (run.status === "error") {
      expect(run.errorMessage).toMatch(/wrote no statelog/);
      expect(run.statelogPath).toBeNull();
    }
  });

  it("a failed run that wrote a statelog keeps it — the trace is the evidence", async () => {
    const run7Dir = path.join(tmp(), "run-7");
    const { agentPath } = makeAgentProject();

    const run = await runAgent(
      fileTarget(agentPath),
      "t",
      { runDir: run7Dir, traceId: "trace-7", config: {} },
      {
        runner: async (job: EvalRunnerJob) => {
          fs.writeFileSync(
            job.statelogPath,
            finishedTraceLines(job.traceId, { output: "partial" }).join("\n") + "\n",
          );
          return { ok: false, errorMessage: "died late" };
        },
      },
    );

    expect(run.status).toBe("error");
    expect(run.statelogPath).toBe(path.join(run7Dir, "agent", "statelog.jsonl"));
  });

  it("command targets: seeds only the test files, compiles nothing, and hands the runner the substituted argv", async () => {
    const runDir = path.join(tmp(), "run-cmd");
    const filesDir = tmp();
    fs.writeFileSync(path.join(filesDir, "data.txt"), "fixture");
    const target = {
      kind: "command" as const,
      tokens: ["node", "run.js", "-p", "{input}"],
      label: "node run.js -p {input}",
    };
    let job: unknown;

    const run = await runAgent(
      target,
      "do the thing",
      { runDir, traceId: "trace-cmd", config: {}, seedFiles: filesDir },
      { runner: traceWritingRunner("done", (j) => (job = j)) },
    );

    expect(run.status).toBe("success");
    expect(job).toMatchObject({
      kind: "command",
      argv: ["node", "run.js", "-p", "do the thing"],
      cwd: path.join(runDir, "workdir"),
      traceId: "trace-cmd",
    });
    expect(fs.readFileSync(path.join(runDir, "workdir", "data.txt"), "utf8")).toBe("fixture");
    // nothing compiled: only the fixture landed in the workdir
    expect(
      fs
        .readdirSync(path.join(runDir, "workdir"))
        .filter((f) => f.endsWith(".js") || f.endsWith(".agency")),
    ).toEqual([]);
  });

  it("commands without a statelog: input and output are kept however the command ends", async () => {
    const script = `
      const [mode] = process.argv.slice(1);
      console.log("got " + mode);
      if (mode === "fail") process.exit(3);
      if (mode === "hang") setInterval(() => {}, 1000);
    `;
    const target = {
      kind: "commandWithoutStatelog" as const,
      tokens: ["node", "-e", script, "{input}"],
      label: "node script {input}",
    };
    for (const [input, status] of [
      ["finish", "success"],
      ["fail", "error"],
      ["hang", "error"],
    ]) {
      const run = await runAgent(target, input, {
        runDir: path.join(tmp(), "run"),
        traceId: "trace-plain",
        config: {},
        pipeOutput: false,
        timeoutSec: 2,
      });

      expect(run.status).toBe(status);
      const { traces } = readTraces(run.statelogPath as string);
      const record = extractEvalRecord(traces[0].events, "test");
      expect(record.evalOutputs.map((entry) => entry.value)).toEqual([`got ${input}`]);
      expect(traces[0].events[0].data).toMatchObject({ type: "agentStart", input });
    }
  }, 20_000);

  it("commands without a statelog get the test's files and none of the project's", async () => {
    const project = tmp();
    fs.writeFileSync(path.join(project, ".env"), "KEY=secret");
    fs.writeFileSync(path.join(project, "agency.json"), "{}");
    const filesDir = tmp();
    fs.writeFileSync(path.join(filesDir, "data.txt"), "fixture");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    const runDir = path.join(tmp(), "run");
    try {
      await runAgent(
        { kind: "commandWithoutStatelog", tokens: ["x", "{input}"], label: "x {input}" },
        "t",
        { runDir, traceId: "trace-files", config: {}, seedFiles: filesDir },
        { runner: async () => ({ ok: true }) },
      );
    } finally {
      cwd.mockRestore();
    }
    expect(fs.readdirSync(path.join(runDir, "workdir"))).toEqual(["data.txt"]);
  });

  it("a failed run is told about the closure scan only when its agent's imports were scanned", async () => {
    const { agentPath } = makeAgentProject();
    const failedRunOf = async (target: EvalTarget) => {
      const run = await runAgent(
        target,
        "t",
        { runDir: path.join(tmp(), "run"), traceId: "trace-hint", config: {} },
        { runner: async () => ({ ok: false, errorMessage: "command exited with code 3" }) },
      );
      return run.status === "error" ? run.errorMessage : "";
    };
    const command = { tokens: ["x", "{input}"], label: "x {input}" };

    expect(await failedRunOf(fileTarget(agentPath))).toMatch(/closure scan/);
    for (const kind of ["command", "commandWithoutStatelog"] as const) {
      const message = await failedRunOf({ kind, ...command });
      expect(message, kind).toMatch(
        /^command exited with code 3\n\nWorkdir was seeded with \d file/,
      );
      expect(message, kind).toMatch(/add it to the input's "files"\.$/);
      expect(message, kind).not.toMatch(/closure scan|AGENT imports/);
    }
  });

  it("command targets: a missing statelog error names the --log clobber cause", async () => {
    const target = { kind: "command" as const, tokens: ["x", "{input}"], label: "x {input}" };
    const run = await runAgent(
      target,
      "t",
      {
        runDir: path.join(tmp(), "run-cmd-nolog"),
        traceId: "trace-nolog",
        config: {},
      },
      {
        runner: async () => ({ ok: true }), // "succeeds" but writes no statelog
      },
    );

    expect(run.status).toBe("error");
    if (run.status === "error") {
      expect(run.errorMessage).toMatch(/If your command passes --log, remove it/);
      expect(run.errorMessage).toMatch(/not an Agency program, add --no-agent-statelog/);
    }
  });

  it("command targets: an oversized substituted task is an error result naming the size", async () => {
    const target = {
      kind: "command" as const,
      tokens: ["node", "-e", "{input}"],
      label: "node -e {input}",
    };
    const run = await runAgent(target, "x".repeat(128 * 1024 + 1), {
      runDir: path.join(tmp(), "run-cmd-big"),
      traceId: "trace-big",
      config: {},
    }); // real runner: the size check fires before any spawn

    expect(run.status).toBe("error");
    if (run.status === "error") {
      expect(run.errorMessage).toMatch(/over the .*-byte cap/);
    }
  });

  describe("setup", () => {
    const commandTarget = {
      kind: "command" as const,
      tokens: ["node", "run.js", "-p", "{input}"],
      label: "node run.js -p {input}",
    };

    it("runs after the files are seeded and before the agent, with both folders in its environment", async () => {
      const runDir = path.join(tmp(), "run-setup");
      const filesDir = tmp();
      fs.writeFileSync(path.join(filesDir, "seeded.txt"), "fixture");
      let seenByAgent = "";
      let statelogDir = "";
      const run = await runAgent(
        commandTarget,
        "go",
        {
          runDir,
          traceId: "trace-setup",
          config: {},
          seedFiles: filesDir,
          setup: {
            command:
              'test -f seeded.txt && test -d "$AGENCY_EVAL_AGENT_DIR" && ' +
              'echo "$AGENCY_EVAL_TEST_DIR|$AGENCY_EVAL_AGENT_DIR" > setup-ran',
            testDir: "/suite/a-test",
            timeoutSec: 10,
          },
        },
        {
          runner: traceWritingRunner("done", (job) => {
            seenByAgent = fs.readFileSync(path.join(job.cwd, "setup-ran"), "utf8");
            statelogDir = path.dirname(job.statelogPath);
          }),
        },
      );
      expect(run.status).toBe("success");
      expect(seenByAgent).toBe(`/suite/a-test|${statelogDir}\n`);
    });

    it("does not start the agent when setup exits non-zero, and reports the end of its output", async () => {
      let runnerCalls = 0;
      const run = await runAgent(
        commandTarget,
        "go",
        {
          runDir: path.join(tmp(), "run-setup-fail"),
          traceId: "trace-setup-fail",
          config: {},
          setup: {
            command:
              'i=0; while [ $i -lt 500 ]; do echo "progress line $i"; i=$((i+1)); done; echo broke >&2; exit 3',
            testDir: undefined,
            timeoutSec: 10,
          },
        },
        {
          runner: async () => {
            runnerCalls += 1;
            return { ok: true };
          },
        },
      );
      expect(run.status).toBe("error");
      const message = run.status === "error" ? run.errorMessage : "";
      expect(message).toMatch(/^setup failed \(exit 3\):\n…/);
      expect(run).toMatchObject({ setupFailed: true });
      expect(message.trimEnd().endsWith("broke")).toBe(true);
      expect(runnerCalls).toBe(0);
    });

    it("does not start the agent when setup runs out of time", async () => {
      let runnerCalls = 0;
      const run = await runAgent(
        commandTarget,
        "go",
        {
          runDir: path.join(tmp(), "run-setup-slow"),
          traceId: "trace-setup-slow",
          config: {},
          setup: { command: "sleep 30", testDir: undefined, timeoutSec: 1 },
        },
        {
          runner: async () => {
            runnerCalls += 1;
            return { ok: true };
          },
        },
      );
      expect(run.status === "error" ? run.errorMessage : "").toBe(
        "setup failed: did not finish within 1s",
      );
      expect(run).toMatchObject({ setupFailed: true });
      expect(runnerCalls).toBe(0);
    });
  });
});
