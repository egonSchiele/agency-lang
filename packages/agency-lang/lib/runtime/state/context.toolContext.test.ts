import { describe, it, expect, afterEach } from "vitest";
import { getSubprocessRunInfo, setSubprocessRunInfo } from "../subprocessRunInfo.js";
import { RuntimeContext } from "./context.js";
import { StateStack } from "./stateStack.js";
import { inFrameOf } from "../__tests__/testHelpers.js";
import { runAsToolInvocation } from "../toolInvocation.js";

/** A context like the one a new run in this process gets. */
function newContext(): RuntimeContext<any> {
  return new RuntimeContext({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
}

describe("hasToolContext", () => {
  const original = getSubprocessRunInfo();
  afterEach(() => setSubprocessRunInfo(original));

  it("is true only for the run inside the tool call", async () => {
    const ctx = newContext();
    const answers = await inFrameOf(ctx, new StateStack(), async (run) => [
      ctx.hasToolContext(run),
      await runAsToolInvocation(run, new StateStack(), async (toolRun) =>
        ctx.hasToolContext(toolRun),
      ),
      ctx.hasToolContext(run),
    ]);
    expect(answers).toEqual([false, true, false]);
  });

  it("is true in a child process whose parent says so, with no tool call to mark", async () => {
    setSubprocessRunInfo({ depth: 1, inToolCall: true });
    const ctx = newContext();
    await inFrameOf(ctx, new StateStack(), async (run) => {
      expect(ctx.hasToolContext(run)).toBe(true);
      // What endTurn, handBack, and the fetch cache read.
      expect(run.toolInvocationStack).toBeUndefined();
      // What attachToReply reads.
      expect(ctx.isInsideToolCall()).toBe(false);
    });
  });
});
