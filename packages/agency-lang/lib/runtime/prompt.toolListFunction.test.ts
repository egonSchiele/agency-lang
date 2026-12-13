import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import * as smoltalk from "smoltalk";
import { AgencyFunction } from "./agencyFunction.js";
import { runInTestContext, type Run } from "./asyncContext.js";
import type { LLMMock } from "./deterministicClient.js";
import { interrupt } from "./interrupts.js";
import { runPrompt } from "./prompt.js";
import { MessageThread } from "./state/messageThread.js";
import { ThreadStore } from "./state/threadStore.js";
import { makeCtx, RecordingClient } from "./promptTestHelpers.js";

/** `tools:` as a function: when the loop calls it, what each request
 *  offers, and how a pause and a bad value come back. See
 *  docs/dev/runtime/tool-lists.md. */

function tool(name: string, fn: () => unknown = () => `${name} ran`): AgencyFunction {
  return new AgencyFunction({
    name,
    module: "test.agency",
    fn,
    params: [],
    toolDefinition: { name, description: `The ${name} tool.`, schema: z.object({}) },
  });
}

/** A list function, as `tools:` gets it. */
function listFunction(name: string, list: () => unknown): AgencyFunction {
  return new AgencyFunction({
    name,
    module: "test.agency",
    fn: list,
    params: [],
    toolDefinition: null,
  });
}

function setup(mocks: LLMMock[]) {
  const ctx = makeCtx();
  const client = new RecordingClient(mocks);
  ctx.setLLMClient(client);
  vi.spyOn(ctx.statelogClient, "promptCompletion").mockResolvedValue();
  vi.spyOn(ctx.statelogClient, "warn").mockResolvedValue();
  const checkpoints = vi.spyOn(ctx.statelogClient, "checkpointCreated").mockResolvedValue();
  const threads = ThreadStore.withDefaultActive(ctx.statelogClient);
  return { ctx, client, threads, checkpoints };
}

function call(run: Run, thread: MessageThread, tools: AgencyFunction, maxToolCallRounds?: number) {
  return runPrompt(run, {
    prompt: "go",
    messages: thread,
    clientConfig: { tools, ...(maxToolCallRounds && { maxToolCallRounds }) } as any,
  });
}

describe("tools: as a function", () => {
  it("is called before the first request and after each round, and each request offers its list", async () => {
    const s = setup([
      { toolCall: { name: "addWeather", args: {} } },
      { toolCall: { name: "getWeather", args: {} } },
      { return: "done" },
    ]);
    let added: AgencyFunction[] = [];
    let calls = 0;
    const getWeather = tool("getWeather", () => "Oslo: 18C");
    const addWeather = tool("addWeather", () => {
      added = [getWeather];
      return "added";
    });
    const list = listFunction("myTools", () => {
      calls += 1;
      return [addWeather, ...added];
    });
    const thread = new MessageThread();
    const result = await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, list),
    );
    expect(result).toBe("done");
    expect(calls).toBe(3);
    expect(s.client.offered).toEqual([
      ["addWeather"],
      ["addWeather", "getWeather"],
      ["addWeather", "getWeather"],
    ]);
    const results = thread.getMessages().filter((m) => m.role === "tool");
    expect(results.map((m) => String(m.content))).toEqual(["added", "Oslo: 18C"]);
  });

  it("is not called after the round that reaches the cap, and the current list stays", async () => {
    const s = setup([{ toolCall: { name: "ping", args: {} } }, { return: "done" }]);
    let calls = 0;
    const list = listFunction("myTools", () => {
      calls += 1;
      return [tool("ping")];
    });
    const thread = new MessageThread();
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) => call(run, thread, list, 1));
    expect(calls).toBe(1);
    expect(s.client.offered).toEqual([["ping"], []]);
  });

  it("returns a pause in the list function with one checkpoint", async () => {
    const s = setup([{ return: "done" }]);
    const list = listFunction("pausingTools", () => [
      interrupt({ effect: "test::pick", message: "pick", data: {}, origin: "test", runId: "r1" }),
    ]);
    // A pause takes a checkpoint, which names the node it was taken in.
    s.ctx.stateStack.nodesTraversed = ["main"];
    const thread = new MessageThread();
    const result = await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, list),
    );
    expect(Array.isArray(result)).toBe(true);
    expect(result[0].effect).toBe("test::pick");
    expect(s.checkpoints).toHaveBeenCalledTimes(1);
    expect(s.client.offered).toEqual([]);
  });

  it("names the function when it returns something that is not a list", async () => {
    const s = setup([{ return: "done" }]);
    const list = listFunction("badTools", () => "read");
    await expect(
      runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
        call(run, new MessageThread(), list),
      ),
    ).rejects.toThrow(/badTools returned string/);
  });

  it("sends a tool learned in a round hidden and switched on, with the front unchanged", async () => {
    const s = setup([{ toolCall: { name: "learnIt", args: {} } }, { return: "done" }]);
    let learned: AgencyFunction[] = [];
    const getWeather = tool("getWeather");
    const note = tool("note");
    const learnIt = tool("learnIt", () => {
      learned = [getWeather];
      return "learned";
    });
    const thread = new MessageThread();
    thread.hiddenToolsFunction = listFunction("catalog", () => learned);
    const list = listFunction("myTools", () => [note, learnIt, ...learned]);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) => call(run, thread, list));
    expect(s.client.hidden).toEqual([[], ["getWeather"]]);
    const front = (index: number) =>
      s.client.offered[index].filter((name) => !s.client.hidden[index].includes(name));
    expect(front(1)).toEqual(front(0));
    const switched = s.client.requests[1].flatMap((m) => {
      const change = (m as any).toolChange as smoltalk.ToolChange | undefined;
      return change ? [change] : [];
    });
    expect(switched).toEqual([{ added: ["getWeather"], removed: [] }]);
  });
});
