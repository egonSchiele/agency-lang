import { main, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";

// Each stream yields one text chunk, then waits until both streams have
// delivered their first chunk, then finishes. If one stream had to wait for
// the other to finish, neither would get past the wait: after a short limit
// the stream yields an error instead, and the result shows it.
const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const DONE = { output: "ok", toolCalls: [], model: "test", usage: USAGE, cost: COST };
const WAIT_LIMIT_MS = 2000;

let delivered = 0;
let bothDelivered;
const bothFirstChunks = new Promise((resolve) => {
  bothDelivered = resolve;
});

function waitedTooLong() {
  return new Promise((resolve) => setTimeout(() => resolve("timeout"), WAIT_LIMIT_MS));
}

const client = {
  async text() {
    return { success: true, value: DONE };
  },
  async *textStream() {
    yield { type: "text", text: "hello" };
    // The consumer asks for the next chunk only after the first was delivered.
    delivered += 1;
    if (delivered === 2) bothDelivered("both");
    const outcome = await Promise.race([bothFirstChunks, waitedTooLong()]);
    if (outcome === "timeout") {
      yield { type: "error", error: "the streams waited on each other" };
      return;
    }
    yield { type: "done", result: DONE };
  },
  async embed() {
    return { success: false, error: "this client does not embed" };
  },
};

__setLLMClient(client);

// The order of the two streams' chunks varies, so the result is each call's
// own sequence, in sorted order, and the number of calls.
const byCall = {};
await main({
  callbacks: {
    onStream: (data) => {
      byCall[data.callId] = [...(byCall[data.callId] ?? []), data.type];
    },
  },
});
writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      calls: Object.keys(byCall).length,
      sequences: Object.values(byCall)
        .map((types) => types.join(","))
        .sort(),
    },
    null,
    2,
  ),
);
