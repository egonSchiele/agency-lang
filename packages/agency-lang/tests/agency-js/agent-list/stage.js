// Serves agent.js with `listen` and runs its calling nodes against it, in
// the agency home test.js gives this process.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { listen } from "../../../dist/lib/serve/agent/listen.js";
import {
  approve,
  askAcrossRestart,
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

process.stderr.write(
  `RESULT=${JSON.stringify({
    listed: listedAgents,
    byName: named,
    byNameMissing: missing,
    noChat: withoutChat,
    newPort,
    refused,
    unreachable,
  })}\n`,
);
process.exit(0);
