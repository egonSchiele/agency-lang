import { describe, it, expect, vi } from "vitest";
import type * as smoltalk from "smoltalk";
import { runInTestContext } from "./asyncContext.js";
import type { LLMMock } from "./deterministicClient.js";
import { runPrompt } from "./prompt.js";
import { makeCtx, noteTool, RecordingClient } from "./promptTestHelpers.js";
import { isFailure } from "./result.js";
import { MessageThread } from "./state/messageThread.js";
import { ThreadStore } from "./state/threadStore.js";

/** Tool calls whose arguments did not all arrive. See "Arguments that did
 *  not arrive" in docs/dev/agents/tool-loop-guards.md. The resume case is in
 *  tests/agency-js/cut-off-arguments-resume/. */

/** The note tool leaves `text` out: what Anthropic sends without streaming. */
const CUT_OFF: LLMMock = { toolCall: { name: "note", args: {} }, stopReason: "length" };
const GOOD: LLMMock = { toolCall: { name: "note", args: { text: "hi" } }, stopReason: "tool_use" };

async function run(mocks: LLMMock[], extraConfig: Record<string, unknown> = {}) {
  const ctx = makeCtx();
  const client = new RecordingClient(mocks);
  ctx.setLLMClient(client);
  vi.spyOn(ctx.statelogClient, "promptCompletion").mockResolvedValue();
  const error = vi.spyOn(ctx.statelogClient, "error").mockResolvedValue();
  const threads = ThreadStore.withDefaultActive(ctx.statelogClient);
  const { note, notes } = noteTool();
  const thread = new MessageThread();
  const result: any = await runInTestContext(ctx, ctx.stateStack, threads, (current) =>
    runPrompt(current, {
      prompt: "go",
      messages: thread,
      clientConfig: { tools: [note], maxRepeatedToolCalls: 0, ...extraConfig } as any,
    }),
  );
  const toolReplies = thread
    .getMessages()
    .filter((message: smoltalk.Message) => message.role === "tool")
    .map((message) => String(message.content));
  return { result, notes, toolReplies, requests: client.requests.length, error };
}

describe("tool arguments that did not arrive", () => {
  it("does not run the tool, and tells the model why", async () => {
    const { result, notes, toolReplies } = await run([CUT_OFF, { return: "done" }]);
    expect(result).toBe("done");
    expect(notes).toEqual([]);
    expect(toolReplies).toHaveLength(1);
    expect(toolReplies[0]).toContain("reached the output limit while writing the arguments");
  });

  it("runs a whole call in the same round", async () => {
    const both: LLMMock = {
      toolCalls: [
        { name: "note", args: { text: "first" } },
        { name: "note", args: {} },
      ],
      stopReason: "length",
    };
    const { notes, toolReplies } = await run([both, { return: "done" }]);
    expect(notes).toEqual(["first"]);
    expect(toolReplies).toHaveLength(2);
  });

  it("ends the call at the third round in a row", async () => {
    const { result, notes, requests, error } = await run([CUT_OFF, CUT_OFF, CUT_OFF]);
    expect(isFailure(result)).toBe(true);
    expect(result.error).toContain("maxTokens");
    expect(notes).toEqual([]);
    expect(requests).toBe(3);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ errorType: "replyCutOff" }));
  });

  it("starts the count again after a round that ran a tool", async () => {
    const { result, requests } = await run([
      CUT_OFF,
      CUT_OFF,
      GOOD,
      CUT_OFF,
      CUT_OFF,
      { return: "done" },
    ]);
    expect(result).toBe("done");
    expect(requests).toBe(6);
  });
});
