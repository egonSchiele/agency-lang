// Serves agent.js with `listen` and runs its calling nodes against it, in
// the agency home test.js gives this process.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { listen } from "../../../dist/lib/serve/agent/listen.js";
import {
  approve,
  askAcrossRestart,
  askAsTwoNames,
  askRejected,
  askWaiting,
  declined,
  byName,
  byNameMissing,
  hasInterrupts,
  listed,
  noChat,
  respondToInterrupts,
} from "./agent.js";

const agentsDir = path.join(process.env.AGENCY_HOME, "agents");
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const start = (port = 0) =>
  listen(path.resolve("agent.js"), {
    name: "bmo",
    description: "BMO, the household assistant.",
    port,
    logger: quiet,
  });

let bmo = await start();
// Another program's entry: the parent process is alive and is not this
// one, which listAgents leaves out.
writeFileSync(
  path.join(agentsDir, "other.json"),
  JSON.stringify({
    name: "other",
    description: "Another program.",
    port: 1,
    pid: process.ppid,
    folder: "/code/other",
    key: "other-key",
  }),
  { mode: 0o600 },
);

const listedAgents = (await listed()).data;
const named = (await byName("bmo")).data;
const missing = (await byNameMissing()).data;
const withoutChat = (await noChat("bmo")).data;

/** Runs askAcrossRestart, calls `change` while it is paused, and resumes. */
async function acrossChange(change) {
  const paused = (await askAcrossRestart("bmo")).data;
  if (!hasInterrupts(paused)) {
    throw new Error(`expected a pause: ${JSON.stringify(paused)}`);
  }
  await change();
  return (await respondToInterrupts(paused, [approve()])).data;
}

// The listener restarts on another port, with a new key. The old port is
// held while it starts, so the new one is sure to differ.
const newPort = await acrossChange(async () => {
  const oldPort = bmo.port;
  bmo.close();
  const holder = createServer();
  await new Promise((ready) => holder.listen(oldPort, "127.0.0.1", ready));
  bmo = await start();
  holder.close();
});

// The listener restarts on the same port with a new key, so the kept
// connection is refused.
const refused = await acrossChange(async () => {
  const port = bmo.port;
  bmo.close();
  bmo = await start(port);
});

// Nothing listens at the address the list still gives.
const unreachable = await acrossChange(async () => {
  const file = path.join(agentsDir, "bmo.json");
  const entry = readFileSync(file, "utf8");
  bmo.close();
  writeFileSync(file, entry, { mode: 0o600 });
});

// A question waits while the agent moves to another port. The old port is
// held by a listener that counts what reaches it. The entry the last case
// wrote back goes first.
rmSync(path.join(agentsDir, "bmo.json"));
bmo = await start();
const keyBefore = JSON.parse(readFileSync(path.join(agentsDir, "bmo.json"), "utf8")).key;
const waiting = (await askWaiting("bmo")).data;
const keyInCheckpoint = JSON.stringify(waiting).includes(keyBefore);
let reachedOldPort = 0;
const oldPort = bmo.port;
bmo.close();
const oldPortHolder = createServer((socket) => {
  reachedOldPort += 1;
  socket.destroy();
});
await new Promise((ready) => oldPortHolder.listen(oldPort, "127.0.0.1", ready));
bmo = await start();
const moved = (await respondToInterrupts(waiting, [approve()])).data;

// A question waits while the agent restarts as another process, under the
// same name.
const waitingAgain = (await askWaiting("bmo")).data;
const file = path.join(agentsDir, "bmo.json");
const taken = { ...JSON.parse(readFileSync(file, "utf8")), pid: process.ppid };
writeFileSync(file, JSON.stringify(taken), { mode: 0o600 });
const otherProcess = (await respondToInterrupts(waitingAgain, [approve()])).data;
oldPortHolder.close();

// Two caller names in one run.
writeFileSync(file, JSON.stringify({ ...taken, pid: process.pid }), { mode: 0o600 });
const twoNames = (await askAsTwoNames("bmo")).data;

// A question waits while the agent leaves the list.
const waitingForGone = (await askWaiting("bmo")).data;
rmSync(file);
const goneWhileWaiting = (await respondToInterrupts(waitingForGone, [approve()])).data;

// The user rejects the call. Every request the agent gets is counted, so
// a checkConnection after the rejection would show.
const requests = [];
const counting = { ...quiet, info: (line) => requests.push(line) };
const strict = await listen(path.resolve("agent.js"), {
  name: "strict",
  description: "Counts requests.",
  logger: counting,
});
const rejectedCall = (await askRejected("strict")).data;
await new Promise((settled) => setTimeout(settled, 100));
const rejectedCallRequests = requests
  .filter((line) => / → /.test(line))
  .map((line) => line.replace(/ → .*/, ""));
strict.close();

// An agent whose policy declines perry. Neither failure holds its key.
const grumpy = await listen(path.resolve("agent.js"), {
  name: "grumpy",
  description: "Declines perry.",
  policy: { "std::incomingConnection": [{ match: { name: "perry" }, action: "reject" }] },
  logger: quiet,
});
const grumpyKey = JSON.parse(readFileSync(path.join(agentsDir, "grumpy.json"), "utf8")).key;
const refusedByGrumpy = (await declined("grumpy")).data;
const declinedConnect = {
  askAgent: refusedByGrumpy.asked.error,
  connectByName: refusedByGrumpy.named.error,
  keyInEither: JSON.stringify(refusedByGrumpy).includes(grumpyKey),
};
grumpy.close();

process.stderr.write(
  `RESULT=${JSON.stringify({
    listed: listedAgents,
    byName: named,
    byNameMissing: missing,
    noChat: withoutChat,
    newPort,
    refused,
    unreachable,
    movedWhileWaiting: { keyInCheckpoint, reachedOldPort, ...moved },
    restartedWhileWaiting: otherProcess,
    goneWhileWaiting,
    rejectedCall: { ...rejectedCall, requests: rejectedCallRequests },
    twoNames,
    declinedConnect,
  })}\n`,
);
process.exit(0);
