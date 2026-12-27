import { main, __setLLMClient, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { writeFileSync } from "node:fs";
import { ToolCall } from "smoltalk";

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const cost = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };

// The model calls the tool once, then answers.
const replies = [
  { output: null, toolCalls: [new ToolCall("call-1", "research", { topic: "inside a tool" })] },
  { output: "done", toolCalls: [] },
];
const client = {
  async text() {
    const reply = replies.shift();
    if (reply === undefined) {
      throw new Error("Unexpected model request.");
    }
    return { success: true, value: { ...reply, model: "test", usage, cost } };
  },
  async *textStream(config) {
    const result = await this.text(config);
    yield { type: "done", result: result.value };
  },
  async embed() {
    return { success: false, error: "not implemented" };
  },
};

__setLLMClient(client);
let result = await main();
const questions = [];
while (hasInterrupts(result.data)) {
  questions.push(...result.data.map((interrupt) => interrupt.message));
  const saved = JSON.parse(JSON.stringify(result.data));
  result = await respondToInterrupts(
    saved,
    saved.map(() => approve()),
  );
}
writeFileSync("__result.json", JSON.stringify({ ...result.data, questions }, null, 2));
