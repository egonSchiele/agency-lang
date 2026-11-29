import { main, pausesAtTheLearn, hasInterrupts, __setLLMClient } from "./agent.js";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ToolCall } from "smoltalk";

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const cost = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const series = resolve("tools/series.agency");

// One entry per model request, in order: a tool call, or the text of a reply.
const script = [
  // main
  { name: "learn", args: { file: series, names: ["seriesInfo"] } },
  "learned and answered",
  // pausesAtTheLearn: the learn stops at its std::run
  { name: "learn", args: { file: series, names: ["seriesInfo"] } },
  "answered after the resume",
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

// The pause, as another process would get it: through JSON, answered by a
// fresh copy of the program.
const paused = await pausesAtTheLearn();
const pausedOnTheLearn =
  hasInterrupts(paused.data) &&
  paused.data.length === 1 &&
  paused.data[0].effect === "std::run" &&
  paused.data[0].data.function === "<inspect>";
const requestsBeforeResume = requests.length;
let resumed = { data: "the run did not pause on the learn" };
if (pausedOnTheLearn) {
  const fresh = await import("./agent.js?fresh");
  fresh.__setLLMClient(client);
  const copy = JSON.parse(JSON.stringify(paused.data));
  resumed = await fresh.respondToInterrupts(copy, [fresh.approve()]);
}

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
      pausedOnTheLearn,
      requestsBeforeResume,
      resumedReply: resumed.data,
      afterResumeOffers: ["elapsedTime", "learn", "seriesInfo"].every((name) =>
        offers(requestsBeforeResume, name),
      ),
      requestCount: requests.length,
    },
    null,
    2,
  ),
);
