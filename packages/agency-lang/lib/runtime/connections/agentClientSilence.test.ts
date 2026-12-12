// The silence limit on a call's reply, on a fake clock. A call has no limit
// on its total time: it fails only when its reply goes quiet for
// `SILENCE_LIMIT_MS`. The tests in lib/serve/agent/agentServer.test.ts run
// the same against a real listener.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SILENCE_LIMIT_MS,
  callTool,
  openCall,
  requestScopes,
  type AgentClientDeps,
  type CallEnding,
} from "./agentClient.js";
import type { HeldConnection } from "./heldConnections.js";
import { STREAM_CONTENT_TYPE, type StreamLine } from "./messages.js";

const ADDRESS = "http://bmo.test:8700";
const HELD: HeldConnection = { id: "conn-0123456789ab", address: ADDRESS, secret: "s" };
const STOPPED = { success: false, error: `The agent at \`${ADDRESS}\` stopped answering.` };
const BEAT_MS = 20_000;
const encoder = new TextEncoder();

const started: StreamLine = { type: "callback", name: "onNodeStart", data: { nodeName: "a" } };
const done: StreamLine = { type: "result", reply: { success: true, value: "Hello" } };

/** A reply whose body the test writes as the fake clock moves. Its
 *  `fetch` ignores the request's signal, so a test sees the limit fail
 *  the read on its own. `headersAfterMs` holds the headers back. */
function writtenByHand(contentType: string, headersAfterMs = 0) {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      body = controller;
    },
  });
  const deps: AgentClientDeps = {
    signal: new AbortController().signal,
    fetch: async () => {
      await new Promise((resolve) => setTimeout(resolve, headersAfterMs));
      return new Response(stream, { status: 200, headers: { "Content-Type": contentType } });
    },
  };
  return {
    deps,
    write: (text: string) => body.enqueue(encoder.encode(text)),
    end: () => body.close(),
    /** The connection drops, as when the agent's process is killed. */
    drop: () => body.error(new TypeError("terminated")),
  };
}

/** Whether `promise` has settled, without waiting for it. */
function watched<T>(promise: Promise<T>) {
  const state = { settled: false };
  void promise.then(() => {
    state.settled = true;
  });
  return state;
}

/** Sends a space every beat for `ms`, as `agency listen` does. */
async function beatFor(write: (text: string) => void, ms: number) {
  for (let passed = 0; passed < ms; passed += BEAT_MS) {
    write(" ");
    await vi.advanceTimersByTimeAsync(BEAT_MS);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a plain call", () => {
  it("is answered after 31 minutes of spaces", async () => {
    const reply = writtenByHand("application/json");
    const result = callTool(reply.deps, HELD, "work", {});
    await beatFor(reply.write, 31 * 60 * 1000);
    reply.write(JSON.stringify({ success: true, value: "done" }));
    reply.end();
    expect(await result).toEqual({ success: true, value: "done" });
    // The clock was stopped: nothing is left to keep a process alive.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails when its reply goes silent for the limit", async () => {
    const reply = writtenByHand("application/json");
    const result = callTool(reply.deps, HELD, "work", {});
    const state = watched(result);
    reply.write(" ");
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(STOPPED);
  });

  it("waits for the headers as long as the platform does", async () => {
    const reply = writtenByHand("application/json", SILENCE_LIMIT_MS * 3);
    const result = callTool(reply.deps, HELD, "work", {});
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS * 3);
    reply.write(JSON.stringify({ success: true, value: "late" }));
    reply.end();
    expect(await result).toEqual({ success: true, value: "late" });
  });

  it("says it stopped partway when its connection drops after the headers", async () => {
    const reply = writtenByHand("application/json");
    const result = callTool(reply.deps, HELD, "work", {});
    await beatFor(reply.write, 20 * 60 * 1000);
    reply.drop();
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` stopped before its reply was whole.`,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a call over `parent`", () => {
  /** Reads the call's lines in the background, and returns how it ended. */
  async function ending(deps: AgentClientDeps): Promise<Promise<CallEnding>> {
    const call = await openCall(deps, HELD, { tool: "work", args: {} });
    if ("success" in call) {
      throw new Error(call.error);
    }
    void (async () => {
      for await (const _line of call.lines) {
        // Read and dropped: only the ending matters here.
      }
    })();
    return call.end;
  }

  it("is answered after 31 minutes of spaces", async () => {
    const reply = writtenByHand(STREAM_CONTENT_TYPE);
    const end = ending(reply.deps);
    reply.write(JSON.stringify(started) + "\n");
    await beatFor(reply.write, 31 * 60 * 1000);
    reply.write(JSON.stringify(done) + "\n");
    reply.end();
    expect(await await end).toEqual(done);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails when its stream goes silent for the limit", async () => {
    const reply = writtenByHand(STREAM_CONTENT_TYPE);
    const end = ending(reply.deps);
    reply.write(JSON.stringify(started) + "\n");
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS);
    expect(await await end).toEqual(STOPPED);
  });
});

describe("a scope request", () => {
  it("fails when its reply goes silent for the limit", async () => {
    const reply = writtenByHand("application/json");
    const result = requestScopes(reply.deps, HELD, ["parent"]);
    reply.write(" ");
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS);
    expect(await result).toEqual(STOPPED);
  });
});
