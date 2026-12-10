import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { event } from "@/logsViewer/storyFixture.js";
import type { EventEnvelope } from "@/logsViewer/types.js";
import { tempDir } from "@/runDirectory/testFixtures.js";
import { threeCallLines } from "@/statelog/threadMessages/testFixtures.js";

import {
  logEntryRaw,
  logTranscript,
  logTurnStarts,
  readLogFiles,
  type LogEntry,
  type LogTrace,
} from "./public.js";

const system = { role: "system", content: "You are Perry." };
const ask = { role: "user", content: "What preset am I running?" };
const request = { id: "c1", name: "listPresets", arguments: {} };
const asked = { role: "assistant", content: "", toolCalls: [request] };
const answered = { role: "tool", name: "listPresets", tool_call_id: "c1", content: "glm" };
const titlePrompt = { role: "user", content: "Write a title for this conversation" };

function mainCall(at: number, messages: unknown[], completion: Record<string, unknown>) {
  return event("promptCompletion", at, "L", null, {
    threadIdentity: "main",
    threadLabel: "main",
    model: "glm",
    timeTaken: 700,
    messages,
    completion,
    usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 10 },
    cost: { totalCost: 0.002 },
  });
}

/** The spec's example: `main` asks `listPresets`, and `sessionTitle` names
 *  the chat. */
function exampleEvents(toolOutput: unknown = { success: true, value: { active: "glm" } }) {
  return [
    event("turnStart", 50, null, null, { message: ask.content }),
    mainCall(100, [system, ask], { output: "", toolCalls: [request] }),
    event("toolCallStart", 101, "tool", "L", { toolName: "listPresets", args: {} }),
    event("toolCall", 103, "tool", "L", {
      toolName: "listPresets",
      output: toolOutput,
      timeTaken: 2,
    }),
    mainCall(200, [system, ask, asked, answered], { output: "You're running glm." }),
    event("promptCompletion", 300, "T", null, {
      threadIdentity: "title",
      threadLabel: "sessionTitle",
      timeTaken: 719,
      messages: [titlePrompt],
      completion: { output: '{"title":"Checking the preset"}' },
    }),
  ];
}

describe("logTranscript", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir("logs-transcript-");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function traceOf(lines: string[]): Promise<LogTrace> {
    const file = path.join(dir, "log.jsonl");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    return (await readLogFiles([file])).traces[0];
  }

  const traceFrom = (events: EventEnvelope[]) =>
    traceOf(events.map((each) => JSON.stringify(each)));

  function entriesOf(trace: LogTrace): LogEntry[] {
    return logTranscript(trace).flatMap((thread) => thread.entries);
  }

  it("groups entries by thread in order of first entry", async () => {
    const threads = logTranscript(await traceFrom(exampleEvents()));
    expect(threads.map((thread) => thread.label)).toEqual(["main", "sessionTitle"]);
    expect(threads.map((thread) => thread.entries.map((entry) => entry.kind))).toEqual([
      ["system", "user", "llmCall", "tool", "llmCall"],
      ["prompt", "llmCall"],
    ]);
  });

  it("numbers calls across the trace", async () => {
    const calls = entriesOf(await traceFrom(exampleEvents())).flatMap((entry) =>
      entry.kind === "llmCall" ? [entry.callNumber] : [],
    );
    expect(calls).toEqual([1, 2, 3]);
  });

  it("gives an LLM call its measurements and requests", async () => {
    const [first] = entriesOf(await traceFrom(exampleEvents())).filter(
      (entry) => entry.kind === "llmCall",
    );
    expect(first).toMatchObject({
      kind: "llmCall",
      model: "glm",
      durationMs: 700,
      inputTokens: 150,
      outputTokens: 10,
      costUsd: 0.002,
      toolRequests: [{ name: "listPresets", args: {} }],
      inputMissing: false,
    });
  });

  it("tells the person's message from a prompt the program wrote", async () => {
    const entries = entriesOf(await traceFrom(exampleEvents()));
    expect(entries.find((entry) => entry.kind === "user")).toMatchObject({ text: ask.content });
    expect(entries.find((entry) => entry.kind === "prompt")).toMatchObject({
      text: titlePrompt.content,
      promptTo: "sessionTitle",
    });
  });

  it("a later turn is one user entry", async () => {
    const second = { role: "user", content: "And the effort?" };
    const reply = { role: "assistant", content: "You're running glm." };
    const events = [
      ...exampleEvents().slice(0, 5),
      event("turnStart", 600_000, null, null, { message: second.content }),
      event("promptCompletion", 605_000, "L2", null, {
        threadIdentity: "main",
        threadLabel: "main",
        messages: [system, ask, asked, answered, reply, second],
        completion: { output: "High." },
      }),
    ];
    const users = entriesOf(await traceFrom(events)).filter((entry) => entry.kind === "user");
    expect(users.map((entry) => ("text" in entry ? entry.text : undefined))).toEqual([
      ask.content,
      second.content,
    ]);
  });

  it("a block with no thread of its own joins the thread it lands beside", async () => {
    const events = [
      ...exampleEvents().slice(0, 5),
      event("error", 250, null, null, { message: "hook failed", errorType: "runtimeError" }),
      ...exampleEvents().slice(5),
    ];
    const threads = logTranscript(await traceFrom(events));
    expect(threads.map((thread) => thread.label)).toEqual(["main", "sessionTitle"]);
    const notes = threads.flatMap((thread) =>
      thread.entries.flatMap((entry) => (entry.kind === "note" ? [thread.label] : [])),
    );
    expect(notes).toHaveLength(1);
  });

  it("entries keep transcript order inside a thread", async () => {
    for (const thread of logTranscript(await traceFrom(exampleEvents()))) {
      const times = thread.entries.map((entry) => entry.at);
      expect(times).toEqual([...times].sort((left, right) => left - right));
    }
  });

  it("entry ids are the blocks' ids, and a system prompt is on its call's row", async () => {
    const entries = entriesOf(await traceFrom(exampleEvents()));
    const ids = entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    const systemEntry = entries.find((entry) => entry.kind === "system");
    const firstCall = entries.find((entry) => entry.kind === "llmCall");
    expect(systemEntry?.rowId).toBeDefined();
    expect(systemEntry?.rowId).toBe(firstCall?.rowId);
  });

  describe("tools", () => {
    it("unwraps a success result to its value", async () => {
      const tool = entriesOf(await traceFrom(exampleEvents())).find(
        (entry) => entry.kind === "tool",
      );
      expect(tool).toMatchObject({
        kind: "tool",
        name: "listPresets",
        status: "completed",
        durationMs: 2,
        args: {},
        result: { kind: "json", value: { active: "glm" } },
        errors: [],
      });
    });

    it("keeps a plain text result as text", async () => {
      const tool = entriesOf(await traceFrom(exampleEvents("glm is active"))).find(
        (entry) => entry.kind === "tool",
      );
      expect(tool).toMatchObject({ result: { kind: "text", text: "glm is active" } });
    });

    it("marks a failed tool and keeps its error", async () => {
      const events = [
        ...exampleEvents().slice(0, 3),
        event("error", 102, "tool", "L", {
          errorType: "toolError",
          message: "no presets file",
          functionName: "listPresets",
        }),
      ];
      const tool = entriesOf(await traceFrom(events)).find((entry) => entry.kind === "tool");
      expect(tool).toMatchObject({
        status: "failed",
        errors: ["no presets file"],
        result: { kind: "none" },
      });
    });

    it("marks a tool that never finished", async () => {
      const tool = entriesOf(await traceFrom(exampleEvents().slice(0, 3))).find(
        (entry) => entry.kind === "tool",
      );
      expect(tool).toMatchObject({ status: "unfinished", result: { kind: "none" } });
    });
  });

  it("duplicate thread labels are told apart", async () => {
    const call = (span: string, at: number, identity: string) =>
      event("promptCompletion", at, span, null, {
        threadIdentity: identity,
        threadLabel: "x",
        messages: [{ role: "user", content: `hi ${identity}` }],
        completion: { output: "ok" },
      });
    const threads = logTranscript(await traceFrom([call("A", 100, "a"), call("B", 200, "b")]));
    expect(threads.map((thread) => thread.label)).toEqual(["x", "x #2"]);
  });

  describe("usage", () => {
    const call = (fields: Record<string, unknown>) =>
      event("promptCompletion", 100, "L", null, {
        threadIdentity: "main",
        threadLabel: "main",
        model: "glm",
        messages: [system, ask],
        completion: { output: "hi" },
        ...fields,
      });
    const callOf = async (fields: Record<string, unknown>) =>
      entriesOf(await traceFrom([call(fields)])).find((entry) => entry.kind === "llmCall");

    it("splits a call's input tokens", async () => {
      const usage = {
        inputTokens: 10,
        cachedInputTokens: 20,
        cacheCreationInputTokens: 5,
        outputTokens: 7,
        totalTokens: 42,
      };
      expect(await callOf({ usage, usageReported: true })).toMatchObject({
        freshInputTokens: 10,
        cacheReadTokens: 20,
        cacheWriteTokens: 5,
        inputTokens: 35,
        outputTokens: 7,
        reportedTotalTokens: 42,
        tokensReported: true,
      });
    });

    it("clamps fresh input at zero", async () => {
      expect(await callOf({ usage: { inputTokens: -3, outputTokens: 1 } })).toMatchObject({
        freshInputTokens: 0,
      });
    });

    it("has no reported total when the provider gave none", async () => {
      expect(await callOf({ usage: { inputTokens: 3, outputTokens: 1 } })).toMatchObject({
        reportedTotalTokens: null,
        tokensReported: true,
      });
    });

    it("marks a call with no cost unpriced", async () => {
      expect(await callOf({})).toMatchObject({ priced: false, costUsd: 0 });
      expect(await callOf({ cost: { totalCost: 0 } })).toMatchObject({
        priced: true,
        costUsd: 0,
      });
      expect(await callOf({ cost: { totalCost: 0.5 } })).toMatchObject({ priced: true });
    });

    it("treats legacy all-zero usage as unreported", async () => {
      const zeros = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
      expect(await callOf({ usage: zeros })).toMatchObject({ tokensReported: false });
      expect(await callOf({ usage: zeros, usageReported: true })).toMatchObject({
        tokensReported: true,
      });
      expect(
        await callOf({ usage: { inputTokens: 4, outputTokens: 2 }, usageReported: false }),
      ).toMatchObject({ tokensReported: false });
      expect(await callOf({})).toMatchObject({ tokensReported: false });
    });

    it("places a call at its completion", async () => {
      const entry = await callOf({ timeTaken: 700 });
      expect(entry?.at).toBe(100);
    });
  });

  describe("source ids", () => {
    const distinct = (ids: string[]) => ids.filter((id, index) => ids.indexOf(id) === index);
    const idsOf = (trace: LogTrace) =>
      entriesOf(trace).flatMap((entry) =>
        entry.kind === "llmCall" || entry.kind === "tool" ? [entry.sourceId] : [],
      );

    it("keeps source ids across reads", async () => {
      const lines = threeCallLines({ trace: "T" });
      const whole = idsOf(await traceOf(lines));
      const tail = idsOf(await traceOf(lines.slice(1)));
      expect(whole).toHaveLength(3);
      expect(distinct(whole)).toHaveLength(3);
      expect(tail).toEqual(whole.slice(1));
    });

    it("keeps turn start ids across reads, and adds none", async () => {
      const lines = exampleEvents().map((each) => JSON.stringify(each));
      const second = event("turnStart", 600_000, null, null, { message: "And the effort?" });
      const all = [...lines, JSON.stringify(second)];
      const whole = logTurnStarts(await traceOf(all));
      const tail = logTurnStarts(await traceOf(all.slice(3)));
      expect(whole.map((start) => start.at)).toEqual([50, 600_000]);
      expect(tail).toEqual(whole.slice(1));
    });

    it("gives a tool one id across the two files", async () => {
      const events = exampleEvents();
      const first = path.join(dir, "first.jsonl");
      const second = path.join(dir, "second.jsonl");
      const write = (file: string, part: EventEnvelope[]) =>
        fs.writeFileSync(file, part.map((each) => JSON.stringify(each)).join("\n") + "\n");
      write(first, events.slice(0, 3));
      write(second, events.slice(3));
      const toolsOf = (trace: LogTrace) =>
        entriesOf(trace).flatMap((entry) => (entry.kind === "tool" ? [entry] : []));
      const both = toolsOf((await readLogFiles([first, second])).traces[0]);
      const alone = toolsOf((await readLogFiles([first])).traces[0]);
      expect(both).toHaveLength(1);
      expect(both[0]?.status).toBe("completed");
      expect(both[0]?.sourceId).toBe(alone[0]?.sourceId);
    });

    function toolEvents(args: {
      trace: string;
      span: string;
      callId: string | undefined;
      at: number;
      caller?: string;
      round?: number;
    }): EventEnvelope[] {
      const id = args.callId === undefined ? {} : { toolCallId: args.callId };
      const round = args.round === undefined ? {} : { round: args.round };
      const fields = { toolName: "readFile", args: {}, ...id, ...round };
      const inTrace = (envelope: EventEnvelope) => ({ ...envelope, trace_id: args.trace });
      // A tool's row sits under the call that asked for it.
      const caller = args.caller ?? `L${args.span}`;
      const finished = { ...fields, output: "ok", timeTaken: 1 };
      const asking = event("promptCompletion", args.at, caller, null, {
        threadIdentity: "main",
        threadLabel: "main",
        model: "glm",
        messages: [system, ask],
        completion: { output: "", toolCalls: [request] },
      });
      return [
        inTrace(asking),
        inTrace(event("toolCallStart", args.at + 1, args.span, caller, fields)),
        inTrace(event("toolCall", args.at + 2, args.span, caller, finished)),
      ];
    }

    async function toolIds(events: EventEnvelope[]): Promise<string[]> {
      const file = path.join(dir, "tools.jsonl");
      fs.writeFileSync(file, events.map((each) => JSON.stringify(each)).join("\n") + "\n");
      return (await readLogFiles([file])).traces.flatMap((trace) =>
        entriesOf(trace).flatMap((entry) => (entry.kind === "tool" ? [entry.sourceId] : [])),
      );
    }

    it("gives a tool's rows one id when its call restarted under a new span", async () => {
      const ids = await toolIds([
        ...toolEvents({ trace: "T", span: "S1", callId: "call_7", at: 100, round: 0 }).slice(0, 2),
        ...toolEvents({
          trace: "T",
          span: "S2",
          callId: "call_7",
          at: 200,
          caller: "LS1",
          round: 0,
        }).slice(1),
      ]);
      expect(ids).toHaveLength(2);
      expect(distinct(ids)).toHaveLength(1);
    });

    it("scopes a tool's id to its trace", async () => {
      const ids = await toolIds([
        ...toolEvents({ trace: "A", span: "S1", callId: "call_0", at: 100 }),
        ...toolEvents({ trace: "B", span: "S1", callId: "call_0", at: 300 }),
      ]);
      expect(ids).toHaveLength(2);
      expect(distinct(ids)).toHaveLength(2);
    });

    it("ignores an empty tool call id", async () => {
      const ids = await toolIds([
        ...toolEvents({ trace: "T", span: "S1", callId: "", at: 100 }),
        ...toolEvents({ trace: "T", span: "S2", callId: "", at: 300 }),
      ]);
      expect(ids).toEqual(["T:S1:readFile", "T:S2:readFile"]);
    });

    it("keeps a call id reused later in the same trace apart", async () => {
      // A local server that numbers each reply's calls from call_0: one
      // chat, two turns, two different calls.
      const ids = await toolIds([
        ...toolEvents({ trace: "T", span: "S1", callId: "call_0", at: 100 }),
        ...toolEvents({ trace: "T", span: "S2", callId: "call_0", at: 300 }),
      ]);
      expect(ids).toHaveLength(2);
      expect(distinct(ids)).toHaveLength(2);
    });

    it("keeps a call id reused by the next round of one llm() call apart", async () => {
      // One llmCall span covers every round of an llm() call, so both
      // rounds' tools sit under the same caller. Only the round differs.
      const ids = await toolIds([
        ...toolEvents({
          trace: "T",
          span: "S1",
          callId: "call_0",
          at: 100,
          caller: "L1",
          round: 0,
        }),
        ...toolEvents({
          trace: "T",
          span: "S2",
          callId: "call_0",
          at: 300,
          caller: "L1",
          round: 1,
        }),
      ]);
      expect(ids).toHaveLength(2);
      expect(distinct(ids)).toHaveLength(2);
    });
  });

  describe("logTurnStarts", () => {
    it("lists one item per turn start, at its time", async () => {
      const starts = logTurnStarts(await traceFrom(exampleEvents()));
      expect(starts).toHaveLength(1);
      expect(starts[0]?.at).toBe(50);
      expect(starts[0]?.sourceId).toMatch(/^[0-9a-f]{32}$/);
    });

    it("adds none for a message delivered mid-turn", async () => {
      const queued = { role: "user", content: "also check the effort" };
      const events = [
        ...exampleEvents().slice(0, 4),
        event("promptCompletion", 200, "L2", null, {
          threadIdentity: "main",
          threadLabel: "main",
          messages: [system, ask, asked, answered, queued],
          completion: { output: "Done." },
        }),
      ];
      expect(logTurnStarts(await traceFrom(events))).toHaveLength(1);
    });
  });

  it("marks a call whose input is gone", async () => {
    const whole = await traceOf(threeCallLines({ trace: "T" }));
    expect(
      entriesOf(whole).flatMap((entry) => (entry.kind === "llmCall" ? [entry.inputMissing] : [])),
    ).toEqual([false, false, false]);
    const tail = await traceOf(threeCallLines({ trace: "T" }).slice(1));
    const first = entriesOf(tail).find((entry) => entry.kind === "llmCall");
    expect(first).toMatchObject({ inputMissing: true });
  });
});

describe("logEntryRaw", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir("logs-raw-");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function traceOf(lines: string[]): Promise<LogTrace> {
    const file = path.join(dir, "log.jsonl");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    return (await readLogFiles([file])).traces[0];
  }

  it("gives a tool's stored lines byte for byte, in file order", async () => {
    const lines = exampleEvents().map((each) => JSON.stringify(each));
    const trace = await traceOf(lines);
    const tool = logTranscript(trace)
      .flatMap((thread) => thread.entries)
      .find((entry) => entry.kind === "tool");
    expect(logEntryRaw(trace, tool?.rowId ?? "")).toEqual([lines[2], lines[3]]);
  });

  it("gives a delta call its stored line, not the rebuilt one", async () => {
    const lines = threeCallLines({ trace: "T" });
    const trace = await traceOf(lines);
    const calls = logTranscript(trace)
      .flatMap((thread) => thread.entries)
      .filter((entry) => entry.kind === "llmCall");
    expect(logEntryRaw(trace, calls[2]?.rowId ?? "")).toEqual([lines[2]]);
    expect(lines[2]).not.toContain('"messages"');
  });

  it("gives a system prompt the line of the call that first carried it", async () => {
    const lines = exampleEvents().map((each) => JSON.stringify(each));
    const trace = await traceOf(lines);
    const systemEntry = logTranscript(trace)
      .flatMap((thread) => thread.entries)
      .find((entry) => entry.kind === "system");
    expect(logEntryRaw(trace, systemEntry?.rowId ?? "")).toEqual([lines[1]]);
  });

  it("is undefined for an unknown row", async () => {
    const trace = await traceOf(exampleEvents().map((each) => JSON.stringify(each)));
    expect(logEntryRaw(trace, "no-such-row")).toBeUndefined();
  });
});
