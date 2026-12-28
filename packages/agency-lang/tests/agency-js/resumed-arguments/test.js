// A resumed function keeps the arguments it paused with. Each case runs a
// node, approves every question it stops at, and records the questions,
// what the program did, and how it ended. The checkpoint goes through JSON
// each time, as it does when a person answers later.
import * as agent from "./agent.js";
import { events } from "./helpers.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const throughJson = (value) => JSON.parse(JSON.stringify(value));

async function play(node, { args = [], beforeAnswer = () => {}, edits } = {}) {
  events.length = 0;
  const asked = [];
  let result = await node(...args);
  while (agent.hasInterrupts(result.data)) {
    asked.push(result.data.map((interrupt) => interrupt.message));
    beforeAnswer();
    const interrupts = throughJson(result.data);
    result = await agent.respondToInterrupts(
      interrupts,
      interrupts.map(() => agent.approve()),
      { edits },
    );
  }
  const ended = result.data?.success === false ? { failed: result.data.error } : result.data;
  return { asked, did: [...events], ended: ended ?? null };
}

const store = mkdtempSync(path.join(tmpdir(), "resumed-arguments-"));
const writeVisits = (data) => writeFileSync(path.join(store, "visits.json"), JSON.stringify(data));

const results = {};
try {
  const folder = await play(agent.folder, { args: [path.resolve("sub")] });
  results.folder = { ...folder, ended: path.basename(folder.ended.trim()) };
  results.reassigned = await play(agent.reassigned);
  results.gathers = await play(agent.gathers);
  results.adds = await play(agent.adds);
  results.blockReassigns = await play(agent.blockReassigns);

  results.edited = await play(agent.edited, {
    edits: [{ op: "setArg", frame: { scope: "greet" }, name: "name", value: "Grace" }],
  });
  results.callerEdited = await play(agent.callerEdited, {
    edits: [{ op: "setLocal", frame: { scope: "callerEdited" }, name: "name", value: "Grace" }],
  });
  results.restored = await play(agent.restored);
  results.liveInside = await play(agent.liveInside);
  results.liveUnchanged = await play(agent.liveUnchanged);

  writeVisits({ n: 1 });
  results.updates = await play(agent.updates, { args: [store] });
  results.updatesAfterAChange = await play(agent.updates, {
    args: [store],
    beforeAnswer: () => writeVisits({ n: 50 }),
  });
} finally {
  rmSync(store, { recursive: true });
}

writeFileSync("__result.json", JSON.stringify(results, null, 2));
