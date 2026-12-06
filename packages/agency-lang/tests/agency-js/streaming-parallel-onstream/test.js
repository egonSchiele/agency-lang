import { main, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";

// The listener stays busy on each stream's first chunk until both streams
// have delivered one, so the two callbacks run at the same time. If one
// stream had to wait for the other, the listener gives up after a short
// limit and records it. If the two calls shared one run, the second
// callback would throw RunInUseError and the run would fail.
const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const DONE = { output: "ok", toolCalls: [], model: "test", usage: USAGE, cost: COST };
const WAIT_LIMIT_MS = 2000;

let arrived = 0;
let bothArrived;
const bothFirstChunks = new Promise((resolve) => {
  bothArrived = resolve;
});

function waitedTooLong() {
  return new Promise((resolve) => setTimeout(() => resolve("waited"), WAIT_LIMIT_MS));
}

const client = {
  async text() {
    return { success: true, value: DONE };
  },
  // Each stream sends its own prompt ("first" or "second") as its text, so
  // the listener knows which branch a chunk belongs to.
  async *textStream(config) {
    yield { type: "text", text: config.messages[config.messages.length - 1].content };
    yield { type: "done", result: DONE };
  },
  async embed() {
    return { success: false, error: "this client does not embed" };
  },
};

__setLLMClient(client);

// The order of the two streams' chunks varies, so the result is each call's
// own sequence, in sorted order.
const byCall = {};
const threadsByCall = {};
const threadByPrompt = {};
const result = await main({
  callbacks: {
    onStream: async (data) => {
      let entry = data.type;
      if (data.type === "text") {
        threadByPrompt[data.text] = data.threadId;
        arrived += 1;
        if (arrived === 2) bothArrived("together");
        entry = await Promise.race([bothFirstChunks, waitedTooLong()]);
      }
      byCall[data.callId] = [...(byCall[data.callId] ?? []), entry];
      threadsByCall[data.callId] = data.threadId;
    },
  },
});

// Each branch's thread, as `currentThreadId()` gave it there, is the thread
// its own stream's chunks named. The two branches run on different threads.
const [firstThread, secondThread] = result.data;
const chunkThreads = Object.values(threadsByCall);
writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      calls: Object.keys(byCall).length,
      sequences: Object.values(byCall)
        .map((entries) => entries.join(","))
        .sort(),
      threadsAreSlugs: chunkThreads.every((id) => /^t\d+$/.test(id)),
      branchThreadsDiffer: firstThread !== secondThread,
      threadsMatchBranches:
        threadByPrompt.first === firstThread && threadByPrompt.second === secondThread,
    },
    null,
    2,
  ),
);
