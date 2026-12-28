import { describe, expect, expectTypeOf, it } from "vitest";
import type { IpcCallbackMessage } from "../callbackForwarding.js";
import type {
  IpcInvocationUsageIncompleteMessage,
  IpcInvocationUsageMessage,
} from "../costTelemetry.js";
import type { CreatedToolDefinition } from "../createdTool.js";
import type { HeldAnswer } from "../heldQuestions.js";
import type { InterruptResponse } from "../interruptResponse.js";
import type { HandlerChainOutcome, InterruptInfo, InterruptSource } from "../interrupts.js";
import type {
  IpcDecisionMessage,
  IpcInterruptMessage,
  IpcInterruptedMessage,
  SerializedInterrupt,
} from "../ipcChild.js";
import {
  AVATAR_MAX_BYTES,
  KNOWN_SCOPES,
  PROTOCOL_VERSION,
  STREAM_LINE_MAX_BYTES,
  TRACE_ID_SHAPE,
  answersRequestSchema,
  avatarInfoSchema,
  chatRequestSchema,
  connectReplySchema,
  decisionRequestSchema,
  interruptLineSchema,
  interruptedLineSchema,
  isKnownScope,
  isServedUnder,
  scopesReplySchema,
  scopesRequestSchema,
  servedRunId,
  streamLineSchema,
  wireToolSchema,
  type CallReply,
  type CallbackLine,
  type DecisionRequest,
  type InterruptLine,
  type InterruptSourceNames,
  type InterruptedLine,
  type InvocationUsageIncompleteLine,
  type InvocationUsageLine,
  type ResultLine,
  type WireHandlerChainOutcome,
  type WireHeldAnswer,
  type WireInterruptInfo,
  type WireInterruptResponse,
  type WireSerializedInterrupt,
} from "./messages.js";
import { fromWireTool, toWireTool } from "./wireTool.js";

const definition: CreatedToolDefinition = {
  name: "getWorkouts",
  description: "List workouts in a date range.",
  inputSchema: {
    type: "object",
    properties: { days: { type: "number" }, kind: { type: "string" } },
    required: ["days"],
  },
  params: [
    { name: "days", hasDefault: false, variadic: false },
    { name: "kind", hasDefault: true, variadic: false },
  ],
  markers: { destructive: false, idempotent: true },
};

describe("the wire tool", () => {
  it("survives a round trip", () => {
    expect(fromWireTool(toWireTool(definition))).toEqual(definition);
  });

  it("carries only its own fields", () => {
    const withExtras = {
      ...definition,
      params: [{ name: "days", hasDefault: false, variadic: false, isFunctionTyped: false }],
      markers: { destructive: false, idempotent: true, handoff: true },
    };
    const wire = toWireTool(withExtras);
    expect(Object.keys(wire).sort()).toEqual(
      ["description", "destructive", "idempotent", "inputSchema", "name", "params"].sort(),
    );
    expect(Object.keys(wire.params[0]).sort()).toEqual(["hasDefault", "name", "variadic"]);
  });

  it("refuses a tool with no name", () => {
    const { name: _name, ...nameless } = toWireTool(definition);
    expect(wireToolSchema.safeParse(nameless).success).toBe(false);
  });

  it("refuses a parameter schema that is not an object", () => {
    const wire = { ...toWireTool(definition), inputSchema: { type: "string" } };
    expect(wireToolSchema.safeParse(wire).success).toBe(false);
  });
});

describe("the other messages", () => {
  it("refuses a chat request that carries history", () => {
    expect(chatRequestSchema.safeParse({ message: "hi" }).success).toBe(true);
    expect(chatRequestSchema.safeParse({ message: "hi", messages: [] }).success).toBe(false);
  });

  it("has a connect reply with the protocol version", () => {
    const reply = { agency: PROTOCOL_VERSION, id: "conn-0123456789ab", secret: "s" };
    expect(connectReplySchema.safeParse(reply).success).toBe(true);
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

describe("the scope messages", () => {
  it("takes a list of names, and knows one scope", () => {
    expect(KNOWN_SCOPES).toEqual(["parent"]);
    expect(isKnownScope("parent")).toBe(true);
    expect(isKnownScope("admin")).toBe(false);
    expect(scopesRequestSchema.safeParse({ scopes: ["parent", "later"] }).success).toBe(true);
    expect(scopesRequestSchema.safeParse({ scopes: "parent" }).success).toBe(false);
    expect(scopesRequestSchema.safeParse({ scopes: [], more: 1 }).success).toBe(false);
    const many = Array.from({ length: 17 }, () => "parent");
    expect(scopesRequestSchema.safeParse({ scopes: many }).success).toBe(false);
    expect(scopesReplySchema.safeParse({ scopes: [] }).success).toBe(true);
  });
});

// The lines are the messages a `run()` child sends its parent process.
// This file states each shape in full, and these checks fail to compile
// when a shape here and the runtime's type stop agreeing.
describe("the lines of a stream, against the runtime's types", () => {
  /** A runtime type with `from` as it is on the wire: the names only. */
  type WithWireSource<T> = Omit<T, "from"> & { from?: InterruptSourceNames };

  it("has the same interrupt line as a child process sends, with `from` cut to its names", () => {
    type RuntimeLine = Omit<IpcInterruptMessage, "interrupt"> & {
      interrupt: WithWireSource<IpcInterruptMessage["interrupt"]>;
    };
    expectTypeOf<InterruptLine>().toMatchTypeOf<RuntimeLine>();
    expectTypeOf<RuntimeLine>().toMatchTypeOf<InterruptLine>();
    expectTypeOf<InterruptSourceNames>().toEqualTypeOf<Pick<InterruptSource, "name" | "via">>();
    // The same fields by name too: an optional field added to the
    // runtime's type would pass the two checks above without being here.
    expectTypeOf<keyof InterruptLine["interrupt"]>().toEqualTypeOf<
      keyof IpcInterruptMessage["interrupt"]
    >();
    expectTypeOf<keyof WireSerializedInterrupt>().toEqualTypeOf<keyof SerializedInterrupt>();
    // What a handler is shown is the same record.
    expectTypeOf<WireInterruptInfo>().toMatchTypeOf<WithWireSource<InterruptInfo>>();
    expectTypeOf<keyof WireInterruptInfo>().toEqualTypeOf<keyof InterruptInfo>();
    expectTypeOf<WithWireSource<InterruptInfo>>().toMatchTypeOf<WireInterruptInfo>();
  });

  it("has the same chain outcome, response and answer", () => {
    expectTypeOf<WireHandlerChainOutcome>().toMatchTypeOf<HandlerChainOutcome>();
    expectTypeOf<HandlerChainOutcome>().toMatchTypeOf<WireHandlerChainOutcome>();
    expectTypeOf<WireInterruptResponse>().toMatchTypeOf<InterruptResponse>();
    expectTypeOf<InterruptResponse>().toMatchTypeOf<WireInterruptResponse>();
    expectTypeOf<WireHeldAnswer>().toMatchTypeOf<HeldAnswer>();
    expectTypeOf<HeldAnswer>().toMatchTypeOf<WireHeldAnswer>();
    expectTypeOf<DecisionRequest>().toMatchTypeOf<Omit<IpcDecisionMessage, "type">>();
    expectTypeOf<Omit<IpcDecisionMessage, "type">>().toMatchTypeOf<DecisionRequest>();
  });

  it("has the same paused interrupts as a child process sends, without the checkpoint", () => {
    type RuntimeInterrupt = WithWireSource<SerializedInterrupt>;
    expectTypeOf<WireSerializedInterrupt>().toMatchTypeOf<RuntimeInterrupt>();
    expectTypeOf<RuntimeInterrupt>().toMatchTypeOf<WireSerializedInterrupt>();
    type RuntimeLine = { type: IpcInterruptedMessage["type"]; interrupts: RuntimeInterrupt[] };
    expectTypeOf<InterruptedLine>().toMatchTypeOf<RuntimeLine>();
    expectTypeOf<RuntimeLine>().toMatchTypeOf<InterruptedLine>();
  });

  it("has the same callback and spend lines", () => {
    // A callback's name is any string on the wire: a caller built later
    // may know names this side does not.
    expectTypeOf<IpcCallbackMessage>().toMatchTypeOf<CallbackLine>();
    expectTypeOf<CallbackLine["data"]>().toEqualTypeOf<unknown>();
    expectTypeOf<IpcInvocationUsageMessage>().toMatchTypeOf<InvocationUsageLine>();
    expectTypeOf<
      Pick<InvocationUsageLine, keyof IpcInvocationUsageMessage>
    >().toMatchTypeOf<IpcInvocationUsageMessage>();
    expectTypeOf<InvocationUsageIncompleteLine>().toEqualTypeOf<IpcInvocationUsageIncompleteMessage>();
  });

  it("ends with a result that holds a call's reply", () => {
    expectTypeOf<ResultLine>().toEqualTypeOf<{ type: "result"; reply: CallReply }>();
  });
});

describe("the lines of a stream", () => {
  const interrupt = {
    effect: "std::bash",
    message: "Run ls?",
    data: { command: "ls" },
    origin: "",
  };
  const paused = { ...interrupt, type: "interrupt", interruptId: "a", runId: "run" };

  it("reads each kind of line", () => {
    const lines = [
      { type: "interrupt", interruptId: "a", interrupt },
      { type: "callback", name: "onToolCallStart", data: { toolName: "greet" } },
      { type: "invocationUsage", cost: 0.1, tokens: { totalTokens: 3 }, later: "field" },
      { type: "invocationUsageIncomplete" },
      { type: "interrupted", interrupts: [paused] },
      { type: "result", reply: { success: true, value: 1 } },
      { type: "result", reply: { success: false, error: "no" } },
    ];
    for (const line of lines) {
      expect(streamLineSchema.safeParse(line).success).toBe(true);
    }
    // Spend is loose: the runtime checks each field itself.
    expect(streamLineSchema.parse(lines[2])).toEqual(lines[2]);
  });

  it("refuses a line of no known kind, and one that ends a stream with nothing", () => {
    expect(streamLineSchema.safeParse({ type: "error", error: "x" }).success).toBe(false);
    expect(streamLineSchema.safeParse({ type: "interrupted", interrupts: [] }).success).toBe(false);
    expect(streamLineSchema.safeParse({ type: "result" }).success).toBe(false);
    expect(streamLineSchema.safeParse(" ").success).toBe(false);
  });

  // The checkpoint is the paused program. It never leaves the agent that
  // ran it, and a caller's groups and addresses are never sent on.
  it("drops what a line must not carry", () => {
    const from = { name: "Hawk", via: [], address: "http://x", groups: ["g"], connection: "c" };
    const line = {
      type: "interrupted",
      interrupts: [{ ...paused, from, checkpoint: { the: "program" }, checkpointId: 1 }],
    };
    const read = interruptedLineSchema.parse(line);
    expect(read.interrupts[0]).toEqual({ ...paused, from: { name: "Hawk", via: [] } });
    const asked = interruptLineSchema.parse({
      type: "interrupt",
      interruptId: "a",
      interrupt: { ...interrupt, from },
    });
    expect(asked.interrupt.from).toEqual({ name: "Hawk", via: [] });
  });

  it("takes a decision with one of the four outcomes, and nothing else", () => {
    const decide = (outcome: unknown) =>
      decisionRequestSchema.safeParse({ interruptId: "a", outcome }).success;
    expect(decide({ kind: "approved", value: true })).toBe(true);
    expect(decide({ kind: "rejected", value: "no" })).toBe(true);
    expect(decide({ kind: "propagated" })).toBe(true);
    expect(decide({ kind: "noResponse" })).toBe(true);
    expect(decide({ kind: "maybe" })).toBe(false);
    expect(decide(undefined)).toBe(false);
    const extra = { interruptId: "a", outcome: { kind: "noResponse" }, connection: "conn-x" };
    expect(decisionRequestSchema.safeParse(extra).success).toBe(false);
  });

  // JSON leaves out a key whose value is undefined. A plain `approve()`
  // has no value, a raise may have no data, and a tool may return nothing,
  // so each of these must be read after a trip through JSON.
  it("reads a value that JSON left out because it was undefined", () => {
    const sent = (value: unknown) => JSON.parse(JSON.stringify(value));
    const decide = (outcome: unknown) =>
      decisionRequestSchema.safeParse(sent({ interruptId: "a", outcome })).success;
    expect(decide({ kind: "approved", value: undefined })).toBe(true);
    expect(decide({ kind: "rejected", value: undefined })).toBe(true);
    const lines = [
      { type: "interrupt", interruptId: "a", interrupt: { ...interrupt, data: undefined } },
      { type: "interrupted", interrupts: [{ ...paused, data: undefined }] },
      { type: "callback", name: "onNodeEnd", data: undefined },
      { type: "result", reply: { success: true, value: undefined } },
    ];
    for (const line of lines) {
      expect(streamLineSchema.safeParse(sent(line)).success).toBe(true);
    }
  });

  it("takes answers that each name an interrupt, and at least one", () => {
    const answer = { interruptId: "a", response: { type: "approve", value: "blue" } };
    expect(answersRequestSchema.safeParse({ answers: [answer] }).success).toBe(true);
    const rejection = { interruptId: "a", response: { type: "reject" } };
    expect(answersRequestSchema.safeParse({ answers: [rejection] }).success).toBe(true);
    expect(answersRequestSchema.safeParse({ answers: [] }).success).toBe(false);
    const propagate = { interruptId: "a", response: { type: "propagate" } };
    expect(answersRequestSchema.safeParse({ answers: [propagate] }).success).toBe(false);
  });

  it("names a trace id by the shape the runtime mints", () => {
    expect(TRACE_ID_SHAPE.test("V1StGXR8_Z5jdHi6B-myT")).toBe(true);
    expect(TRACE_ID_SHAPE.test("")).toBe(false);
    expect(TRACE_ID_SHAPE.test("../x")).toBe(false);
    expect(TRACE_ID_SHAPE.test("a".repeat(65))).toBe(false);
    expect(STREAM_LINE_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe("isServedUnder", () => {
  const caller = "caller-trace";
  const served = servedRunId(caller, "abcde-ghij") ?? "";
  const servedBelow = servedRunId(served, "0123456789") ?? "";

  it("is true for a run the caller started, and for a run that one started", () => {
    expect(isServedUnder(served, caller)).toBe(true);
    expect(isServedUnder(servedBelow, served)).toBe(true);
    expect(isServedUnder(servedBelow, caller)).toBe(true);
  });

  it("is false for the run itself, a run above it, and any other", () => {
    expect(isServedUnder(caller, caller)).toBe(false);
    expect(isServedUnder(served, servedBelow)).toBe(false);
    expect(isServedUnder(served, "other-trace")).toBe(false);
    // Only starts the same.
    expect(isServedUnder(`${caller}-short`, caller)).toBe(false);
    expect(isServedUnder(`${caller}s-abcdefghij`, caller)).toBe(false);
    expect(isServedUnder("", "")).toBe(false);
  });
});

describe("the agent's identity in a connect reply", () => {
  const reply = { agency: PROTOCOL_VERSION, id: "conn-0123456789ab", secret: "s" };
  const avatar = { type: "image/png", bytes: 1200, hash: "ab".repeat(32) };
  const agentOf = (agent: unknown) => connectReplySchema.parse({ ...reply, agent }).agent;

  it("is read when the reply carries one", () => {
    const agent = { name: "BMO", description: "Knows your workouts.", avatar };
    expect(agentOf(agent)).toEqual(agent);
    expect(agentOf({ ...agent, avatar: null })).toEqual({ ...agent, avatar: null });
  });

  it("is absent from a reply that has none", () => {
    expect(connectReplySchema.parse(reply).agent).toBeUndefined();
  });

  // The identity is extra. A bad one must not cost the caller its connection.
  it("reads as absent when it does not fit, and the reply is still read", () => {
    const agent = { name: "BMO", description: "", avatar: null };
    expect(agentOf({ ...agent, name: "n".repeat(65) })).toBeUndefined();
    expect(agentOf({ ...agent, description: "d".repeat(201) })).toBeUndefined();
    expect(agentOf("BMO")).toBeUndefined();
  });

  it("refuses a picture that is too large, of another type, or has no hash", () => {
    expect(avatarInfoSchema.safeParse(avatar).success).toBe(true);
    expect(avatarInfoSchema.safeParse({ ...avatar, bytes: AVATAR_MAX_BYTES }).success).toBe(true);
    const bad = [
      { ...avatar, bytes: AVATAR_MAX_BYTES + 1 },
      { ...avatar, type: "image/svg+xml" },
      { ...avatar, type: "image/gif" },
      { ...avatar, hash: "not a hash" },
    ];
    for (const each of bad) {
      expect(avatarInfoSchema.safeParse(each).success).toBe(false);
    }
  });
});
