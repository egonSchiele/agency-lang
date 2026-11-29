import { main, __setLLMClient } from "./agent.js";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ToolCall } from "smoltalk";

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const cost = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const series = resolve("tools/series.agency");

// One entry per model request, in order: a tool call, or the text of a reply.
const script = [
  { name: "learn", args: { file: series, names: ["seriesInfo"] } },
  "learned and answered",
];
const requests = [];
const client = {
  async text(config) {
    requests.push({ tools: config.tools.map((tool) => tool.name) });
    const step = script[requests.length - 1];
    if (step === undefined) {
      throw new Error("The brain made an unexpected model request.");
    }
    return {
      success: true,
      value: {
        output: typeof step === "string" ? step : null,
        toolCalls:
          typeof step === "string"
            ? []
            : [new ToolCall(`call-${requests.length}`, step.name, step.args)],
        model: "test",
        usage,
        cost,
      },
    };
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
const offers = (index, name) => requests[index]?.tools.includes(name) ?? false;

const reply = await main();

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      reply: reply.data,
      firstOffersLearn: offers(0, "learn"),
      firstOffersCoordinatorTools: offers(0, "researchAgent") && offers(0, "elapsedTime"),
      afterLearnOffersCoordinatorTools: offers(1, "researchAgent") && offers(1, "elapsedTime"),
      afterLearnOffersLearn: offers(1, "learn"),
      afterLearnOffersLearned: offers(1, "seriesInfo"),
      requestCount: requests.length,
    },
    null,
    2,
  ),
);
