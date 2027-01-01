// One resume in a new process. The host's key is not the one the program
// paused with, so a request that carries the new key proves the secret was
// read again and not taken from the checkpoint.
import { approve, reject, respondToInterrupts } from "./agent.js";
import { providerHost } from "./host.mjs";
import { readFileSync, writeFileSync } from "node:fs";

const mode = process.argv[2];
const SECOND_KEY = "sentinel-91c2-second-key";
const { host, seen } = providerHost(mode === "key-gone" ? null : SECOND_KEY);
const saved = JSON.parse(readFileSync("interrupts.json", "utf8"));

// The run's policy is asked too, on top of the declaration's `with approve`.
const policy =
  mode === "credential-refused" ? { "provider::credential": [{ action: "reject" }] } : undefined;
const answer = mode === "reject" ? reject("not now") : approve();

let outcome;
try {
  const resumed = await respondToInterrupts(saved, [answer], { invocation: { host, policy } });
  // A rejected request comes back as a failure in `reply`. Its other
  // fields are not this test's business.
  const reply = resumed.data.reply;
  const isFailure = typeof reply === "object" && reply !== null;
  const shown = isFailure ? { rejected: reply.rejected, error: reply.error } : reply;
  outcome = { data: isFailure ? { ...resumed.data, reply: shown } : resumed.data };
} catch (error) {
  outcome = { error: error.message };
}
writeFileSync(
  "stage-result.json",
  JSON.stringify({ ...outcome, credentialReads: seen.credentialReads, requests: seen.requests }),
);
