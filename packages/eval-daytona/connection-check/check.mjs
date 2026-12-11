// The weekly connection check: an agent served with `agency listen` in a
// Daytona sandbox, behind Daytona's proxy, called over HTTPS with the
// `parent` scope by caller.agency on this machine. See README.md.
//
//   AGENCY_TARBALL=<agency-lang .tgz> DAYTONA_API_KEY=… OPENAI_API_KEY=… node connection-check/check.mjs
//   node connection-check/check.mjs --clean   # delete any sandbox this check left
//
// Exit 0: every check passed. 1: a check failed. 2: setup failed, so
// nothing about connections was checked (a Daytona or install problem).
//
// The signed address and the caller key are secrets for as long as the
// sandbox lives: anyone with both could drive an agent that has a shell.
// They are never printed, and in GitHub Actions they are masked.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createDaytonaSandbox, deleteDaytonaSandbox, listDaytonaSandboxes } from "../dist/src/daytona.js";
import { __invokeNodeForServe, approve, hasInterrupts, reject, respondToInterrupts } from "./caller.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const LABELS = { purpose: "agency-connection-check" };
const PORT = 8700;
const DIR = "/root/served";
const MODEL_KEY_FILE = "/root/.model-key";
const ADDRESS_SECONDS = 20 * 60;
const LONG_WAIT_MS = 2 * 60 * 1000;
// What the mock client charges for each reply (SYNTHETIC_COST in
// packages/agency-lang/lib/runtime/deterministicClient.ts).
const ONE_MOCK_REPLY = 0.000002;
const SERVED_FILES = ["served.agency", "agency.json", "policy.json", "policy-no-scope.json", "work/notes.txt"];

const EXIT_PASSED = 0;
const EXIT_CHECK_FAILED = 1;
const EXIT_SETUP_FAILED = 2;

// The served agent's model calls, scripted. The listener keeps one queue
// for its whole process, so each check restarts it with exactly the
// replies that check uses.
const READ = { toolCall: { name: "read", args: { file: "work/notes.txt" } } };
const WRITE = { toolCall: { name: "write", args: { file: "work/summary.txt", content: "A release checklist.\n" } } };
const BASH = { toolCall: { name: "bash", args: { command: "touch work/ran-bash" } } };
const DONE = { return: "Done." };
const ALL_FOUR = [READ, WRITE, BASH, DONE];

/** A caller's policy with one rule for `std::write`. The `unhandled` node
 *  settles the program's own connect and call itself. */
const policyWithWriteRule = (rule) => ({ "std::write": [rule] });

/** A step before any check. Its failure is Daytona's or the install's,
 *  and reads that way. */
class SetupError extends Error {
  constructor(step, cause) {
    super(`${step}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

async function setupStep(name, work) {
  try {
    return await work();
  } catch (error) {
    throw new SetupError(name, error);
  }
}

function mask(secret) {
  if (process.env.GITHUB_ACTIONS === "true") {
    console.log(`::add-mask::${secret}`);
  }
}

async function mustExec(sandbox, command, timeoutSec = 600) {
  const result = await sandbox.exec(command, { timeoutSec });
  if (result.exitCode !== 0) {
    throw new Error(`\`${command.slice(0, 60)}\` exited ${result.exitCode}: ${result.output.slice(-500)}`);
  }
  return result.output;
}

async function fileExists(sandbox, file) {
  return (await sandbox.exec(`test -f ${DIR}/${file}`)).exitCode === 0;
}

/** A served agent in a fresh sandbox, and the address and key to reach it. */
async function setUp(tarball) {
  const sandbox = await setupStep("creating the sandbox", () =>
    createDaytonaSandbox({
      image: "node:22-bookworm",
      labels: LABELS,
      cpu: 1,
      memoryGb: 2,
      diskGb: 5,
      autoStopMinutes: 30,
      autoDeleteMinutes: 30,
    }),
  );
  try {
    return await prepare(sandbox, tarball);
  } catch (error) {
    await sandbox.delete().catch(() => undefined);
    throw error;
  }
}

async function prepare(sandbox, tarball) {
  const key = randomBytes(32).toString("hex");
  mask(key);
  await setupStep("installing agency-lang", async () => {
    await mustExec(sandbox, `mkdir -p ${DIR}/work`);
    await sandbox.upload(readFileSync(tarball), "/root/agency-lang.tgz");
    await mustExec(
      sandbox,
      `cd ${DIR} && npm init -y > /dev/null && npm pkg set type=module && npm install --no-audit --no-fund /root/agency-lang.tgz`,
      900,
    );
    for (const file of SERVED_FILES) {
      await sandbox.upload(readFileSync(path.join(HERE, "served", file)), `${DIR}/${file}`);
    }
    await sandbox.upload(Buffer.from(JSON.stringify({ ci: key })), `${DIR}/keys.json`);
  });
  const address = await setupStep("making the signed address", () => sandbox.previewUrl(PORT, ADDRESS_SECONDS));
  mask(address);
  mask(new URL(address).hostname);
  return { sandbox, address, key };
}

/** (Re)starts `agency listen` with a serving policy, and either a queue of
 *  scripted replies or the real model's key. The key goes to this one
 *  process, from a file that is removed once the listener is up. */
async function serve(sandbox, { policy, mocks = null, modelKey = null }) {
  await setupStep("starting the listener", async () => {
    // `exec` runs this line with `bash -c`, so a plain `agency listen`
    // pattern would match that bash too and kill it. `[a]gency listen`
    // matches the listener but not its own text. The loop waits until the
    // old listener has let go of the port.
    await mustExec(
      sandbox,
      `pkill -f '[a]gency listen'; while pgrep -f '[a]gency listen' > /dev/null; do sleep 0.2; done; ` +
        `rm -f ${DIR}/listen.log ${DIR}/mocks.json`,
    );
    const env = [];
    if (mocks !== null) {
      await sandbox.upload(Buffer.from(JSON.stringify(mocks)), `${DIR}/mocks.json`);
      env.push(`AGENCY_LLM_MOCKS="$(cat mocks.json)"`);
    }
    if (modelKey !== null) {
      await sandbox.upload(Buffer.from(modelKey), MODEL_KEY_FILE);
      env.push(`OPENAI_API_KEY="$(cat ${MODEL_KEY_FILE})"`);
    }
    await sandbox.startBackground(
      `cd ${DIR} && ${env.join(" ")} exec ./node_modules/.bin/agency listen served.agency --port ${PORT} ` +
        `--host 0.0.0.0 --allowed-host localhost --keys keys.json --policy ${policy} --name Hawk ` +
        `--description 'The agent of the weekly connection check.' > listen.log 2>&1`,
    );
    await waitForListener(sandbox);
    await sandbox.exec(`rm -f ${MODEL_KEY_FILE}`);
  });
}

async function waitForListener(sandbox) {
  for (let tries = 0; tries < 60; tries += 1) {
    if ((await sandbox.exec(`grep -q 'listening on' ${DIR}/listen.log`)).exitCode === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const log = await sandbox.exec(`tail -n 20 ${DIR}/listen.log`);
  throw new Error(`agency listen did not start:\n${log.output}`);
}

async function clearWork(sandbox) {
  await mustExec(sandbox, `rm -f ${DIR}/work/summary.txt ${DIR}/work/ran-bash`);
}

/** Answers each pause of a paused run with `answer`, and returns its
 *  value and the effect of each pause. */
async function answerEachPause(first, answer) {
  let data = first;
  const pausedOn = [];
  while (hasInterrupts(data)) {
    pausedOn.push(...data.map((each) => each.effect));
    data = (await respondToInterrupts(data, data.map(answer))).data;
  }
  return { value: data, pausedOn };
}

/** What a check saw that it did not expect, or null. */
function differences(expected, actual) {
  const wrong = Object.keys(expected).filter(
    (name) => JSON.stringify(actual[name]) !== JSON.stringify(expected[name]),
  );
  return wrong.length === 0 ? null : wrong.map((name) => `${name} was ${JSON.stringify(actual[name])}`).join("; ");
}

function checksFor({ sandbox, address, key }) {
  const run = async (node, args = {}, policy = undefined) => {
    const outcome = await __invokeNodeForServe(node, { address, key, ...args }, policy ? { policy } : undefined);
    if (outcome.status !== "returned") {
      throw new Error(`${node} threw: ${outcome.error?.message ?? outcome.error}`);
    }
    return outcome.value.data;
  };
  const filesNow = async () => ({
    summaryWritten: await fileExists(sandbox, "work/summary.txt"),
    bashRan: await fileExists(sandbox, "work/ran-bash"),
  });

  return [
    {
      name: "1-4 connect, watch, approve and reject",
      async run() {
        await serve(sandbox, { policy: "policy.json", mocks: ALL_FOUR });
        await clearWork(sandbox);
        const data = await run("handled", { waitMs: 0 });
        return differences(
          {
            scopes: ["parent"],
            agent: "Hawk",
            seen: "read,write,bash,",
            error: "",
            summaryWritten: true,
            bashRan: false,
          },
          { ...data, ...(await filesNow()) },
        );
      },
    },
    {
      name: "5 a rule for the group approves the write, and bash still pauses",
      async run() {
        await serve(sandbox, { policy: "policy.json", mocks: ALL_FOUR });
        await clearWork(sandbox);
        const group = policyWithWriteRule({ match: { "from.group": "daytona" }, action: "approve" });
        const first = await run("unhandled", {}, group);
        const from = hasInterrupts(first) ? first[0].from?.name : null;
        const { value, pausedOn } = await answerEachPause(first, () => reject());
        return differences(
          { pausedOn: ["std::bash"], from: "Hawk", value: "replied", summaryWritten: true },
          { pausedOn, from, value, ...(await filesNow()) },
        );
      },
    },
    {
      name: "6 a local rule does not approve the agent's write",
      async run() {
        await serve(sandbox, { policy: "policy.json", mocks: ALL_FOUR });
        await clearWork(sandbox);
        const local = policyWithWriteRule({ action: "approve" });
        const { value, pausedOn } = await answerEachPause(await run("unhandled", {}, local), () => reject());
        return differences(
          { pausedOn: ["std::write", "std::bash"], value: "replied", summaryWritten: false },
          { pausedOn, value, ...(await filesNow()) },
        );
      },
    },
    {
      name: "7 a reply held open two minutes through the proxy",
      async run() {
        await serve(sandbox, { policy: "policy.json", mocks: ALL_FOUR });
        await clearWork(sandbox);
        // The bash call starts only after the write's approval has gone
        // back over the stream, so `seen` shows the stream outlived the wait.
        const data = await run("handled", { waitMs: LONG_WAIT_MS });
        return differences(
          { error: "", seen: "read,write,bash,", summaryWritten: true },
          { ...data, ...(await filesNow()) },
        );
      },
    },
    {
      name: "8 an answer after the listener restarts",
      async run() {
        // Up to the write's pause, then a fresh process with the rest.
        await serve(sandbox, { policy: "policy.json", mocks: [READ, WRITE] });
        await clearWork(sandbox);
        const first = await run("unhandled");
        const pausedFirstOn = hasInterrupts(first) ? first[0].effect : null;
        await serve(sandbox, { policy: "policy.json", mocks: [BASH, DONE] });
        const { value, pausedOn } = await answerEachPause(first, (each) =>
          each.effect === "std::write" ? approve() : reject(),
        );
        return differences(
          {
            pausedFirstOn: "std::write",
            pausedOn: ["std::write", "std::bash"],
            value: "replied",
            summaryWritten: true,
          },
          { pausedFirstOn, pausedOn, value, ...(await filesNow()) },
        );
      },
    },
    {
      name: "9 the agent's spend counts, and a guard on it trips",
      async run() {
        await serve(sandbox, { policy: "policy.json", mocks: ALL_FOUR });
        await clearWork(sandbox);
        const data = await run("guarded", { limit: ONE_MOCK_REPLY * 1.5 });
        return differences({ spent: true, guard: "tripped:guardFailure" }, { spent: data.cost > 0, guard: data.guard });
      },
    },
    {
      // This pins today's behaviour, which is still an open question:
      // without the scope, an interrupt nobody settles ends the agent's
      // whole chat turn, rather than going back to its model. See "Not in
      // this plan" in docs/superpowers/plans/2026-12-10-listen-behind-a-proxy-docs.md.
      // If that changes, change `error` here.
      name: "10 without the scope, nothing comes back to the caller",
      async run() {
        await serve(sandbox, { policy: "policy-no-scope.json", mocks: ALL_FOUR });
        await clearWork(sandbox);
        const data = await run("handled", { waitMs: 0 });
        return differences(
          { scopes: [], seen: "", error: "The call was not approved.", cost: 0 },
          data,
        );
      },
    },
    {
      name: "11 a real model",
      async run() {
        const modelKey = process.env.OPENAI_API_KEY;
        if (!modelKey) {
          throw new SetupError("starting the listener", "OPENAI_API_KEY is not set");
        }
        await serve(sandbox, { policy: "policy.json", modelKey });
        await clearWork(sandbox);
        // The handler rejects bash, and policy.json approves reads only in
        // work/, so the model cannot get the key from the listener's
        // environment (by `cat` or by reading /proc/self/environ).
        const data = await run("handled", { waitMs: 0 });
        return differences({ error: "", sawATool: true }, { ...data, sawATool: data.seen !== "" });
      },
    },
  ];
}

/** Runs every check, and prints one line for each. Returns whether all passed. */
async function runChecks(context, redact) {
  let allPassed = true;
  for (const check of checksFor(context)) {
    let problem;
    try {
      problem = await check.run();
    } catch (error) {
      if (error instanceof SetupError) {
        throw error;
      }
      problem = error instanceof Error ? error.message : String(error);
    }
    console.log(problem === null ? `ok    check ${check.name}` : `FAIL  check ${check.name}: ${redact(problem)}`);
    allPassed = allPassed && problem === null;
  }
  return allPassed;
}

const CLEAN_ROUNDS = 6;
const CLEAN_WAIT_MS = 10_000;

/** Deletes every sandbox with this check's label, and returns whether none
 *  is left. A sandbox a run has just deleted stays listed for a little
 *  while, and a delete of it then fails ("not found", or "state change in
 *  progress"), so this lists again until the list is empty. */
async function clean() {
  for (let round = 1; round <= CLEAN_ROUNDS; round += 1) {
    const left = await listDaytonaSandboxes(LABELS);
    if (left.length === 0) {
      return true;
    }
    for (const sandbox of left) {
      await deleteDaytonaSandbox(sandbox.id).then(
        () => console.log(`deleted sandbox ${sandbox.id}`),
        () => undefined,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, CLEAN_WAIT_MS));
  }
  const still = await listDaytonaSandboxes(LABELS);
  for (const sandbox of still) {
    console.log(`sandbox ${sandbox.id} is still there (${sandbox.state})`);
  }
  return still.length === 0;
}

async function main() {
  if (process.argv[2] === "--clean") {
    return (await clean()) ? EXIT_PASSED : EXIT_CHECK_FAILED;
  }
  let context = null;
  let redact = (text) => text;
  try {
    const tarball = process.env.AGENCY_TARBALL;
    if (!tarball) {
      throw new SetupError("finding agency-lang", "set AGENCY_TARBALL to the packed agency-lang");
    }
    context = await setUp(tarball);
    const { address, key } = context;
    const host = new URL(address).hostname;
    redact = (text) => text.split(address).join("<address>").split(host).join("<host>").split(key).join("<key>");
    return (await runChecks(context, redact)) ? EXIT_PASSED : EXIT_CHECK_FAILED;
  } catch (error) {
    if (!(error instanceof SetupError)) {
      throw error;
    }
    console.log(`setup failed: ${redact(error.message)}`);
    return EXIT_SETUP_FAILED;
  } finally {
    await context?.sandbox.delete().catch((error) => console.log(`could not delete the sandbox: ${redact(error.message)}`));
  }
}

process.exitCode = await main();
