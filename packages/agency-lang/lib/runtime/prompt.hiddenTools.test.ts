import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import * as smoltalk from "smoltalk";
import { AgencyFunction } from "./agencyFunction.js";
import { runInTestContext, type Run } from "./asyncContext.js";
import type { LLMMock } from "./deterministicClient.js";
import { runPrompt } from "./prompt.js";
import { MessageThread } from "./state/messageThread.js";
import { ThreadStore } from "./state/threadStore.js";
import { makeCtx, RecordingClient } from "./promptTestHelpers.js";
import { compactedMessages } from "../stdlib/agentCompaction.js";
import { isInsideCallback } from "./hooks.js";

/** The loop's side of hidden tools: what each request declares hidden, and
 *  the switch changes it records on the thread. See
 *  docs/dev/runtime/tool-lists.md. */

function tool(name: string): AgencyFunction {
  return new AgencyFunction({
    name,
    module: "test.agency",
    fn: () => `${name} ran`,
    params: [],
    toolDefinition: { name, description: `The ${name} tool.`, schema: z.object({}) },
  });
}

const note = tool("note");
const runOn = tool("runOn");
const startMachine = tool("startMachine");

/** A hidden-tools function that returns `tools`, as setHiddenTools stores it. */
function catalogOf(...tools: AgencyFunction[]): AgencyFunction {
  return new AgencyFunction({
    name: "catalog",
    module: "test.agency",
    fn: () => tools,
    params: [],
    toolDefinition: null,
  });
}

function setup(mocks: LLMMock[]) {
  const ctx = makeCtx();
  const client = new RecordingClient(mocks);
  ctx.setLLMClient(client);
  vi.spyOn(ctx.statelogClient, "promptCompletion").mockResolvedValue();
  const warn = vi.spyOn(ctx.statelogClient, "warn").mockResolvedValue();
  const threads = ThreadStore.withDefaultActive(ctx.statelogClient);
  return { ctx, client, threads, warn };
}

function call(run: Run, thread: MessageThread, tools: AgencyFunction[], model?: string) {
  return runPrompt(run, {
    prompt: "go",
    messages: thread,
    clientConfig: { tools, ...(model && { model }) } as any,
  });
}

/** Every tool change the request's messages carry, in order. */
function changesIn(messages: smoltalk.Message[]): smoltalk.ToolChange[] {
  return messages.flatMap((m) => {
    const change = (m as any).toolChange as smoltalk.ToolChange | undefined;
    return change ? [change] : [];
  });
}

describe("hidden tools in the tool loop", () => {
  it("declares the catalog and switches on an offered catalog tool once", async () => {
    const s = setup([{ toolCall: { name: "runOn", args: {} } }, { return: "done" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn, startMachine);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn]),
    );
    expect(s.client.offered).toEqual([
      ["note", "runOn"],
      ["note", "runOn"],
    ]);
    expect(s.client.hidden).toEqual([
      ["runOn", "startMachine"],
      ["runOn", "startMachine"],
    ]);
    // The prompt carries the switch, and the second request adds none.
    const [first, second] = s.client.requests;
    expect(first.at(-1)?.role).toBe("user");
    expect(changesIn(first)).toEqual([{ added: ["runOn"], removed: [] }]);
    expect(changesIn(second)).toEqual([{ added: ["runOn"], removed: [] }]);
  });

  it("leaves out a catalog tool that is on and leaves the offered list", async () => {
    const s = setup([{ return: "one" }, { return: "two" }, { return: "three" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, async (run) => {
      await call(run, thread, [note, runOn]);
      await call(run, thread, [note]);
      await call(run, thread, [note, runOn]);
    });
    // The second request switches nothing off and does not declare runOn.
    expect(s.client.hidden[1]).toEqual([]);
    expect(changesIn(s.client.requests[1])).toEqual([{ added: ["runOn"], removed: [] }]);
    // Offered again, it is declared and the first switch still holds.
    expect(s.client.hidden[2]).toEqual(["runOn"]);
    expect(changesIn(s.client.requests[2])).toEqual([{ added: ["runOn"], removed: [] }]);
  });

  it("refuses a call to a tool that is only in the catalog", async () => {
    const s = setup([{ toolCall: { name: "startMachine", args: {} } }, { return: "done" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn, startMachine);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn]),
    );
    const results = thread.getMessages().filter((m) => m.role === "tool");
    expect(results).toHaveLength(1);
    expect(String(results[0].content)).toBe(
      "Error: startMachine is not one of your tools right now, so this call was not run. Your " +
        "tools are: note, runOn. If one of them can do this work, call it. Otherwise continue " +
        "without startMachine.",
    );
  });

  it("switches the tools on again when the message that carried the switch is gone", async () => {
    const s = setup([{ return: "one" }, { return: "two" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, async (run) => {
      await call(run, thread, [note, runOn]);
      // As compaction would: the prompt that carried the switch is gone.
      thread.removeAt(0);
      await call(run, thread, [note, runOn]);
    });
    expect(changesIn(s.client.requests[1])).toEqual([{ added: ["runOn"], removed: [] }]);
  });

  it("declares nothing and records no change on a thread with no hidden tools", async () => {
    const s = setup([{ toolCall: { name: "runOn", args: {} } }, { return: "done" }]);
    const thread = new MessageThread();
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn]),
    );
    expect(s.client.hidden).toEqual([[], []]);
    expect(changesIn(thread.getMessages())).toEqual([]);
    const warnings = s.warn.mock.calls.filter(([e]) => e.warnType === "hiddenToolsUnused");
    expect(warnings).toHaveLength(0);
  });

  it("records no change for a call that offers no tools", async () => {
    const s = setup([{ return: "summary" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) => call(run, thread, []));
    expect(changesIn(thread.getMessages())).toEqual([]);
  });

  it("does not call the hidden-tools function for a call that offers no tools", async () => {
    const s = setup([{ return: "summary" }]);
    let calls = 0;
    const thread = new MessageThread();
    thread.hiddenToolsFunction = new AgencyFunction({
      name: "countingCatalog",
      module: "test.agency",
      fn: () => {
        calls += 1;
        return [runOn];
      },
      params: [],
      toolDefinition: null,
    });
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) => call(run, thread, []));
    expect(calls).toBe(0);
    expect(s.client.hidden).toEqual([[]]);
  });

  it("runs the hidden-tools function as a callback body, so the debugger does not stop in it", async () => {
    const s = setup([{ return: "done" }]);
    let insideCallback: boolean | null = null;
    const thread = new MessageThread();
    thread.hiddenToolsFunction = new AgencyFunction({
      name: "watchingCatalog",
      module: "test.agency",
      fn: (run: Run) => {
        insideCallback = isInsideCallback(run);
        return [runOn];
      },
      params: [],
      toolDefinition: null,
    });
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn]),
    );
    expect(insideCallback).toBe(true);
  });

  it("warns once per llm() call when the model cannot use hidden tools", async () => {
    const s = setup([{ toolCall: { name: "runOn", args: {} } }, { return: "done" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn]),
    );
    const warnings = s.warn.mock.calls.filter(([e]) => e.warnType === "hiddenToolsUnused");
    expect(warnings).toHaveLength(1);
  });

  it("does not warn for a model that can use hidden tools", async () => {
    const s = setup([{ return: "done" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn], "claude-haiku-5-5"),
    );
    const warnings = s.warn.mock.calls.filter(([e]) => e.warnType === "hiddenToolsUnused");
    expect(warnings).toHaveLength(0);
  });

  it("refuses a catalog tool that shares a name with a different offered tool", async () => {
    const s = setup([{ return: "done" }]);
    const thread = new MessageThread();
    const otherRunOn = new AgencyFunction({
      name: "runOn",
      module: "other.agency",
      fn: () => "other",
      params: [],
      toolDefinition: { name: "runOn", description: "Another.", schema: z.object({}) },
    });
    thread.hiddenToolsFunction = catalogOf(otherRunOn);
    await expect(
      runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
        call(run, thread, [note, runOn]),
      ),
    ).rejects.toThrow(/same name as a different tool/);
  });

  it("sends the same catalog and changes after the model changes mid-thread", async () => {
    const s = setup([{ return: "one" }]);
    const second = new RecordingClient([{ return: "two" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, async (run) => {
      await call(run, thread, [note, runOn], "claude-haiku-5-5");
      s.ctx.setLLMClient(second);
      await call(run, thread, [note, runOn], "gpt-5.4");
    });
    // smoltalk picks the mode from the model; Agency sends the same values.
    expect(second.hidden).toEqual([["runOn"]]);
    expect(changesIn(second.requests[0])).toEqual([{ added: ["runOn"], removed: [] }]);
  });

  it("switches the tools on again after compaction drops the message that carried the switch", async () => {
    const s = setup([{ return: "one" }, { return: "two" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, async (run) => {
      await call(run, thread, [note, runOn]);
      const summarized = thread.getMessages();
      thread.setMessages(
        compactedMessages(
          { head: [], previousSummary: null, summarized, kept: [] } as any,
          "they talked",
        ),
      );
      await call(run, thread, [note, runOn]);
    });
    expect(changesIn(s.client.requests[1])).toEqual([{ added: ["runOn"], removed: [] }]);
  });

  it("leaves the caller's tools out of a handoff's request on its thread, and its own out after", async () => {
    const codeTool = tool("codeTool");
    const coder = new AgencyFunction({
      name: "coder",
      module: "test.agency",
      fn: (run: Run) =>
        runPrompt(run, {
          prompt: "write the code",
          messages: run.threads.getOrCreateActive(),
          clientConfig: { tools: [note, codeTool] } as any,
        }),
      params: [],
      markers: { handoff: true },
      toolDefinition: { name: "coder", description: "Write code.", schema: z.object({}) },
    });
    const s = setup([
      { toolCall: { name: "coder", args: {} } },
      { return: "coded" },
      { return: "done" },
    ]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = catalogOf(runOn, codeTool);
    await runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) =>
      call(run, thread, [note, runOn, coder]),
    );
    expect(s.client.requests).toHaveLength(3);
    // The coder switches its own tool on and leaves runOn out.
    expect(changesIn(s.client.requests[1])).toEqual([
      { added: ["runOn"], removed: [] },
      { added: ["codeTool"], removed: [] },
    ]);
    expect(s.client.hidden[1]).toEqual(["codeTool"]);
    // The coordinator records nothing new, and leaves codeTool out.
    expect(changesIn(s.client.requests[2])).toEqual([
      { added: ["runOn"], removed: [] },
      { added: ["codeTool"], removed: [] },
    ]);
    expect(s.client.hidden[2]).toEqual(["runOn"]);
  });

  it("names the function when the hidden-tools function returns something that is not a list", async () => {
    const s = setup([{ return: "done" }]);
    const thread = new MessageThread();
    thread.hiddenToolsFunction = new AgencyFunction({
      name: "badCatalog",
      module: "test.agency",
      fn: () => "not a list",
      params: [],
      toolDefinition: null,
    });
    await expect(
      runInTestContext(s.ctx, s.ctx.stateStack, s.threads, (run) => call(run, thread, [note])),
    ).rejects.toThrow(/badCatalog returned string/);
  });
});
