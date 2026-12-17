import { main, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";

const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };

const NOTE = "I'll check the docs.";
const ANSWER = "Water boils at 100 C.\n\nSource: https://example.com/boiling";

const askedForJson = [];

// A model that writes a note, then its answer in the shape it was asked for,
// with both in one string as some providers give them.
const client = {
  async text(config) {
    const asked = config.responseFormat !== undefined;
    askedForJson.push(asked);
    const output = NOTE + (asked ? JSON.stringify({ response: ANSWER }) : ANSWER);
    return {
      success: true,
      value: { output, toolCalls: [], model: "test", usage: USAGE, cost: COST },
    };
  },
  async *textStream(config) {
    const reply = await this.text(config);
    yield { type: "done", result: reply.value };
  },
  async embed() {
    return { success: false, error: "embed not implemented" };
  },
};

__setLLMClient(client);

const result = await main();

writeFileSync("__result.json", JSON.stringify({ askedForJson, answer: result.data }, null, 2));
