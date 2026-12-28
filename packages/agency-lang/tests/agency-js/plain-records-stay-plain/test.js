// A record that a model wrote stays that record through every copy the
// runtime makes, and a real function beside it still works.
import {
  forked,
  fromChild,
  paused,
  pausedInFork,
  checkpointInVariable,
  schemaWithTagName,
  registersRecord,
  hasInterrupts,
  approve,
  respondToInterrupts,
} from "./agent.js";
import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { eachVerdict, records, verdict } from "./records.mjs";

async function pause(node, input) {
  const first = await node(input);
  if (!hasInterrupts(first.data)) {
    throw new Error(`expected a pause, got ${JSON.stringify(first.data)}`);
  }
  return first.data;
}

const saved = (interrupts) => JSON.parse(JSON.stringify(interrupts));

async function resume(interrupts, value, options) {
  const responses = interrupts.map(() => approve(value));
  return (await respondToInterrupts(interrupts, responses, options)).data;
}

const pausedVerdicts = (data) => ({
  global: verdict(data.global),
  local: verdict(data.local),
  bound: verdict(data.bound),
  answer: verdict(data.answer),
  real: data.real,
});

const setLocal = [{ op: "setLocal", name: "local", value: records }];
const schema = {
  type: "object",
  properties: { __nativeType: { type: "string" } },
  required: ["__nativeType"],
};

const result = {
  forked: eachVerdict((await forked(records)).data),
  fromChild: eachVerdict((await fromChild(records)).data),
  paused: pausedVerdicts(await resume(await pause(paused, records), records)),
  pausedThenSaved: pausedVerdicts(await resume(saved(await pause(paused, records)), records)),
  pausedInFork: eachVerdict(await resume(await pause(pausedInFork, records))),
  pausedInForkThenSaved: eachVerdict(await resume(saved(await pause(pausedInFork, records)))),
  edited: pausedVerdicts(
    await resume(await pause(paused, records), records, { edits: setLocal }),
  ).local,
  overridden: pausedVerdicts(
    await resume(saved(await pause(paused, records)), records, { overrides: { local: records } }),
  ).local,
  schemaWithTagName: await resume(saved(await pause(schemaWithTagName, schema))),
  registersRecord: await resume(await pause(registersRecord, records)),
};

const again = await resume(saved(await pause(checkpointInVariable, records)), "restore");
const restored = await resume(saved(again), "finish");
result.checkpointInVariable = { local: verdict(restored.local), real: restored.real };

// A Set and a Date saved with plain JSON.stringify and resumed in a process
// that never ran the node.
execFileSync(process.execPath, ["./native-stage.mjs", "pause"], { stdio: "inherit" });
execFileSync(process.execPath, ["./native-stage.mjs", "resume"], { stdio: "inherit" });
result.nativeValues = JSON.parse(readFileSync("native-result.json", "utf8"));
unlinkSync("native-interrupts.json");
unlinkSync("native-result.json");

writeFileSync("__result.json", JSON.stringify(result, null, 2));
