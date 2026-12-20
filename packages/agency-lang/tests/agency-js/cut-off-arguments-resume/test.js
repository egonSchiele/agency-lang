import {
  pauseBesideCutOff,
  hasInterrupts,
  approve,
  respondToInterrupts,
  __setLLMClient,
} from "./agent.js";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const CUT_OFF_TEXT = '{"text":"It was a dark';
// COUPLING: must match FAULT_MESSAGES in lib/runtime/toolLoopGuards.ts.
const REFUSAL = "Error: the reply reached the output limit while writing the arguments for note";

const cutOffNote = (id) => new ToolCall(id, "note", CUT_OFF_TEXT);
const script = [
  { toolCalls: [new ToolCall("c1", "askFirst", {}), cutOffNote("c2")], stopReason: "length" },
  // Two more cut-off rounds stay under the limit of three in a row, because
  // the first round also had a good call.
  { toolCalls: [cutOffNote("c3")], stopReason: "length" },
  { toolCalls: [cutOffNote("c4")], stopReason: "length" },
  { output: "done", stopReason: "stop" },
];

const requests = [];
const client = {
  async text(config) {
    requests.push(config.messages.map((message) => message.toJSON()));
    const turn = script[requests.length - 1];
    return {
      success: true,
      value: {
        output: turn.output ?? null,
        toolCalls: turn.toolCalls ?? [],
        model: "test",
        stopReason: turn.stopReason,
        usage: USAGE,
        cost: COST,
      },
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

const paused = await pauseBesideCutOff();
const final = await respondToInterrupts(paused.data, [approve()]);
const repliesTo = (id) =>
  requests.at(-1).filter((message) => message.role === "tool" && message.tool_call_id === id);

const out = {
  paused: hasInterrupts(paused.data),
  result: final.data,
  requests: requests.length,
  goodCallReplies: repliesTo("c1").map((message) => message.content),
  cutOffCallRefusedOnce: ["c2", "c3", "c4"].map(
    (id) => repliesTo(id).length === 1 && repliesTo(id)[0].content.startsWith(REFUSAL),
  ),
};
writeFileSync("__result.json", JSON.stringify(out, null, 2));
