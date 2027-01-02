import { describe, it, expect, afterEach } from "vitest";
import { RuntimeContext } from "./context.js";
import { Checkpoint } from "./checkpointStore.js";
import { AgencyCancelledError } from "../errors.js";

function makeMockCtx() {
  return new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test-api-key",
      projectId: "test-project",
      debugMode: false,
    },
    smoltalkDefaults: {},
    dirname: "/tmp",
  });
}

describe("trace id minting", () => {
  afterEach(() => {
    delete process.env.AGENCY_TRACE_ID;
  });

  it("takes the trace id from AGENCY_TRACE_ID when none is explicit", () => {
    process.env.AGENCY_TRACE_ID = "trace-from-env";
    expect((makeMockCtx() as any).statelogConfig.traceId).toBe("trace-from-env");
  });

  it("an explicit traceId beats the env var", () => {
    process.env.AGENCY_TRACE_ID = "trace-from-env";
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "https://example.com",
        apiKey: "test-api-key",
        projectId: "test-project",
        debugMode: false,
        traceId: "explicit-trace",
      },
      smoltalkDefaults: {},
      dirname: "/tmp",
    });
    expect((ctx as any).statelogConfig.traceId).toBe("explicit-trace");
  });
});

describe("RuntimeContext", () => {
  it("should initialize debugger field as null", () => {
    const ctx = makeMockCtx();
    expect(ctx.debuggerState).toBeNull();
  });

  describe("abort / cancel", () => {
    it("should initialize with a fresh AbortController", () => {
      const ctx = makeMockCtx();
      expect(ctx.abortController).toBeInstanceOf(AbortController);
      expect(ctx.aborted).toBe(false);
    });

    it("cancel() should abort the controller", () => {
      const ctx = makeMockCtx();
      ctx.cancel();
      expect(ctx.aborted).toBe(true);
      expect(ctx.abortController.signal.aborted).toBe(true);
    });

    it("cancel() should set an AgencyCancelledError as the abort reason", () => {
      const ctx = makeMockCtx();
      ctx.cancel("user stop");
      expect(ctx.abortController.signal.reason).toBeInstanceOf(AgencyCancelledError);
      expect(ctx.abortController.signal.reason.message).toBe("user stop");
    });

    it("cancel() should be idempotent", () => {
      const ctx = makeMockCtx();
      ctx.cancel("first");
      ctx.cancel("second");
      expect(ctx.abortController.signal.reason.message).toBe("first");
    });

    it("createExecutionContext should get a fresh AbortController", async () => {
      const ctx = makeMockCtx();
      const execCtx = await ctx.createExecutionContext({ runId: "foo" });
      expect(execCtx.abortController).toBeInstanceOf(AbortController);
      expect(execCtx.abortController).not.toBe(ctx.abortController);
      expect(execCtx.aborted).toBe(false);
    });

    it("cleanup() should abort the controller", () => {
      const ctx = makeMockCtx();
      expect(ctx.aborted).toBe(false);
      ctx.cleanup();
      expect(ctx.abortController.signal.aborted).toBe(true);
    });
  });

  describe("background jobs", () => {
    it("each execution context starts holding no jobs, in a list of its own", async () => {
      const ctx = makeMockCtx();
      ctx.heldJobs.push({
        handle: { id: "job-000001", kind: "shell", label: "x", startedAt: 0 },
        read: { stdout: 0, stderr: 0 },
        finalRead: false,
        token: "token-1",
      });
      const execCtx = await ctx.createExecutionContext({ runId: "foo" });
      expect(execCtx.heldJobs).toEqual([]);
      expect(execCtx.startingJobs).toBe(0);
    });
  });
});

describe("throwIfCancelled", () => {
  it("throws the recorded cancel reason and otherwise returns", () => {
    const ctx = makeMockCtx();
    expect(() => ctx.throwIfCancelled()).not.toThrow();
    ctx.cancel("stop");
    expect(() => ctx.throwIfCancelled()).toThrow(AgencyCancelledError);
  });
});

// `sandbox.unansweredChildInterrupts`. A resume does not remember its
// caller's `hostConfig`, so the checkpoint carries the setting: a caller
// that forgot to pass it again must not turn it off with no error.
describe("sending on what child processes ask, across a resume", () => {
  const checkpointOf = (ctx: RuntimeContext<any>): Checkpoint => {
    ctx.stateStack.nodesTraversed = ["main"];
    return Checkpoint.fromStateStack(ctx.stateStack, ctx, {
      moduleId: "m",
      scopeName: "main",
      stepPath: "0",
    });
  };
  const sendOn = { sandbox: { unansweredChildInterrupts: "propagate" as const } };

  it("is kept by a resume whose caller left the setting out", async () => {
    const first = await makeMockCtx().createExecutionContext({
      runId: "run-1",
      hostConfig: sendOn,
    });
    const checkpoint = checkpointOf(first);
    expect(checkpoint.toJSON().sendsOnChildInterrupts).toBe(true);

    const resumed = await makeMockCtx().createExecutionContext({ runId: "run-1" });
    expect(resumed.unansweredChildInterrupts).toBe("pass");
    resumed.restoreState(Checkpoint.fromJSON(JSON.parse(JSON.stringify(checkpoint.toJSON())))!);
    expect(resumed.unansweredChildInterrupts).toBe("propagate");
  });

  it.each([
    ["restrictChildModelCalls", "restrictsChildModelCalls"],
    ["containChildren", "containsChildren"],
  ] as const)("does the same for %s", async (setting, savedAs) => {
    const first = await makeMockCtx().createExecutionContext({
      runId: "run-1",
      hostConfig: { sandbox: { [setting]: true } },
    });
    const saved = JSON.parse(JSON.stringify(checkpointOf(first).toJSON()));

    const resumed = await makeMockCtx().createExecutionContext({ runId: "run-1" });
    expect(resumed[setting]).toBe(false);
    resumed.restoreState(Checkpoint.fromJSON(saved)!);
    expect(resumed[setting]).toBe(true);

    // One from a run without it changes nothing.
    const off = checkpointOf(await makeMockCtx().createExecutionContext({ runId: "run-1" }));
    expect(off.toJSON()).not.toHaveProperty(savedAs);
    resumed.restoreState(off);
    expect(resumed[setting]).toBe(true);
  });

  // A checkpoint cannot loosen the setting: one from a "pass" run, or from
  // before the field, changes nothing.
  it("is not turned off by a checkpoint of a run that did not have it", async () => {
    const first = await makeMockCtx().createExecutionContext({ runId: "run-1" });
    const checkpoint = checkpointOf(first);
    expect(checkpoint.toJSON()).not.toHaveProperty("sendsOnChildInterrupts");

    const resumed = await makeMockCtx().createExecutionContext({
      runId: "run-1",
      hostConfig: sendOn,
    });
    resumed.restoreState(checkpoint);
    expect(resumed.unansweredChildInterrupts).toBe("propagate");
  });
});

describe("the count of started programs", () => {
  it("starts at zero, on a context and on the execution context made from it", async () => {
    const ctx = makeMockCtx();
    expect(ctx.spawnCount).toBe(0);
    ctx.spawnCount = 4;
    const execCtx = await ctx.createExecutionContext({ runId: "run-1" });
    expect(execCtx.spawnCount).toBe(0);
  });

  // A resume in a new process: the context starts at zero.
  it("takes a saved count that is larger than its own", () => {
    const ctx = makeMockCtx();
    ctx.adoptSpawnCount(3);
    expect(ctx.spawnCount).toBe(3);
  });

  // A restore() after two more starts: those processes were still started.
  it("keeps its own count when the saved one is smaller", () => {
    const ctx = makeMockCtx();
    ctx.spawnCount = 5;
    ctx.adoptSpawnCount(3);
    expect(ctx.spawnCount).toBe(5);
  });

  it("is carried by a checkpoint into the context that restores it", async () => {
    const first = await makeMockCtx().createExecutionContext({ runId: "run-1" });
    first.spawnCount = 3;
    first.stateStack.nodesTraversed = ["main"];
    const checkpoint = Checkpoint.fromStateStack(first.stateStack, first, {
      moduleId: "m",
      scopeName: "main",
      stepPath: "0",
    });
    const resumed = await makeMockCtx().createExecutionContext({ runId: "run-1" });
    resumed.restoreState(checkpoint);
    expect(resumed.spawnCount).toBe(3);
  });

  // A checkpoint from before the field.
  it("is unchanged by a checkpoint that saved no count", () => {
    const ctx = makeMockCtx();
    ctx.spawnCount = 2;
    ctx.adoptSpawnCount(undefined);
    expect(ctx.spawnCount).toBe(2);
  });
});
