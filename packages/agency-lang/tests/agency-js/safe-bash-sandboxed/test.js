import { main, underPolicy, ghUnderPolicy } from "./agent.js";
import { nodeHost, withSandboxRule } from "agency-lang/runtime";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// The lookup a push, fetch or worktree add needs, answered for a repository
// with a work tree at `cwd`, `origin` configured, no core.hooksPath and its
// git folder at `.git`. Not recorded as a run.
function lookupAnswer(command, cwd) {
  if (command.kind === "shell" || command.program !== "git") {
    return null;
  }
  const answer = (exitCode, stdout) => ({
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    truncated: null,
    timedOut: false,
    aborted: false,
  });
  const answers = {
    "--is-bare-repository": answer(0, "false\n"),
    "--show-toplevel": answer(0, `${cwd}\n`),
    remote: answer(0, "origin\n"),
    "core.hooksPath": answer(1, ""),
    "--git-common-dir": answer(0, ".git\n"),
  };
  return answers[command.args[command.args.length - 1]] ?? null;
}

// What `refuse-me` prints, as git does when the sandbox stops it.
const REFUSAL = "fatal: Unable to create 'index.lock': Operation not permitted";

// A host that records each run and runs nothing: `fail-me` exits 1, a line
// with `refuse-me` exits 0 and prints REFUSAL, and every other command exits
// 0 with no output. `sandbox` is what its subprocess part reports.
function recordingHost(cwd, sandbox, runs) {
  const base = nodeHost({ cwd });
  const run = async (command, options = {}) => {
    const lookup = lookupAnswer(command, cwd);
    if (lookup !== null) {
      return lookup;
    }
    const text =
      command.kind === "shell" ? command.script : [command.program, ...command.args].join(" ");
    runs.push({ text: text.replaceAll(cwd, "<cwd>"), sandboxed: options.sandboxed === true });
    const failing = text.includes("fail-me");
    return {
      exitCode: failing ? 1 : 0,
      signal: null,
      stdout: "",
      stderr: failing ? "1 test failed" : text.includes("refuse-me") ? REFUSAL : "",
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
  const JOBS = ["job", "jobLeaving", "jobGh"];
  // What the model reads is the point of these, so it is pinned whole.
  const isWhole = (name) => name === "refused" || name.startsWith("worktree");
  for (const [name, call] of Object.entries(out)) {
    if (JOBS.includes(name)) {
      calls[name] = shown(call);
      continue;
    }
    calls[name] = {
      questions: shown(call.questions),
      failed: call.output.startsWith("failed"),
      hint: call.output.includes(HINT),
      ...(isWhole(name) ?{ output: call.output.replaceAll(cwd, "<cwd>") } : {}),
    };
  }
  return { calls, runs };
}

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "sb-sandboxed-")));
try {
  writeFileSync(join(cwd, "a.txt"), "a\n");
  mkdirSync(join(cwd, "sub"));
  writeFileSync(join(cwd, "sub", "b.txt"), "b\n");
  mkdirSync(join(cwd, "empty"));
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

  // No handler: the run's policy alone answers, and what it ran. A run
  // that stopped to ask a person comes back as its questions' effects.
  const policyRun = async (reason, policy) => {
    const runs = [];
    const data = (
      await underPolicy({ cwd, reason }, { host: recordingHost(cwd, sandbox, runs), policy })
    ).data;
    const result = Array.isArray(data) ? { asked: data.map((q) => q.effect) } : data;
    return { result, runs };
  };
  const approveExec = { "std::exec": [{ action: "approve" }] };

  // The gh read under a policy: the leave question Safe Bash raises by
  // itself still answers to a reject or Ask rule on leaving.
  const ghPolicyRun = async (policy) => {
    const runs = [];
    const data = (await ghUnderPolicy({ cwd }, { host: recordingHost(cwd, sandbox, runs), policy }))
      .data;
    const result = Array.isArray(data) ? { asked: data.map((q) => q.effect) } : data;
    return { result, runs };
  };
  const approveGithub = { "std::github::prGet": [{ action: "approve" }] };

  writeFileSync(
    "__result.json",
    JSON.stringify(
      {
        withSandbox: withSandbox.calls,
        runsWithSandbox: withSandbox.runs,
        without: without.calls,
        runsWithout: without.runs,
        // Only the sandbox rule can approve, and only a question whose
        // origin is std::safeBash. The command must reach the host.
        underSandboxRule: await policyRun("", withSandboxRule({})),
        // No rule for leaving: Safe Bash's own approve settles it.
        leaveWithNoRule: await policyRun("needs the registry", withSandboxRule(approveExec)),
        // A reject rule outranks Safe Bash's approve: nothing runs.
        leaveRejectedByPolicy: await policyRun(
          "needs the registry",
          withSandboxRule({ ...approveExec, "std::bash::outsideSandbox": [{ action: "reject" }] }),
        ),
        // An Ask rule outranks it too: the leave question goes to a person.
        leaveAskedByPolicy: await policyRun(
          "needs the registry",
          withSandboxRule({
            ...approveExec,
            "std::bash::outsideSandbox": [{ action: "propagate" }],
          }),
        ),
        // A gh read leaves by itself. An Ask rule on leaving still asks.
        ghLeaveAskedByPolicy: await ghPolicyRun(
          withSandboxRule({
            ...approveGithub,
            "std::bash::outsideSandbox": [{ action: "propagate" }],
          }),
        ),
        // A reject rule stops it: a rejected failure, and nothing runs.
        ghLeaveRejectedByPolicy: await ghPolicyRun(
          withSandboxRule({
            ...approveGithub,
            "std::bash::outsideSandbox": [{ action: "reject" }],
          }),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
