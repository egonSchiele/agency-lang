// A resumed call gets its own saved frame (issue #1726). Each case runs a
// node, approves every question it stops at, and records the questions,
// what the program did, and how it ended. The checkpoint goes through JSON
// each time, as it does when a person answers later.
import * as agent from "./agent.js";
import { events } from "./helpers.mjs";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

// How many times the current case has called the stub model.
let modelCalls = 0;

const throughJson = (value) => JSON.parse(JSON.stringify(value));

async function play(node) {
  events.length = 0;
  modelCalls = 0;
  const asked = [];
  let result = await node();
  while (agent.hasInterrupts(result.data)) {
    asked.push(result.data.map((interrupt) => interrupt.message));
    const interrupts = throughJson(result.data);
    result = await agent.respondToInterrupts(
      interrupts,
      interrupts.map(() => agent.approve()),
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
// Asks for the one tool it was given, then answers.
agent.__setLLMClient({
  async text(config) {
    modelCalls += 1;
    return modelCalls === 1
      ? reply({ toolCalls: [new ToolCall("c1", config.tools[0].name, {})] })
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
  const paused = throughJson((await agent.greets()).data);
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

const results = {
  inNode: await play(agent.inNode),
  inTool: await play(agent.inTool),
  whileInTool: await play(agent.whileInTool),
  inFork: await play(agent.inFork),
  helperLoops: await play(agent.helperLoops),
  helperSteps: await play(agent.helperSteps),
  inCatch: await play(agent.inCatch),
  inArgument: await play(agent.inArgument),
  helperCallsThenAsks: await play(agent.helperCallsThenAsks),
  helperAsksHandler: await play(agent.helperAsksHandler),
  callInMessage: await play(agent.callInMessage),
  afterAnd: await play(agent.afterAnd),
  handlerFirst: await play(agent.handlerFirst),
  onePauses: await play(agent.onePauses),
  inBranchesOfSecondCall: await play(agent.inBranchesOfSecondCall),
  helperSkips: await play(agent.helperSkips),
  helperAsksInstead: await play(agent.helperAsksInstead),
  handlerCalls: await play(agent.handlerCalls),
  handlerChangesItsMind: await play(agent.handlerChangesItsMind),
  callbackCalls: await play(agent.callbackCalls),
  oldCheckpoint: await oldCheckpoint(),
  walks: await play(agent.walks),
};

writeFileSync("__result.json", JSON.stringify(results, null, 2));
