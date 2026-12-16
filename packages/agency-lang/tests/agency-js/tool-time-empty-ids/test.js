import { main, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

// Gemini sends tool calls with no id, so the first call of every round has
// the same slug. Each call's time is still its own: the quick tool in the
// second round must not carry the slow tool's time from the first.

const SLOW_TOOL_MS = 300;

// One tool call per round, each with an empty id, then a reply.
const ROUNDS = ["slowTool", "quickTool"];

let callIndex = 0;
const SYNTHETIC_USAGE = {
  inputTokens: 1,
  outputTokens: 1,
  cachedInputTokens: 0,
  totalTokens: 2,
};
const SYNTHETIC_COST = {
  inputCost: 0,
  outputCost: 0,
  totalCost: 0,
  currency: "USD",
};

const llmClient = {
  async text() {
    const toolName = ROUNDS[callIndex++];
    return {
      success: true,
      value: {
        output: toolName === undefined ? "done" : null,
        toolCalls: toolName === undefined ? [] : [new ToolCall("", toolName, {})],
        model: "test",
        usage: SYNTHETIC_USAGE,
        cost: SYNTHETIC_COST,
      },
    };
  },
  async *textStream(config) {
    const result = await this.text(config);
    if (result.success) {
      yield { type: "done", result: result.value };
    } else {
      yield { type: "error", error: result.error };
    }
  },
  async embed() {
    return { success: false, error: "not supported" };
  },
};

__setLLMClient(llmClient);

const ends = [];
const callbacks = {
  onToolCallEnd: ({ toolName, timeTaken, toolCallId }) =>
    ends.push({ toolName, timeTaken, toolCallId }),
};
const final = await main({ callbacks });
const quick = ends.find((end) => end.toolName === "quickTool");

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      finalData: final.data,
      tools: ends.map((end) => end.toolName),
      // An empty id is told as none, so nobody matches two calls by it.
      tellsNoId: ends.every((end) => end.toolCallId === undefined),
      quickToolHasOnlyItsOwnTime: quick !== undefined && quick.timeTaken < SLOW_TOOL_MS,
    },
    null,
    2,
  ),
);
