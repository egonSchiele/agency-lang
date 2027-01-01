// Pauses in this process with one credential, then resumes in new
// processes where the host holds a different one.
import {
  main,
  viaFetch,
  viaTypescript,
  everywhere,
  keyInTheQuestion,
  insideALongerString,
  hasInterrupts,
  approve,
  respondToInterrupts,
} from "./agent.js";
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
  sent: seen.requests.slice(sentBeforeApproval),
};

// A copy returned by a TypeScript function is saved as a reference too.
const typescriptPaused = await viaTypescript({ host });
const typescriptSaved = JSON.stringify(typescriptPaused.data);
const typescriptResumed = await respondToInterrupts(typescriptPaused.data, [approve()], {
  invocation: { host },
});
const typescriptCopy = {
  paused: hasInterrupts(typescriptPaused.data),
  savedTextHoldsTheKey: typescriptSaved.includes(FIRST_KEY),
  reply: typescriptResumed.data,
  sent: seen.requests.at(-1),
};

const references = (text) => text.split('"__nativeType":"Secret"').length - 1;

// The secret in a local, a record field, a list, a message, a finished
// branch's result and a paused branch's local, resumed in a new process
// where the key is different.
const everywherePaused = await everywhere({ host });
const everywhereSaved = JSON.stringify(everywherePaused.data);
writeFileSync("interrupts.json", everywhereSaved);
const everywhereResumed = stage("approve");
unlinkSync("interrupts.json");
const inEveryPart = {
  paused: hasInterrupts(everywherePaused.data),
  savedTextHoldsTheKey: everywhereSaved.includes(FIRST_KEY),
  // The global, the local, the field, two list items, the message, the
  // finished branch's result, and the paused branch's local.
  hasAReferenceForEachCopy: references(everywhereSaved) >= 8,
  messageIsAReference: everywhereSaved.includes('"role":"user","content":{"__nativeType":"Secret"'),
  resumed: everywhereResumed.data,
  credentialReads: everywhereResumed.credentialReads,
};

// The data of a question: a reference inside the checkpoint, the text
// beside it.
const questionPaused = await keyInTheQuestion({ host });
const questionData = {
  checkpointHoldsTheKey: JSON.stringify(questionPaused.data[0].checkpoint).includes(FIRST_KEY),
  shownToThePerson: questionPaused.data[0].data.key === `Bearer ${FIRST_KEY}`,
};

// A string that contains the secret is saved as it is.
const labelPaused = await insideALongerString({ host });
const labelResumed = await respondToInterrupts(labelPaused.data, [approve()], {
  invocation: { host },
});
const longerString = {
  savedTextHoldsTheKey: JSON.stringify(labelPaused.data).includes(FIRST_KEY),
  sameAfterResume: labelResumed.data,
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
      inEveryPart,
      questionData,
      longerString,
    },
    null,
    2,
  ),
);
