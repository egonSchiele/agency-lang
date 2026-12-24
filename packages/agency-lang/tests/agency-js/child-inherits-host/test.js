// A child process can do no more than the host of the program that started
// it. See "What a child inherits" in docs/dev/runtime/subprocess-ipc.md.
import { runChild, runWithSecrets, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const policy = { "std::run": [{ action: "approve" }] };
const returnedBy = (data) => (data.success ? data.value.data : `run failed: ${data.error}`);
const run = async (host, filename, what, path = "", options = {}) =>
  (await runChild(filename, { what, path }, { host, policy, ...options })).data;

const everything = nodeHost();
const less = (...missing) =>
  nodeHost({ capabilities: everything.capabilities.filter((c) => !missing.includes(c)) });

async function afterPause(host) {
  const paused = await run(host, "tool.agency", "afterPause");
  if (!hasInterrupts(paused)) return "did not pause";
  const resumed = await respondToInterrupts(paused, [approve()], { invocation: { host, policy } });
  return returnedBy(resumed.data);
}

const outside = realpathSync(mkdtempSync(join(tmpdir(), "child-inherits-outside-")));
const inside = realpathSync(mkdtempSync(join(tmpdir(), "child-inherits-inside-")));
try {
  // Says it can apply the sandbox everywhere. Where that isn't true (Linux),
  // a sandboxed command fails to start, which also writes nothing.
  const sandboxed = nodeHost({
    sandboxProbe: () => true,
    sandbox: {
      writable: [inside],
      protected: [],
      pinned: [],
      unreadable: [],
      readable: [],
      hidden: [],
      environment: {},
    },
  });
  const wrote = async (host, filename, name) => {
    const path = join(outside, name);
    await run(host, filename, "touch", path);
    return existsSync(path);
  };

  const logFile = join(inside, "log.jsonl");
  // `run` itself needs the three that are left, so no child has fewer.
  const fewest = less("env", "network", "terminal", "llm");
  const logged = await run(fewest, "tool.agency", "env", "", { logFile });
  const agentStarts = readFileSync(logFile, "utf8").split('"type":"agentStart"').length - 1;

  const secretLog = join(inside, "secrets.jsonl");
  const secrets = await runWithSecrets({ host: everything, policy, logFile: secretLog });
  const log = readFileSync(secretLog, "utf8");

  const result = {
    everything: returnedBy(await run(everything, "tool.agency", "env")),
    withoutEnv: returnedBy(await run(less("env"), "tool.agency", "env")),
    withoutEnvAfterAPause: await afterPause(less("env")),
    everythingAfterAPause: await afterPause(everything),
    withoutLlm: returnedBy(await run(less("llm"), "tool.agency", "llm")),
    grandchildWithoutEnv: returnedBy(await run(less("env"), "middle.agency", "env")),
    withTheFewest: returnedBy(logged),
    parentAndChildLogged: agentStarts === 2,
    noSandboxWritesOutside: await wrote(everything, "tool.agency", "a"),
    sandboxWritesOutside: await wrote(sandboxed, "tool.agency", "b"),
    sandboxGrandchildWritesOutside: await wrote(sandboxed, "middle.agency", "c"),
    childGotTheSecrets: returnedBy(secrets.data),
    logHolds: {
      token: log.includes("token-abc-123"),
      account: log.includes("account-456"),
      accountLabel: log.includes("[ACCOUNT]"),
      plain: log.includes("plain-789"),
    },
  };
  writeFileSync("__result.json", JSON.stringify(result, null, 2));
} finally {
  rmSync(outside, { recursive: true, force: true });
  rmSync(inside, { recursive: true, force: true });
}
