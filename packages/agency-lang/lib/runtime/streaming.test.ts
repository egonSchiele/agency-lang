import { describe, it, expect, vi, afterEach } from "vitest";
import type { StreamChunk } from "smoltalk";
import { handleStreamingResponse } from "./streaming.js";
import { runInTestContext } from "./asyncContext.js";
import { ThreadStore } from "./state/threadStore.js";
import { makeMockCtx } from "./__tests__/testHelpers.js";
import { _currentThreadId, _currentThreadIdentity } from "../stdlib/threads.js";
import type { CallbackMap } from "./hooks.js";

type StreamData = CallbackMap["onStream"];

const DONE = { output: "hi", toolCalls: [], model: "test" } as any;

async function* chunks(list: StreamChunk[]): AsyncGenerator<StreamChunk> {
  for (const chunk of list) {
    yield chunk;
  }
}

/** A thread store with one thread, made active. */
function storeWithActiveThread(): ThreadStore {
  const threads = new ThreadStore();
  threads.pushActive(threads.create());
  return threads;
}

/** Stream `list` on a run whose threads are `threads`. Returns what
 *  `onStream` received, the result, and the thread id and identity Agency
 *  code on that run reads with `currentThreadId()` and
 *  `currentThreadIdentity()`. */
async function stream(args: {
  ctx: any;
  threads: ThreadStore;
  list: StreamChunk[];
}): Promise<{ result: any; expectedThread: string; expectedIdentity: string }> {
  return runInTestContext(args.ctx, args.ctx.stateStack, args.threads, async (run) => {
    const expectedThread = _currentThreadId();
    const expectedIdentity = _currentThreadIdentity();
    const result = await handleStreamingResponse({
      run,
      ctx: args.ctx,
      completion: chunks(args.list),
      prompt: "p",
    });
    return { result, expectedThread, expectedIdentity };
  });
}

/** The mock context, with a log that takes the debug lines the
 *  no-listener path writes. */
function quietCtx(): any {
  const ctx = makeMockCtx();
  ctx.statelogClient.debug = () => undefined;
  return ctx;
}

function listeningCtx(seen: StreamData[]): any {
  const ctx = quietCtx();
  ctx.callbacks = { onStream: (data: StreamData) => void seen.push(data) };
  return ctx;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("handleStreamingResponse", () => {
  it("each chunk carries the call's id and thread", async () => {
    const seen: StreamData[] = [];
    const ctx = listeningCtx(seen);
    const threads = storeWithActiveThread();
    const list: StreamChunk[] = [
      { type: "text", text: "h" },
      { type: "text", text: "i" },
      { type: "done", result: DONE },
    ];
    const first = await stream({ ctx, threads, list });
    const second = await stream({ ctx, threads, list });

    expect(first.expectedThread).toMatch(/^t\d+$/);
    expect(seen).toHaveLength(6);
    const firstIds = new Set(seen.slice(0, 3).map((chunk) => chunk.callId));
    const secondIds = new Set(seen.slice(3).map((chunk) => chunk.callId));
    expect(firstIds.size).toBe(1);
    expect(secondIds.size).toBe(1);
    expect([...firstIds][0]).not.toBe([...secondIds][0]);
    for (const chunk of seen) {
      expect(chunk.threadId).toBe(first.expectedThread);
    }
    expect(second.expectedThread).toBe(first.expectedThread);
  });

  it("a progress note is delivered as commentary, in order with the text", async () => {
    const seen: StreamData[] = [];
    const list: StreamChunk[] = [
      { type: "commentary", text: "I'm checking the docs." },
      { type: "text", text: "It is 26." },
      { type: "done", result: DONE },
    ];
    await stream({ ctx: listeningCtx(seen), threads: storeWithActiveThread(), list });

    expect(seen).toMatchObject([
      { type: "commentary", text: "I'm checking the docs." },
      { type: "text", text: "It is 26." },
      { type: "done" },
    ]);
  });

  it("a chunk from a branch carries the branch's thread", async () => {
    const seen: StreamData[] = [];
    const ctx = listeningCtx(seen);
    const parent = storeWithActiveThread();
    const branch = storeWithActiveThread();
    branch.pushActive(branch.createSubthread());
    const list: StreamChunk[] = [
      { type: "text", text: "x" },
      { type: "done", result: DONE },
    ];
    const inParent = await stream({ ctx, threads: parent, list });
    const inBranch = await stream({ ctx, threads: branch, list });

    expect(inBranch.expectedThread).not.toBe(inParent.expectedThread);
    expect(seen.slice(0, 2).map((chunk) => chunk.threadId)).toEqual([
      inParent.expectedThread,
      inParent.expectedThread,
    ]);
    expect(seen.slice(2).map((chunk) => chunk.threadId)).toEqual([
      inBranch.expectedThread,
      inBranch.expectedThread,
    ]);
  });

  it("two stores' threads share an id and differ in identity", async () => {
    // What a tool call gets: a new store, whose first thread is "t0" again.
    const seen: StreamData[] = [];
    const ctx = listeningCtx(seen);
    const list: StreamChunk[] = [{ type: "done", result: DONE }];
    const caller = await stream({ ctx, threads: storeWithActiveThread(), list });
    const tool = await stream({ ctx, threads: storeWithActiveThread(), list });

    expect(seen.map((chunk) => chunk.threadId)).toEqual([
      caller.expectedThread,
      caller.expectedThread,
    ]);
    expect(caller.expectedIdentity).not.toBe("");
    expect(tool.expectedIdentity).not.toBe(caller.expectedIdentity);
    expect(seen.map((chunk) => chunk.threadIdentity)).toEqual([
      caller.expectedIdentity,
      tool.expectedIdentity,
    ]);
  });

  it("nothing is printed when no one listens", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const ctx = quietCtx();
    const toolCall = { id: "c1", name: "look", arguments: {} } as any;
    const { result } = await stream({
      ctx,
      threads: storeWithActiveThread(),
      list: [
        { type: "text", text: "hi" },
        { type: "tool_call", toolCall },
        { type: "done", result: DONE },
      ],
    });

    expect(log).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, value: { completion: DONE, toolCalls: [toolCall] } });
  });

  it("a stream whose done chunk alone carries the tool calls keeps them", async () => {
    const toolCall = { id: "c1", name: "look", arguments: {} } as any;
    const done = { ...DONE, toolCalls: [toolCall] };
    for (const ctx of [quietCtx(), listeningCtx([])]) {
      const { result } = await stream({
        ctx,
        threads: storeWithActiveThread(),
        list: [{ type: "done", result: done }],
      });
      expect(result).toEqual({ success: true, value: { completion: done, toolCalls: [toolCall] } });
    }
  });

  it("a stream with no listener fails with the provider's error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const ctx = quietCtx();
    const { result } = await stream({
      ctx,
      threads: storeWithActiveThread(),
      list: [{ type: "error", error: "boom" } as StreamChunk],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("boom");
  });
});
