import { describe, it, expect } from "vitest";
import { ToolCall } from "smoltalk";
import { z } from "zod";
import { AgencyFunction } from "./agencyFunction.js";
import {
  argumentFault,
  computeGateVerdict,
  DEFAULT_MAX_REPEATED_TOOL_CALLS,
  freshRepeatStreak,
  loopFailure,
  markupArgument,
  nextBadArgumentRounds,
  noteRepeat,
  refusalMessage,
  repeatKey,
  repeatsBefore,
  resetRepeat,
  resultCap,
  runnableHandoffs,
  type GateCall,
  type GateState,
} from "./toolLoopGuards.js";
import { mcpShapedTool } from "./promptTestHelpers.js";

describe("markupArgument", () => {
  const param = (name: string, hasDefault: boolean) => ({
    name,
    hasDefault,
    defaultValue: undefined,
    variadic: false,
  });
  const execParams = [param("command", false), param("stdin", true)];
  const grepParams = [param("pattern", false), param("flags", true)];

  it("names an optional string argument that is the model's own call markup", () => {
    // The shapes seen in eval statelogs: the closing tag named for the
    // argument, alone or with the next parameter leaking in, and a garbled
    // tag followed by leaked parameter markup.
    expect(markupArgument({ command: "which", stdin: '</antml name="stdin">' }, execParams)).toBe(
      "stdin",
    );
    expect(
      markupArgument(
        { pattern: "import", flags: '</antml name="flags">\n<parameter name="maxResults">50' },
        grepParams,
      ),
    ).toBe("flags");
    expect(
      markupArgument(
        { pattern: "x", flags: '</antmlःparameter>\n<parameter name="maxResults">50' },
        grepParams,
      ),
    ).toBe("flags");
  });

  it("leaves data alone: required parameters, and strings that merely contain such text", () => {
    // A transcript tool given a captured Anthropic reply as its required input.
    expect(markupArgument({ command: '</antml name="stdin"> and more' }, execParams)).toBeNull();
    // An XML tool given parameter markup in the middle of a document.
    expect(
      markupArgument({ pattern: 'a <parameter name="x"> b', flags: "i" }, grepParams),
    ).toBeNull();
    // A closing tag for some OTHER name, with nothing leaked after it, is not this pattern.
    expect(markupArgument({ pattern: "x", flags: "</antml-other>g" }, grepParams)).toBeNull();
    expect(markupArgument({ pattern: "<div>", flags: "" }, grepParams)).toBeNull();
    expect(markupArgument({}, grepParams)).toBeNull();
  });
});

describe("repeated tool calls", () => {
  it("keys a call by tool and arguments, ignoring argument order", () => {
    expect(repeatKey("grep", { pattern: "x", dir: "." })).toBe(
      repeatKey("grep", { dir: ".", pattern: "x" }),
    );
    expect(repeatKey("grep", { pattern: "x" })).not.toBe(repeatKey("grep", { pattern: "y" }));
    expect(repeatKey("grep", { pattern: "x" })).not.toBe(repeatKey("glob", { pattern: "x" }));
  });

  const fresh = freshRepeatStreak;

  it("makes a key that survives JSON storage: the streak rides on the checkpoint, and Postgres jsonb rejects U+0000", () => {
    const key = repeatKey("raiseInterrupt", { a: 1, b: "asdasd" });
    expect(key).not.toMatch(/[\u0000-\u001f]/);
    // The separator also appears in namespaced tool names, so the parts are
    // only unambiguous because the digest is a fixed 64 hex characters.
    expect(repeatKey("std::read", { path: "a" })).not.toBe(repeatKey("std", { path: "a" }));
    expect(repeatKey(`grep:${"0".repeat(64)}`, { pattern: "y" })).not.toBe(
      repeatKey("grep", { pattern: "x" }),
    );
  });

  it("counts identical results in a row and starts over when the result changes", () => {
    const streak = fresh();
    const key = repeatKey("typecheck", { source: "def f() {}" });
    expect(noteRepeat(streak, key, '{"errors":[]}')).toBe(1);
    expect(noteRepeat(streak, key, '{"errors":[]}')).toBe(2);
    expect(noteRepeat(streak, key, '{"errors":[]}')).toBe(3);
    expect(repeatsBefore(streak, key)).toBe(3);
    // The world changed: a new result is a new streak.
    expect(noteRepeat(streak, key, '{"errors":["AG1"]}')).toBe(1);
    expect(noteRepeat(streak, key, '{"errors":[]}')).toBe(1);
  });

  it("any other call in between resets the count", () => {
    // readStatus → advanceJob → readStatus: the poll is not a loop.
    const streak = fresh();
    const poll = repeatKey("readStatus", { id: 1 });
    const advance = repeatKey("advanceJob", { id: 1 });
    for (let i = 0; i < 5; i++) {
      expect(noteRepeat(streak, poll, "pending")).toBe(1);
      expect(noteRepeat(streak, advance, "ok")).toBe(1);
    }
    expect(repeatsBefore(streak, poll)).toBe(0);
  });

  it("a refusal restarts the count, so the call is interrupted, not banned", () => {
    const streak = fresh();
    const poll = repeatKey("readStatus", { id: 1 });
    for (let i = 0; i < 3; i++) noteRepeat(streak, poll, "pending");
    expect(repeatsBefore(streak, poll)).toBe(3);
    resetRepeat(streak);
    expect(repeatsBefore(streak, poll)).toBe(0);
    expect(noteRepeat(streak, poll, "done")).toBe(1);
  });

  it("DEFAULT_MAX_REPEATED_TOOL_CALLS is the documented default", () => {
    expect(DEFAULT_MAX_REPEATED_TOOL_CALLS).toBe(3);
  });
});

describe("computeGateVerdict", () => {
  const tool = (name: string, handoff: boolean) =>
    new AgencyFunction({
      name,
      module: "test.agency",
      fn: async () => "ok",
      params: [],
      toolDefinition: null,
      markers: handoff ? { handoff: true } : {},
    });
  const state = (): GateState => ({
    offeredTools: [],
    removedTools: [],
    rejectedCalls: [],
    repeatStreak: freshRepeatStreak(),
    toolCallRound: 0,
    maxToolCallRounds: 10,
    maxRepeatedToolCalls: DEFAULT_MAX_REPEATED_TOOL_CALLS,
  });
  const call = (handler: AgencyFunction, handoffs: string[]): GateCall => ({
    toolCall: { id: "c1", name: handler.name, arguments: {} },
    handler,
    markupArg: null,
    fault: null,
    callKey: repeatKey(handler.name, {}),
    runnableHandoffs: handoffs,
  });

  it("lets one handoff through beside ordinary calls", () => {
    const explorer = tool("explorer", true);
    expect(computeGateVerdict(state(), call(explorer, ["explorer"]))).toBe("proceed");
  });

  it("refuses a handoff when the round has two runnable handoffs, and names both", () => {
    const explorer = tool("explorer", true);
    const gateCall = call(explorer, ["explorer", "oracle"]);
    expect(computeGateVerdict(state(), gateCall)).toBe("tooManyHandoffs");
    expect(refusalMessage(state(), "tooManyHandoffs", gateCall)).toContain(
      "explorer and oracle were called in the same response",
    );
  });

  it("does not refuse an ordinary call in a round with two handoffs", () => {
    const lookup = tool("lookup", false);
    expect(computeGateVerdict(state(), call(lookup, ["explorer", "oracle"]))).toBe("proceed");
  });

  it("gives a removed handoff its own refusal, not the handoff one", () => {
    const explorer = tool("explorer", true);
    const removed = { ...state(), removedTools: ["explorer"] };
    expect(computeGateVerdict(removed, call(explorer, ["explorer", "oracle"]))).toBe("removed");
  });
});

describe("a call to a tool the request did not offer", () => {
  const state = (offeredTools: string[]): GateState => ({
    offeredTools,
    removedTools: [],
    rejectedCalls: [],
    repeatStreak: freshRepeatStreak(),
    toolCallRound: 0,
    maxToolCallRounds: 10,
    maxRepeatedToolCalls: DEFAULT_MAX_REPEATED_TOOL_CALLS,
  });
  const bash: GateCall = {
    toolCall: { id: "c1", name: "bash", arguments: { command: "make test" } },
    handler: null,
    markupArg: null,
    fault: null,
    callKey: "",
    runnableHandoffs: [],
  };

  it("is refused, and the refusal names the tools the model has", () => {
    const offered = state(["codeAgent", "grep"]);
    expect(computeGateVerdict(offered, bash)).toBe("unhandled");
    expect(refusalMessage(offered, "unhandled", bash)).toBe(
      "Error: bash is not one of your tools right now, so this call was not run. Your tools " +
        "are: codeAgent, grep. If one of them can do this work, call it. Otherwise continue " +
        "without bash.",
    );
  });

  it("asks for the answer when the model has no tools", () => {
    expect(refusalMessage(state([]), "unhandled", bash)).toBe(
      "Error: bash is not one of your tools right now, so this call was not run. You have no " +
        "tools right now. Write your answer from what you have.",
    );
  });
});

describe("runnableHandoffs", () => {
  const tool = (name: string, handoff: boolean) =>
    new AgencyFunction({
      name,
      module: "test.agency",
      fn: async () => "ok",
      params: [],
      toolDefinition: null,
      markers: handoff ? { handoff: true } : {},
    });
  const input = (handler: AgencyFunction) => ({
    toolCall: { id: handler.name, name: handler.name, arguments: {} },
    handler,
    markupArg: null,
    fault: null,
    callKey: repeatKey(handler.name, {}),
  });
  const state = (removedTools: string[]): GateState => ({
    offeredTools: [],
    removedTools,
    rejectedCalls: [],
    repeatStreak: freshRepeatStreak(),
    toolCallRound: 0,
    maxToolCallRounds: 10,
    maxRepeatedToolCalls: DEFAULT_MAX_REPEATED_TOOL_CALLS,
  });
  const inputs = [
    input(tool("explorer", true)),
    input(tool("oracle", true)),
    input(tool("lookup", false)),
  ];

  it("lists the handoff calls and leaves out ordinary calls", () => {
    expect(runnableHandoffs(state([]), inputs)).toEqual(["explorer", "oracle"]);
  });

  it("leaves out a handoff that another check refuses", () => {
    // The model called a removed handoff beside a live one. The live one
    // is the only handoff that could run, so it must not be refused.
    expect(runnableHandoffs(state(["explorer"]), inputs)).toEqual(["oracle"]);
  });
});

describe("parameter aliases in the gate", () => {
  // The gate takes its key from the corrected arguments, so the two
  // spellings of one call are one call to the repeat and rejected guards.
  const fetchLike = new AgencyFunction({
    name: "fetchLike",
    module: "test.agency",
    fn: async () => "ok",
    params: [
      {
        name: "baseUrl",
        hasDefault: false,
        defaultValue: undefined,
        variadic: false,
        aliases: ["url"],
      },
    ],
    toolDefinition: null,
  });
  const keyFor = (args: Record<string, unknown>) =>
    repeatKey(fetchLike.name, fetchLike.canonicalizeNamedArgs(args).args);

  it("gives the alias spelling and the canonical spelling the same repeat key", () => {
    expect(keyFor({ url: "https://a" })).toBe(keyFor({ baseUrl: "https://a" }));
  });

  it("treats a call rejected under one spelling as already rejected under the other", () => {
    const state: GateState = {
      offeredTools: [],
      removedTools: [],
      rejectedCalls: [keyFor({ baseUrl: "https://a" })],
      repeatStreak: freshRepeatStreak(),
      toolCallRound: 0,
      maxToolCallRounds: 10,
      maxRepeatedToolCalls: DEFAULT_MAX_REPEATED_TOOL_CALLS,
    };
    const call: GateCall = {
      toolCall: { id: "c1", name: "fetchLike", arguments: { url: "https://a" } },
      handler: fetchLike,
      markupArg: null,
      fault: null,
      callKey: keyFor({ url: "https://a" }),
      runnableHandoffs: [],
    };
    expect(computeGateVerdict(state, call)).toBe("priorRejected");
  });
});

describe("resultCap", () => {
  it("takes the per-call value, then the branch default, then agency.json, then the default", () => {
    expect(resultCap(500, 20_000, { maxToolResultChars: 80_000 })).toBe(500);
    expect(resultCap(undefined, 20_000, { maxToolResultChars: 80_000 })).toBe(20_000);
    expect(resultCap(undefined, undefined, { maxToolResultChars: 80_000 })).toBe(80_000);
    expect(resultCap(undefined, undefined, {})).toBe(100_000);
  });

  it("keeps a per-call 0, which disables the cap", () => {
    expect(resultCap(0, 20_000, { maxToolResultChars: 80_000 })).toBe(0);
  });
});

describe("argumentFault", () => {
  const param = (name: string, hasDefault: boolean, aliases: string[] = []) => ({
    name,
    hasDefault,
    defaultValue: undefined,
    variadic: false,
    aliases,
  });
  const write = new AgencyFunction({
    name: "write",
    module: "test.agency",
    fn: () => "written",
    params: [param("path", false, ["file"]), param("content", true)],
    toolDefinition: {
      name: "write",
      description: "Write a file.",
      schema: z.object({ path: z.string(), content: z.string().nullable() }),
    },
  });
  const now = new AgencyFunction({
    name: "now",
    module: "test.agency",
    fn: () => "noon",
    params: [],
    toolDefinition: { name: "now", description: "The time.", schema: z.object({}) },
  });
  const CUT_OFF_TEXT = '{"path":"story.txt","content":"It was a dark';
  const whole = { path: "a.txt", content: "ok" };

  /** The fault of the last of `calls`, in a reply that stopped for `stopReason`. */
  const faultOfLast = (
    stopReason: string | null,
    calls: ToolCall[],
    {
      handler = write,
      provider = "anthropic",
    }: { handler?: AgencyFunction; provider?: string } = {},
  ) => argumentFault(calls[calls.length - 1], handler, { stopReason, provider, toolCalls: calls });

  // What each provider sends for a write call the output limit cut off,
  // seen on real models on 2026-12-20.
  it("OpenAI and streamed Anthropic: text that is not a JSON object", () => {
    expect(faultOfLast("length", [new ToolCall("c1", "write", CUT_OFF_TEXT)])).toBe("cutOff");
  });

  it("Anthropic without streaming: an object with a parameter missing", () => {
    expect(faultOfLast("length", [new ToolCall("c1", "write", { path: "story.txt" })])).toBe(
      "cutOff",
    );
    expect(faultOfLast("length", [new ToolCall("c1", "write", {})])).toBe("cutOff");
  });

  it("Gemini: the last call is whole, because the unfinished one was dropped", () => {
    const leavesOutOptional = new ToolCall("c1", "write", { path: "a.txt" });
    for (const provider of ["google", "openai-responses", "openrouter", undefined]) {
      expect(
        argumentFault(leavesOutOptional, write, {
          stopReason: "length",
          provider,
          toolCalls: [leavesOutOptional],
        }),
      ).toBeNull();
    }
    expect(faultOfLast("length", [new ToolCall("c1", "write", whole)])).toBeNull();
  });

  it("finds a missing parameter of an MCP tool, whose schema is plain JSON", () => {
    const mcpWrite = mcpShapedTool(() => "written");
    const partial = new ToolCall("c1", "files__write", { path: "a.txt" });
    expect(faultOfLast("length", [partial], { handler: mcpWrite })).toBe("cutOff");
    const complete = new ToolCall("c1", "files__write", whole);
    expect(faultOfLast("length", [complete], { handler: mcpWrite })).toBeNull();
  });

  it("only suspects the last call of a cut-off reply", () => {
    const first = new ToolCall("c1", "write", { path: "a.txt" });
    const last = new ToolCall("c2", "write", { path: "b.txt" });
    const reply = { stopReason: "length", provider: "anthropic", toolCalls: [first, last] };
    expect(argumentFault(first, write, reply)).toBeNull();
    expect(argumentFault(last, write, reply)).toBe("cutOff");
  });

  it("lets a call leave out an optional parameter when the reply finished", () => {
    expect(faultOfLast("tool_use", [new ToolCall("c1", "write", { path: "a.txt" })])).toBeNull();
  });

  it("calls unreadable arguments unreadable when the reply finished", () => {
    expect(faultOfLast("tool_use", [new ToolCall("c1", "write", CUT_OFF_TEXT)])).toBe("unreadable");
    expect(faultOfLast(null, [new ToolCall("c1", "write", CUT_OFF_TEXT)])).toBe("unreadable");
  });

  it("counts a null argument and an alias as written", () => {
    const nulled = new ToolCall("c1", "write", { path: "a.txt", content: null });
    expect(faultOfLast("length", [nulled])).toBeNull();
    const aliased = new ToolCall("c1", "write", { file: "a.txt", content: "ok" });
    expect(faultOfLast("length", [aliased])).toBeNull();
  });

  it("does not count a bound parameter, or a tool with none, as left out", () => {
    const bound = write.partial({ content: "fixed" });
    const pathOnly = new ToolCall("c1", "write", { path: "a.txt" });
    expect(faultOfLast("length", [pathOnly], { handler: bound })).toBeNull();
    expect(faultOfLast("length", [new ToolCall("c1", "now", {})], { handler: now })).toBeNull();
  });

  it("reads the same after the call is saved and loaded", () => {
    const saved = JSON.parse(JSON.stringify(new ToolCall("c1", "write", CUT_OFF_TEXT)));
    expect(faultOfLast("length", [saved])).toBe("cutOff");
  });
});

describe("the badArguments verdict", () => {
  const ping = new AgencyFunction({
    name: "ping",
    module: "test.agency",
    fn: () => "pong",
    params: [],
    toolDefinition: null,
  });
  const state = (overrides: Partial<GateState> = {}): GateState => ({
    offeredTools: [],
    removedTools: [],
    rejectedCalls: [],
    repeatStreak: freshRepeatStreak(),
    toolCallRound: 0,
    maxToolCallRounds: 10,
    maxRepeatedToolCalls: DEFAULT_MAX_REPEATED_TOOL_CALLS,
    ...overrides,
  });
  const call = (overrides: Partial<GateCall>): GateCall => ({
    toolCall: { id: "c1", name: "ping", arguments: {} },
    handler: ping,
    markupArg: null,
    fault: "cutOff",
    callKey: repeatKey("ping", {}),
    runnableHandoffs: [],
    ...overrides,
  });

  it("refuses the call, after the removed-tool and round-cap checks", () => {
    expect(computeGateVerdict(state(), call({}))).toBe("badArguments");
    expect(computeGateVerdict(state({ removedTools: ["ping"] }), call({}))).toBe("removed");
    expect(computeGateVerdict(state({ toolCallRound: 10 }), call({}))).toBe("tooManyRounds");
  });

  it("tells the model about the output limit only when the limit was the cause", () => {
    expect(refusalMessage(state(), "badArguments", call({}))).toBe(
      "Error: the reply reached the output limit while writing the arguments for ping, so they " +
        "are incomplete. This call was not run. Call ping again with shorter arguments, or split " +
        "the work into smaller calls.",
    );
    expect(refusalMessage(state(), "badArguments", call({ fault: "unreadable" }))).toBe(
      "Error: the arguments for ping were not a JSON object, so they could not be read. This " +
        "call was not run. Call ping again with complete arguments.",
    );
  });
});

describe("nextBadArgumentRounds", () => {
  it("counts a round only when every call in it was refused for its arguments", () => {
    const bad = "badArguments" as const;
    expect(nextBadArgumentRounds(1, { ranInline: 0, verdicts: [bad, bad] })).toBe(2);
    expect(nextBadArgumentRounds(2, { ranInline: 0, verdicts: [bad, "proceed"] })).toBe(0);
    expect(nextBadArgumentRounds(2, { ranInline: 1, verdicts: [bad] })).toBe(0);
  });
});

describe("loopFailure", () => {
  const ending = { round: 1, roundLimit: 10, badArgumentRounds: 0, stopReason: "length" };

  it("lets an ordinary round go on", () => {
    expect(loopFailure(ending)).toBeNull();
    expect(loopFailure({ ...ending, round: 10 })).toBeNull();
    expect(loopFailure({ ...ending, badArgumentRounds: 2 })).toBeNull();
  });

  it("ends the call past the round cap", () => {
    expect(loopFailure({ ...ending, round: 11 })).toEqual({
      errorType: "limitExceeded",
      message: "The model kept calling tools after its 10 tool rounds were used up.",
    });
  });

  it("ends the call at the third round in a row of bad arguments, and names maxTokens", () => {
    const failed = loopFailure({ ...ending, badArgumentRounds: 3 });
    expect(failed?.errorType).toBe("replyCutOff");
    expect(failed?.message).toContain("maxTokens");
  });

  it("does not blame the output limit when the arguments were unreadable", () => {
    const failed = loopFailure({ ...ending, badArgumentRounds: 3, stopReason: "tool_use" });
    expect(failed?.errorType).toBe("droppedToolCall");
    expect(failed?.message).not.toContain("maxTokens");
  });
});
