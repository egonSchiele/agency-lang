import { main } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { gitRunImpl } from "agency-lang/stdlib-lib/git.js";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// A host that records each run's program and whether it was sandboxed,
// and runs nothing: every command exits 0 with no output.
function recordingHost(cwd, sandbox, runs) {
  const base = nodeHost({ cwd });
  const run = async (command, options = {}) => {
    const program = command.kind === "shell" ? "bash" : command.program;
    runs.push({ program, sandboxed: options.sandboxed === true });
    return {
      exitCode: 0,
      signal: null,
      stdout: "",
      stderr: "",
      truncated: null,
      timedOut: false,
      aborted: false,
    };
  };
  return { ...base, subprocess: { ...base.subprocess, sandbox: () => sandbox, run } };
}

// What the tools ran, and a git command that needs the network, which
// no tool offers yet: its runner must leave it outside the sandbox.
async function oneRun(cwd, sandbox) {
  const runs = [];
  const host = recordingHost(cwd, sandbox, runs);
  await main({ cwd }, { host });
  const pushRuns = [];
  await gitRunImpl(recordingHost(cwd, sandbox, pushRuns), cwd, ["push"]);
  return { tools: runs, push: pushRuns };
}

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tools-sandboxed-")));
try {
  const sandbox = { writable: [cwd], protected: [], pinned: [], unreadable: [], readable: [] };
  writeFileSync(
    "__result.json",
    JSON.stringify(
      { withSandbox: await oneRun(cwd, sandbox), without: await oneRun(cwd, null) },
      null,
      2,
    ),
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
