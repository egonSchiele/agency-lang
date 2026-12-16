import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../../logger.js";
import {
  REPLY_TOO_LARGE,
  STREAM_LINE_MAX_BYTES,
  streamLineSchema,
} from "../../runtime/connections/messages.js";
import { sendInterruptOn } from "../../runtime/ipcChild.js";
import {
  CALLER_DID_NOT_ANSWER,
  UNSENT_LOG_MAX_BYTES,
  UNSENT_MAX_BYTES,
  createCallerChannels,
  streamEnd,
  type RunOfCaller,
} from "./callerChannel.js";

const ONE = "conn-000000000001";
const TWO = "conn-000000000002";
const MINUTE = 60 * 1000;

const interrupt = {
  effect: "std::bash",
  message: "Run ls?",
  data: { command: "ls" },
  origin: "tools.agency",
};

function setUp(run: Partial<RunOfCaller> = {}) {
  const logged: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message) => {
      logged.push(message);
    },
  };
  const lines: any[] = [];
  const channels = createCallerChannels(logger);
  const channel = channels.forRun({
    connectionId: ONE,
    writeLine: (line) => {
      lines.push(line);
    },
    signal: new AbortController().signal,
    ...run,
  });
  return { channels, channel, lines, logged };
}

describe("the channel between a served run and its caller", () => {
  it("writes an interrupt as a line, and gives the run the caller's outcome", async () => {
    const { channels, channel, lines } = setUp();
    const outcome = sendInterruptOn(channel.parent, interrupt, "int-1");
    expect(lines).toEqual([{ type: "interrupt", interruptId: "int-1", interrupt }]);
    expect(streamLineSchema.safeParse(lines[0]).success).toBe(true);
    expect(channels.decide(ONE, "int-1", { kind: "approved", value: true })).toBe(true);
    expect(await outcome).toEqual({ kind: "approved", value: true });
  });

  it("takes a decision once", async () => {
    const { channels, channel } = setUp();
    const outcome = sendInterruptOn(channel.parent, interrupt, "int-1");
    expect(channels.decide(ONE, "int-1", { kind: "noResponse" })).toBe(true);
    expect(channels.decide(ONE, "int-1", { kind: "approved", value: true })).toBe(false);
    expect(await outcome).toEqual({ kind: "noResponse" });
  });

  // Review focus: another connection answers a run.
  it("refuses a decision from another connection, and the run still waits", async () => {
    const { channels, channel } = setUp();
    const outcome = sendInterruptOn(channel.parent, interrupt, "int-1");
    expect(channels.decide(TWO, "int-1", { kind: "approved", value: true })).toBe(false);
    expect(channels.decide(ONE, "int-2", { kind: "approved", value: true })).toBe(false);
    expect(channels.decide(ONE, "int-1", { kind: "rejected", value: "no" })).toBe(true);
    expect(await outcome).toEqual({ kind: "rejected", value: "no" });
  });

  it("refuses a decision for an id that is a name every object has", () => {
    const { channels } = setUp();
    expect(channels.decide("constructor", "toString", { kind: "noResponse" })).toBe(false);
    expect(channels.decide(ONE, "constructor", { kind: "noResponse" })).toBe(false);
  });

  // Review focus: the caller leaves while a decision is awaited.
  it("rejects what waits when the caller's request closes, and leaves nothing waiting", async () => {
    const gone = new AbortController();
    const { channels, channel } = setUp({ signal: gone.signal });
    const first = sendInterruptOn(channel.parent, interrupt, "int-1");
    const second = sendInterruptOn(channel.parent, interrupt, "int-2");
    gone.abort();
    const rejected = { kind: "rejected", value: CALLER_DID_NOT_ANSWER };
    expect(await first).toEqual(rejected);
    expect(await second).toEqual(rejected);
    expect(channels.decide(ONE, "int-1", { kind: "approved", value: true })).toBe(false);
    expect(channel.signal.aborted).toBe(true);
  });

  it("rejects at once for a caller that has already gone", async () => {
    const gone = new AbortController();
    gone.abort();
    const { channel, lines } = setUp({ signal: gone.signal });
    const outcome = await sendInterruptOn(channel.parent, interrupt, "int-1");
    expect(outcome).toEqual({ kind: "rejected", value: CALLER_DID_NOT_ANSWER });
    expect(lines).toEqual([]);
  });

  // Only the caller leaving ends a wait. No time does.
  it("sends an interrupt raised long after the request arrived, and waits for it", async () => {
    vi.useFakeTimers();
    try {
      const { channels, channel, lines } = setUp();
      await vi.advanceTimersByTimeAsync(31 * MINUTE);
      const outcome = sendInterruptOn(channel.parent, interrupt, "int-1");
      expect(lines).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(31 * MINUTE);
      expect(channels.decide(ONE, "int-1", { kind: "approved", value: true })).toBe(true);
      expect(await outcome).toEqual({ kind: "approved", value: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves nothing waiting once it is closed, and writes nothing after", () => {
    const { channels, channel, lines } = setUp();
    void sendInterruptOn(channel.parent, interrupt, "int-1");
    channel.close();
    expect(channels.decide(ONE, "int-1", { kind: "approved", value: true })).toBe(false);
    channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
    expect(lines).toHaveLength(1);
  });

  // The code that sent an interrupt waits for a decision. Closing the
  // channel must end that wait, and so must sending to a closed one.
  it("rejects what still waits when it is closed", async () => {
    const { channel } = setUp();
    const outcome = sendInterruptOn(channel.parent, interrupt, "int-1");
    channel.close();
    expect(await outcome).toEqual({ kind: "rejected", value: CALLER_DID_NOT_ANSWER });
  });

  it("rejects an interrupt sent after it is closed, and writes no line", async () => {
    const { channels, channel, lines } = setUp();
    channel.close();
    const outcome = await sendInterruptOn(channel.parent, interrupt, "int-1");
    expect(outcome).toEqual({ kind: "rejected", value: CALLER_DID_NOT_ANSWER });
    expect(lines).toEqual([]);
    expect(channels.decide(ONE, "int-1", { kind: "approved", value: true })).toBe(false);
  });

  // A caller's groups and addresses are its own. They are never sent on.
  it("cuts where an interrupt came from down to its names", () => {
    const { channel, lines } = setUp();
    const from = {
      address: "http://hawk.internal:8700",
      groups: ["daytona"],
      connection: "conn-00000000000a",
      name: "Hawk",
      via: ["Finch"],
    };
    void sendInterruptOn(channel.parent, { ...interrupt, from }, "int-1");
    expect(lines[0].interrupt.from).toEqual({ name: "Hawk", via: ["Finch"] });
    expect(JSON.stringify(lines[0])).not.toContain("daytona");
    expect(JSON.stringify(lines[0])).not.toContain("hawk.internal");
  });

  it("writes callbacks and spend whole", () => {
    const { channel, lines } = setUp();
    const callback = { type: "callback", name: "onToolCallStart", data: { toolName: "greet" } };
    const usage = { type: "invocationUsage", cost: 0.5, tokens: { totalTokens: 12 } };
    channel.parent.send(callback);
    channel.parent.send(usage);
    channel.parent.send({ type: "invocationUsageIncomplete" });
    expect(lines).toEqual([callback, usage, { type: "invocationUsageIncomplete" }]);
    for (const line of lines) {
      expect(streamLineSchema.safeParse(line).success).toBe(true);
    }
  });

  it("writes only the callbacks the caller named", () => {
    const { channel, lines } = setUp({ callbacks: ["onToolCallEnd"] });
    channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
    channel.parent.send({ type: "callback", name: "onToolCallEnd", data: {} });
    expect(lines.map((line) => line.name)).toEqual(["onToolCallEnd"]);
  });

  it("writes no callback for a caller that named none", () => {
    const { channel, lines } = setUp({ callbacks: [] });
    channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
    expect(lines).toEqual([]);
  });

  // What the runtime sends when an interrupt cannot be serialized.
  it("writes nothing for an error message, and logs it", () => {
    const { channel, lines, logged } = setUp();
    channel.parent.send({ type: "error", error: "Failed to serialize interrupt payload" });
    expect(lines).toEqual([]);
    expect(logged.join("\n")).toContain("Failed to serialize interrupt payload");
  });

  describe("limits", () => {
    const large = "x".repeat(STREAM_LINE_MAX_BYTES);

    it("drops a callback that is over the line limit, and carries on", () => {
      const { channel, lines, logged } = setUp();
      channel.parent.send({ type: "callback", name: "onLLMCallEnd", data: { text: large } });
      channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
      expect(lines.map((line) => line.name)).toEqual(["onToolCallStart"]);
      expect(logged).toHaveLength(1);
    });

    it("drops a callback while the caller has too much unread", () => {
      let unsent = UNSENT_MAX_BYTES + 1;
      const { channel, lines, logged } = setUp({ unsentBytes: () => unsent });
      channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
      channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
      expect(lines).toEqual([]);
      // Said once, however many are dropped.
      expect(logged).toHaveLength(1);
      unsent = 0;
      channel.parent.send({ type: "callback", name: "onToolCallEnd", data: {} });
      expect(lines.map((line) => line.name)).toEqual(["onToolCallEnd"]);
    });

    // Log lines share the reply with the events the caller shows.
    it("drops a log line before any other callback", () => {
      const { channel, lines } = setUp({
        unsentBytes: () => UNSENT_LOG_MAX_BYTES + 1,
        callbacks: ["onLog", "onToolCallStart"],
      });
      channel.parent.send({ type: "callback", name: "onLog", data: { traceId: "t", line: "{}" } });
      channel.parent.send({ type: "callback", name: "onToolCallStart", data: {} });
      expect(lines.map((line) => line.name)).toEqual(["onToolCallStart"]);
    });

    it("wants the run's log only when the caller named onLog", () => {
      expect(setUp({ callbacks: ["onLog"] }).channel.parent.wantsLog).toBe(true);
      expect(setUp({ callbacks: ["onToolCallStart"] }).channel.parent.wantsLog).toBe(false);
      expect(setUp().channel.parent.wantsLog).toBe(false);
    });

    it("still writes an interrupt while the caller has too much unread", () => {
      const { channel, lines } = setUp({ unsentBytes: () => UNSENT_MAX_BYTES + 1 });
      void sendInterruptOn(channel.parent, interrupt, "int-1");
      expect(lines).toHaveLength(1);
    });

    it("ends the call when an interrupt is over the line limit", async () => {
      const { channel, lines } = setUp();
      const outcome = await sendInterruptOn(
        channel.parent,
        { ...interrupt, data: { text: large } },
        "int-1",
      );
      expect(outcome).toEqual({ kind: "rejected", value: REPLY_TOO_LARGE });
      expect(lines).toEqual([]);
      // The run is stopped, and whatever it returned is not what is sent.
      expect(channel.signal.aborted).toBe(true);
      const tooLarge = { type: "result", reply: { success: false, error: REPLY_TOO_LARGE } };
      const ended = channel.end({ type: "result", reply: { success: true, value: "done" } });
      expect(ended).toEqual({ status: 200, body: tooLarge, stream: true });
    });

    it("ends a stream with a failure when its last line is over the limit", () => {
      const tooLarge = { type: "result", reply: { success: false, error: REPLY_TOO_LARGE } };
      expect(streamEnd({ type: "result", reply: { success: true, value: large } }).body).toEqual(
        tooLarge,
      );
      const fits = { type: "result" as const, reply: { success: true as const, value: "ok" } };
      expect(streamEnd(fits)).toEqual({ status: 200, body: fits, stream: true });
    });
  });
});
