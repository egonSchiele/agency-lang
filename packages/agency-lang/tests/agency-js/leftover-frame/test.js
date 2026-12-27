// A resumed call gets its own saved frame, and keeps the arguments it
// paused with (issue #1726). Each case runs a node, approves every
// question it stops at, and records the questions, what the program did,
// and how it ended. The checkpoint goes through JSON each time, as it does
// when a person answers later.
import * as agent from "./agent.js";
import { events } from "./helpers.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { ToolCall } from "smoltalk";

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

const reply = (fields) => ({
  success: true,
  value: {
    output: null,
    toolCalls: [],
    model: "test",
    usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
    cost: { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" },
    ...fields,
  },
});
let modelCalls = 0;
agent.__setLLMClient({
  async text() {
    modelCalls += 1;
    return modelCalls === 1
      ? reply({ toolCalls: [new ToolCall("c1", "saveDrafts", {})] })
      : reply({ output: "saved" });
  },
  async *textStream(config) {
    yield { type: "done", result: (await this.text(config)).value };
  },
  async embed() {
    return { success: false, error: "not supported" };
  },
});

async function oldCheckpoint() {
  const paused = throughJson((await agent.edited()).data);
  for (const interrupt of paused) {
    delete interrupt.checkpoint.format;
  }
  try {
    await agent.respondToInterrupts(paused, [agent.approve()]);
    return "resumed";
  } catch (error) {
    return `${error.name}: ${error.message}`;
  }
}

const store = mkdtempSync(path.join(tmpdir(), "leftover-frame-"));
const writeVisits = (data) => writeFileSync(path.join(store, "visits.json"), JSON.stringify(data));

const results = {};
try {
  results.inNode = await play(agent.inNode);
  results.inTool = await play(agent.inTool);
  results.inFork = await play(agent.inFork);
  results.helperLoops = await play(agent.helperLoops);
  results.helperSteps = await play(agent.helperSteps);
  results.inCatch = await play(agent.inCatch);
  results.helperSkips = await play(agent.helperSkips);
  results.helperAsksInstead = await play(agent.helperAsksInstead);
  results.handlerCalls = await play(agent.handlerCalls);
  results.callbackCalls = await play(agent.callbackCalls);

  const folder = await play(agent.relativeFolder);
  results.relativeFolder = { ...folder, ended: path.basename(folder.ended.trim()) };
  results.reassigned = await play(agent.reassigned);
  results.gathers = await play(agent.gathers);
  results.adds = await play(agent.adds);
  results.blockReassigns = await play(agent.blockReassigns);

  results.edited = await play(agent.edited, {
    edits: [{ op: "setArg", frame: { scope: "greet" }, name: "name", value: "Grace" }],
  });
  results.restored = await play(agent.restored);
  results.oldCheckpoint = await oldCheckpoint();

  writeVisits({ n: 1 });
  results.updates = await play(agent.updates, { args: [store] });
  results.updatesAfterAChange = await play(agent.updates, {
    args: [store],
    beforeAnswer: () => writeVisits({ n: 50 }),
  });
  results.walks = await play(agent.walks);
} finally {
  rmSync(store, { recursive: true });
}

writeFileSync("__result.json", JSON.stringify(results, null, 2));
