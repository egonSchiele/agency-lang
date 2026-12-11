// Statelog traces for the OTLP export's tests, built as events and read
// back through `readLogFiles`, so a test sees what a real read gives.
import * as fs from "fs";
import * as path from "path";

import { event } from "@/logsViewer/storyFixture.js";
import type { EventEnvelope } from "@/logsViewer/types.js";
import { readLogFiles, type LogTrace } from "@/logsRead/read.js";
import { tempDir } from "@/runDirectory/testFixtures.js";

/** When every fixture starts: 2026-12-10 12:00:00 UTC. */
export const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);

/** Text that is content: none of it may leave with `content: "none"`. */
export const CONTENT_STRINGS = [
  "SYSTEM-PROMPT-TEXT",
  "FIRST-QUESTION-TEXT",
  "FIRST-ANSWER-TEXT",
  "SECOND-QUESTION-TEXT",
  "notes-file-path.txt",
  "NOTE-CONTENT",
  "PAUSE-DATA",
  "APPROVAL-DATA",
  "APPROVAL-MESSAGE",
  "RATE-LIMIT-DETAIL",
  "FINAL-ANSWER-TEXT",
  "CANCELLED-PROMPT",
  "STATE-TEXT",
  "QUESTION-1-TEXT",
  "ANSWER-1-TEXT",
];

const MODEL = JSON.stringify("claude-sonnet-5-5");
const system = { role: "system", content: "SYSTEM-PROMPT-TEXT" };
const firstAsk = { role: "user", content: "FIRST-QUESTION-TEXT" };
const firstAnswer = { role: "assistant", content: "FIRST-ANSWER-TEXT" };
const secondAsk = { role: "user", content: "SECOND-QUESTION-TEXT" };
const readRequest = { id: "call_1", name: "read", arguments: { path: "notes-file-path.txt" } };
const askedToRead = { role: "assistant", content: "", toolCalls: [readRequest] };
const readResult = { role: "tool", name: "read", tool_call_id: "call_1", content: "NOTE-CONTENT" };

function at(seconds: number): number {
  return T0 + seconds * 1000;
}

function writer(threadCall: number): Record<string, unknown> {
  return { logWriter: "w1", threadIdentity: "main", threadLabel: "main", threadCall };
}

function usage(input: number, output: number): Record<string, unknown> {
  return {
    usage: { inputTokens: input, outputTokens: output, cachedInputTokens: 0 },
    cost: { totalCost: (input + output) / 1_000_000 },
  };
}

/** The first turn: one answered call, and a cancelled call beside it. */
function firstTurn(): EventEnvelope[] {
  return [
    event("agentStart", at(0), "A1", null, { entryNode: "main" }),
    event("agentName", at(0), "A1", null, { name: "perry" }),
    event("turnStart", at(0.1), "N1", "A1", { message: "FIRST-QUESTION-TEXT" }),
    event("promptStart", at(0.2), "C0", "N1", { model: MODEL, threadId: "t9" }),
    event("promptStart", at(0.2), "L1", "N1", { model: MODEL, threadId: "t0" }),
    event("promptCancelled", at(0.5), "C0", "N1", { threadId: "t9" }),
    event("promptCompletion", at(1), "L1", "N1", {
      ...writer(1),
      messages: [system, firstAsk],
      completion: { output: "FIRST-ANSWER-TEXT" },
      model: MODEL,
      timeTaken: 800,
      finishReason: "stop",
      threadId: "t0",
      ...usage(10, 2),
    }),
    event("interruptThrown", at(1.1), "N1", "A1", {
      interruptId: "pause1",
      interruptData: { secret: "PAUSE-DATA" },
    }),
    event("interruptResolved", at(1.1), "N1", "A1", {
      interruptId: "pause1",
      outcome: "propagated",
      resolvedBy: null,
    }),
    event("exitNode", at(1.2), "N1", "A1", { nodeId: "main" }),
  ];
}

/** The second turn, a minute later: a resumed run that reads a file after
 *  an approval (the run pauses and resumes in the middle), then fails one
 *  call and answers on the next. */
function secondTurn(): EventEnvelope[] {
  return [
    event("agentStart", at(60), "A2", null, { entryNode: "main" }),
    event("checkpointRestored", at(60), "A2", null, { checkpointId: "c1" }),
    event("turnStart", at(60.1), "N2", "A2", { message: "SECOND-QUESTION-TEXT" }),
    event("promptStart", at(60.2), "L2", "N2", { model: MODEL, threadId: "t0" }),
    event("promptCompletion", at(61), "L2", "N2", {
      ...writer(2),
      keptMessages: 2,
      newMessages: [firstAnswer, secondAsk],
      completion: { output: "", toolCalls: [readRequest] },
      model: MODEL,
      timeTaken: 700,
      finishReason: "tool_calls",
      threadId: "t0",
      ...usage(20, 5),
    }),
    event("toolCallStart", at(61.1), "T1", "L2", {
      toolName: "read",
      args: { path: "notes-file-path.txt" },
      toolCallId: "call_1",
      round: 0,
    }),
    event("interruptThrown", at(61.2), "T1", "L2", {
      interruptId: "i1",
      interruptData: { path: "notes-file-path.txt", note: "APPROVAL-DATA" },
    }),
    event("exitNode", at(61.3), "N2", "A2", { nodeId: "main" }),
    event("agentStart", at(90), "A3", null, { entryNode: "main" }),
    event("checkpointRestored", at(90), "A3", null, { checkpointId: "c2" }),
    event("handlerDecision", at(90.1), "T1", "L2", {
      interruptId: "i1",
      handlerIndex: 0,
      decision: "approve",
      interrupt: { effect: "std::read", message: "APPROVAL-MESSAGE" },
    }),
    event("interruptResolved", at(90.1), "T1", "L2", {
      interruptId: "i1",
      outcome: "approved",
      resolvedBy: "user",
      interrupt: {
        effect: "std::read",
        message: "APPROVAL-MESSAGE",
        data: { note: "APPROVAL-DATA" },
      },
    }),
    event("toolCall", at(90.2), "T1", "L2", {
      toolName: "read",
      args: { path: "notes-file-path.txt" },
      output: "NOTE-CONTENT",
      timeTaken: 100,
      toolCallId: "call_1",
      round: 0,
    }),
    event("promptStart", at(90.3), "L2", "N2", { model: MODEL, threadId: "t0" }),
    event("error", at(90.4), "L2", "N2", {
      errorType: "llmError",
      message: "RATE-LIMIT-DETAIL",
    }),
    event("promptStart", at(91), "L2", "N2", { model: MODEL, threadId: "t0" }),
    event("promptCompletion", at(92), "L2", "N2", {
      ...writer(3),
      keptMessages: 4,
      newMessages: [askedToRead, readResult],
      completion: { output: "FINAL-ANSWER-TEXT" },
      model: MODEL,
      timeTaken: 1000,
      finishReason: "stop",
      threadId: "t0",
      ...usage(30, 3),
    }),
    event("interruptThrown", at(92.1), "N2", "A3", {
      interruptId: "pause2",
      interruptData: { secret: "PAUSE-DATA" },
    }),
    event("interruptResolved", at(92.1), "N2", "A3", {
      interruptId: "pause2",
      outcome: "propagated",
      resolvedBy: null,
    }),
    event("exitNode", at(92.2), "N2", "A3", { nodeId: "main" }),
  ];
}

/** Two turns of one chat: `twoTurns.jsonl` in the plan. */
export function twoTurnEvents(): EventEnvelope[] {
  return [...firstTurn(), ...secondTurn()];
}

/** One turn whose tool runs a sub-agent that makes two calls. */
export function subAgentEvents(): EventEnvelope[] {
  const research = { id: "call_r", name: "research", arguments: { topic: "x" } };
  return [
    event("agentStart", at(0), "A1", null, { entryNode: "main" }),
    event("turnStart", at(0.1), "N1", "A1", { message: "ask" }),
    event("promptStart", at(0.2), "L1", "N1", { model: MODEL }),
    event("promptCompletion", at(1), "L1", "N1", {
      messages: [{ role: "user", content: "ask" }],
      completion: { output: "", toolCalls: [research] },
      model: MODEL,
      ...usage(5, 5),
    }),
    event("toolCallStart", at(1.1), "T1", "L1", {
      toolName: "research",
      args: { topic: "x" },
      toolCallId: "call_r",
    }),
    event("promptStart", at(1.2), "S1", "T1", { model: MODEL }),
    event("promptCompletion", at(2), "S1", "T1", {
      messages: [{ role: "user", content: "x" }],
      completion: { output: "one" },
      model: MODEL,
      ...usage(5, 5),
    }),
    event("promptStart", at(2.1), "S1", "T1", { model: MODEL }),
    event("promptCompletion", at(3), "S1", "T1", {
      messages: [{ role: "user", content: "x" }],
      completion: { output: "two" },
      model: MODEL,
      ...usage(5, 5),
    }),
    event("toolCall", at(3.1), "T1", "L1", {
      toolName: "research",
      args: { topic: "x" },
      output: "found",
      toolCallId: "call_r",
    }),
    event("promptStart", at(3.2), "L1", "N1", { model: MODEL }),
    event("promptCompletion", at(4), "L1", "N1", {
      messages: [{ role: "user", content: "ask" }],
      completion: { output: "done" },
      model: MODEL,
      ...usage(5, 5),
    }),
  ];
}

const JEV = JSON.stringify("jev-1.14");
const decisionState = { role: "user", content: "STATE-TEXT" };

/** One decision call of a block: `n` names its span and its question and
 *  answer, `request` the batch it went out in. */
function decisionCall(args: { n: number; start: number; end: number; request: string }): {
  start: EventEnvelope;
  end: EventEnvelope;
} {
  const span = `D${args.n}`;
  const question = { role: "user", content: `QUESTION-${args.n}-TEXT` };
  return {
    start: event("promptStart", at(args.start), span, "F1", {
      model: JEV,
      threadId: `t${args.n}`,
      usageKind: "decision",
    }),
    end: event("promptCompletion", at(args.end), span, "F1", {
      messages: [decisionState, question],
      completion: { output: `ANSWER-${args.n}-TEXT` },
      model: JEV,
      finishReason: "stop",
      threadId: `t${args.n}`,
      usageKind: "decision",
      decision: {
        state: [{ role: "user", content: "STATE-TEXT" }],
        questions: { answer: { type: "noul", instructions: `QUESTION-${args.n}-TEXT` } },
        answers: { answer: { type: "noul", noul: 0.9 } },
      },
      decisionRequest: args.request,
      ...usage(10, 1),
    }),
  };
}

/** One turn whose fork asks Jev four questions: three in request R1, all
 *  started and then all answered, as a batch logs them, and then, in a
 *  later round, one in request R2. */
export function decisionForkEvents(): EventEnvelope[] {
  const first = [1, 2, 3].map((n) => decisionCall({ n, start: 0.2, end: 1.5, request: "R1" }));
  const second = decisionCall({ n: 4, start: 2, end: 3, request: "R2" });
  return [
    event("agentStart", at(0), "A1", null, { entryNode: "main" }),
    event("agentName", at(0), "A1", null, { name: "perry" }),
    event("turnStart", at(0.1), "N1", "A1", { message: "ask" }),
    event("forkStart", at(0.15), "F1", "N1", { forkId: "f", mode: "all", branchCount: 3 }),
    ...first.map((call) => call.start),
    ...first.map((call) => call.end),
    second.start,
    second.end,
    event("forkEnd", at(3.1), "F1", "N1", { forkId: "f", mode: "all" }),
    event("exitNode", at(3.2), "N1", "A1", { nodeId: "main" }),
  ];
}

/** Writes the events as a log file and reads its one trace back. */
export async function traceOf(events: EventEnvelope[]): Promise<LogTrace> {
  const file = path.join(tempDir("otel-"), "statelog.jsonl");
  fs.writeFileSync(file, events.map((item) => JSON.stringify(item)).join("\n") + "\n");
  const read = await readLogFiles([file]);
  if (read.traces.length !== 1) {
    throw new Error(`expected one trace, read ${read.traces.length}`);
  }
  return read.traces[0];
}

/** The events without the ones `drop` picks. */
export function without(
  events: EventEnvelope[],
  drop: (item: EventEnvelope, index: number) => boolean,
): EventEnvelope[] {
  return events.filter((item, index) => !drop(item, index));
}
