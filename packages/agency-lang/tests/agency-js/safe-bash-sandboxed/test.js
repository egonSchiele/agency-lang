import { main, underPolicy } from "./agent.js";
import { nodeHost, withSandboxRule } from "agency-lang/runtime";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// A host that records each run and runs nothing: `fail-me` exits 1, every
// other command exits 0 with no output. `sandbox` is what its subprocess
// part reports.
function recordingHost(cwd, sandbox, runs) {
  const base = nodeHost({ cwd });
  const run = async (command, options = {}) => {
    const text =
      command.kind === "shell" ? command.script : [command.program, ...command.args].join(" ");
    runs.push({ text: text.replaceAll(cwd, "<cwd>"), sandboxed: options.sandboxed === true });
    const failing = text.includes("fail-me");
    return {
      exitCode: failing ? 1 : 0,
      signal: null,
      stdout: "",
      stderr: failing ? "1 test failed" : "",
      truncated: null,
      timedOut: false,
      aborted: false,
    };
  };
  return { ...base, subprocess: { ...base.subprocess, sandbox: () => sandbox, run } };
}

// Each question as the fixture pins it: effect, sandboxed, and the leave
// question's message, reason and origin.
const shown = (questions) =>
  questions.map((q) =>
    q.effect === "std::bash::outsideSandbox"
      ? { effect: q.effect, message: q.message, reason: q.reason, origin: q.origin }
      : { effect: q.effect, sandboxed: q.sandboxed ?? "absent", origin: q.origin },
  );

const HINT = "This command ran in a sandbox.";

async function oneRun(cwd, sandbox) {
  const runs = [];
  const out = (await main({ cwd }, { host: recordingHost(cwd, sandbox, runs) })).data;
  const calls = {};
  for (const [name, call] of Object.entries(out)) {
    if (name === "job") continue;
    calls[name] = {
      questions: shown(call.questions),
      failed: call.output.startsWith("failed"),
      hint: call.output.includes(HINT),
    };
  }
  calls.job = out.job.map((q) => ({ effect: q.effect, sandboxed: q.sandboxed ?? "absent" }));
  return { calls, runs };
}

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "sb-sandboxed-")));
try {
  writeFileSync(join(cwd, "a.txt"), "a\n");
  const sandbox = {
    writable: [cwd],
    protected: [],
    pinned: [],
    unreadable: [],
    readable: [],
    hidden: [],
    environment: {},
  };
  const withSandbox = await oneRun(cwd, sandbox);
  const without = await oneRun(cwd, null);

  // No handler: only the sandbox rule can approve, and only a question
  // whose origin is std::safeBash. The command must reach the host.
  const policyRuns = [];
  const byPolicy = (
    await underPolicy(
      { cwd },
      { host: recordingHost(cwd, sandbox, policyRuns), policy: withSandboxRule({}) },
    )
  ).data;

  writeFileSync(
    "__result.json",
    JSON.stringify(
      {
        withSandbox: withSandbox.calls,
        runsWithSandbox: withSandbox.runs,
        without: without.calls,
        runsWithout: without.runs,
        underSandboxRule: { result: byPolicy, runs: policyRuns },
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
