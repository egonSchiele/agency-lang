import { main, hasInterrupts, approve, respondToInterrupts, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

// A tool that pauses for an approval partway through reports the time of
// every pass in onToolCallEnd, not only the pass after the approval, and
// never the wait for the approval itself.

const WORK_BEFORE_PAUSE_MS = 300;
const APPROVAL_WAIT_MS = 1500;
const TIMER_MARGIN_MS = 50;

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
    const idx = callIndex++;
    const toolCalls = idx === 0 ? [new ToolCall("c1", "workThenAsk", {})] : [];
    return {
      success: true,
      value: {
        output: idx === 0 ? null : "done",
        toolCalls,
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

const times = [];
// The start is told before the pause and the end after it, with one id.
const ids = { start: [], end: [] };
const callbacks = {
  onToolCallStart: ({ toolCallId }) => ids.start.push(toolCallId),
  onToolCallEnd: ({ timeTaken, toolCallId }) => {
    times.push(timeTaken);
    ids.end.push(toolCallId);
  },
};
const initial = await main({ callbacks });
if (!hasInterrupts(initial.data)) {
  throw new Error(`Expected an interrupt from workThenAsk, got: ${JSON.stringify(initial.data)}`);
}
// The person takes a while to answer.
await new Promise((resolve) => setTimeout(resolve, APPROVAL_WAIT_MS));
const final = await respondToInterrupts(initial.data, [approve()], { metadata: { callbacks } });

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      finalData: final.data,
      ends: times.length,
      ids,
      // A margin: Node's timers can fire a fraction early. The old code
      // reported about 50ms, so it still fails.
      countsWorkBeforeThePause: times[0] >= WORK_BEFORE_PAUSE_MS - TIMER_MARGIN_MS,
      leavesOutTheWait: times[0] < APPROVAL_WAIT_MS,
    },
    null,
    2,
  ),
);
