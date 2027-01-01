// Pauses in this process with one credential, then resumes in new
// processes where the host holds a different one.
import { main, viaFetch, viaTypescript, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { providerHost } from "./host.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";

// Only the host knows this text. It must not be in anything that is saved.
const FIRST_KEY = "sentinel-7f3a-first-key";
const { host, seen } = providerHost(FIRST_KEY);

const paused = await main({ host });
if (!hasInterrupts(paused.data)) {
  throw new Error(`expected the request to pause, got ${JSON.stringify(paused.data)}`);
}
const saved = JSON.stringify(paused.data);
const firstRunReads = [...seen.credentialReads];
const requestsBeforeApproval = seen.requests.length;
writeFileSync("interrupts.json", saved);

const stage = (mode) => {
  execFileSync(process.execPath, ["./resume-stage.mjs", mode], { stdio: "inherit" });
  const result = JSON.parse(readFileSync("stage-result.json", "utf8"));
  unlinkSync("stage-result.json");
  return result;
};
const approved = stage("approve");
const rejected = stage("reject");
const keyGone = stage("key-gone");
const credentialRefused = stage("credential-refused");
unlinkSync("interrupts.json");

// The standard library's fetch, paused on its own interrupt and resumed in
// this process. The host answers the request itself (host.mjs).
const fetchPaused = await viaFetch({ host });
if (!hasInterrupts(fetchPaused.data)) {
  throw new Error(`expected fetch to pause, got ${JSON.stringify(fetchPaused.data)}`);
}
const fetchSaved = JSON.stringify(fetchPaused.data);
const sentBeforeApproval = seen.requests.length;
const fetched = await respondToInterrupts(fetchPaused.data, [approve()], { invocation: { host } });
const stdlibFetch = {
  effect: fetchPaused.data[0].effect,
  savedTextHoldsTheKey: fetchSaved.includes(FIRST_KEY),
  reply: fetched.data,
  sentBeforeApproval,
  sent: seen.requests,
};

// A copy returned by a TypeScript function: no checkpoint is made.
const sentBeforeTypescript = seen.requests.length;
const typescriptRun = await viaTypescript({ host });
const typescriptCopy = {
  paused: hasInterrupts(typescriptRun.data),
  reply: typescriptRun.data,
  requestsSent: seen.requests.length - sentBeforeTypescript,
};

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      firstRun: {
        question: { effect: paused.data[0].effect, data: paused.data[0].data },
        credentialReads: firstRunReads,
        requestsBeforeApproval,
        savedTextHoldsTheKey: saved.includes(FIRST_KEY),
      },
      approved,
      rejected,
      keyGone,
      credentialRefused,
      stdlibFetch,
      typescriptCopy,
    },
    null,
    2,
  ),
);
