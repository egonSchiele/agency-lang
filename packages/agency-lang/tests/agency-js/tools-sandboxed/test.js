import { main } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// A host that records each run's program and whether it was sandboxed,
// and runs nothing: `false` exits 1, every other command 0, with no output.
// Each git tool runs git twice: it reads the config first.
function recordingHost(cwd, sandbox, runs) {
  const base = nodeHost({ cwd });
  const run = async (command, options = {}) => {
    const program = command.kind === "shell" ? "bash" : command.program;
    runs.push({ program, sandboxed: options.sandboxed === true });
    return {
      exitCode: program === "false" ? 1 : 0,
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

// What the tools ran, whether each run was sandboxed, and whether a failed
// exec says it ran in the sandbox.
async function oneRun(cwd, sandbox) {
  const runs = [];
  const failedNote = (await main({ cwd }, { host: recordingHost(cwd, sandbox, runs) })).data;
  return { runs, failedNote };
}

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tools-sandboxed-")));
try {
  const sandbox = {
    writable: [cwd],
    protected: [],
    pinned: [],
    unreadable: [],
    readable: [],
    hidden: [],
    environment: {},
  };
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
