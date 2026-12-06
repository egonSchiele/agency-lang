import { main, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

// Every stream sends the prompt that started its conversation ("main",
// "alpha" or "beta") as its text, which is how the listener knows whose
// chunk it has. The listener stays busy on each tool's first chunk until
// both tools have delivered one, so both tools have their threads open at
// the same time.
const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const WAIT_LIMIT_MS = 2000;

function done(output, toolCalls = []) {
  return { output, toolCalls, model: "test", usage: USAGE, cost: COST };
}

// What each tool returned, by tool name, read from the tool messages of the
// main call's second request.
const toolReturned = {};

function toolCallsFor(messages) {
  const results = messages.filter((message) => message.role === "tool");
  if (results.length === 0) {
    return [new ToolCall("call_alpha", "alpha", {}), new ToolCall("call_beta", "beta", {})];
  }
  for (const result of results) {
    toolReturned[result.name] = result.content;
  }
  return [];
}

const client = {
  async text() {
    return { success: false, error: "every call in this test streams" };
  },
  async *textStream(config) {
    const prompt = config.messages.find((message) => message.role === "user").content;
    yield { type: "text", text: prompt };
    const toolCalls = prompt === "main" ? toolCallsFor(config.messages) : [];
    yield { type: "done", result: done("ok", toolCalls) };
  },
  async embed() {
    return { success: false, error: "this client does not embed" };
  },
};

__setLLMClient(client);

let arrived = 0;
let bothArrived;
const bothFirstChunks = new Promise((resolve) => {
  bothArrived = resolve;
});

function waitedTooLong() {
  return new Promise((resolve) => setTimeout(() => resolve("waited"), WAIT_LIMIT_MS));
}

const chunkIdentity = {};
const chunkThread = {};
const toolWaits = [];
const result = await main({
  callbacks: {
    onStream: async (data) => {
      if (data.type !== "text") return;
      chunkIdentity[data.text] = data.threadIdentity;
      chunkThread[data.text] = data.threadId;
      if (data.text === "main") return;
      arrived += 1;
      if (arrived === 2) bothArrived("together");
      toolWaits.push(await Promise.race([bothFirstChunks, waitedTooLong()]));
    },
  },
});

const identities = [chunkIdentity.main, chunkIdentity.alpha, chunkIdentity.beta];
writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      toolWaits,
      // The reason the identity exists: the two tools' thread ids are equal.
      toolThreadIdsCollide: chunkThread.alpha === chunkThread.beta,
      identitiesAreSet: identities.every((id) => typeof id === "string" && id.length > 0),
      identitiesDiffer: identities.filter((id, i) => identities.indexOf(id) === i).length === 3,
      mainMatches: chunkIdentity.main === result.data,
      alphaMatches: chunkIdentity.alpha === toolReturned.alpha,
      betaMatches: chunkIdentity.beta === toolReturned.beta,
    },
    null,
    2,
  ),
);
