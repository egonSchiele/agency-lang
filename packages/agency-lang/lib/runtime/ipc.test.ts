import { withParentStatelog, withParentConfig } from "./parentSettings.js";
import { describe, it as baseIt, expect, afterEach, vi } from "vitest";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import {
  cleanupTempDir,
  materializeCompiledScript,
  openRunTempRoot,
  runTempRoot,
  type RunPlace,
} from "./ipc.js";
import * as fs from "fs";
import { safeDeleteDirectoryWithin } from "../utils.js";
import { memoryHost } from "../host/memoryHost.js";
import {
  clampLimits,
  serializeInterruptsForIpc,
  setSubprocessRunInfo,
  getSubprocessRunInfo,
  resolveDepthCap,
  attachSessionHandlers,
  stopOnAbort,
  handleInvocationUsageMessage,
  handleInvocationUsageIncompleteMessage,
  handleCallbackMessage,
  handleChildMessage,
  resolveNodeCallArgs,
  DEFAULT_MAX_SUBPROCESS_DEPTH,
  SUBPROCESS_DEPTH_CEILING,
  buildRunInstruction,
  buildResumeInstruction,
  trustedModulesForChild,
} from "./ipc.js";
import { outcomeForChildProcess, replyToChild } from "./childReply.js";
import {
  parentConfigOverrides,
  withBranchDefaults,
  type ParentSettings,
} from "./parentSettings.js";
import type { HandlerChainOutcome, InterruptSource } from "./interrupts.js";
import { countCalls, countRootCalls, nextCall } from "./state/calledFrom.js";
import { State, StateStack } from "./state/stateStack.js";
import { InvocationUsageMeter } from "./invocationUsage.js";
import { AgencyAbort, AgencyCancelledError } from "./errors.js";
import { CostGuard, isGuardExceededError } from "./guard.js";
import { withTestFrame } from "./__tests__/testHelpers.js";
import { runInTestContext, type Run } from "./asyncContext.js";
import { ThreadStore } from "./state/threadStore.js";
import { RuntimeContext } from "./state/context.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

describe("withParentStatelog", () => {
  it("forwards the parent logFile (absolutized) when the parent logs and the caller set none", () => {
    const out = withParentStatelog(undefined, { observability: true, logFile: "log.jsonl" });
    expect(out).toEqual({
      observability: true,
      log: { logFile: path.resolve(process.cwd(), "log.jsonl") },
    });
  });

  it("an explicit child logFile always wins", () => {
    const overrides = { observability: true, log: { logFile: "child.jsonl" } };
    expect(withParentStatelog(overrides, { observability: true, logFile: "log.jsonl" })).toBe(
      overrides,
    );
  });

  it("forwards nothing when the parent has observability off", () => {
    expect(
      withParentStatelog(undefined, { observability: false, logFile: "log.jsonl" }),
    ).toBeUndefined();
  });

  it("forwards observability alone when the parent has no file sink", () => {
    expect(withParentStatelog(undefined, { observability: true })).toEqual({ observability: true });
  });

  it("forwards the parent's effective remote sink (host/apiKey/projectId/…) so a child traces to the same destination", () => {
    const out = withParentStatelog(undefined, {
      observability: true,
      host: "https://ingest.example",
      apiKey: "call-key",
      projectId: "call-proj",
      requestTimeoutMs: 500,
      maxValueChars: 2000,
      metadata: { environment: "test" },
    });
    expect(out).toEqual({
      observability: true,
      log: {
        host: "https://ingest.example",
        apiKey: "call-key",
        projectId: "call-proj",
        requestTimeoutMs: 500,
        maxValueChars: 2000,
        metadata: { environment: "test" },
      },
    });
  });

  it("the parent's effective sink wins over the child's own log fields", () => {
    const out = withParentStatelog(
      { observability: true, log: { host: "https://child", apiKey: "child-key" } },
      {
        observability: true,
        host: "https://parent",
        apiKey: "parent-key",
        projectId: "parent-proj",
      },
    );
    expect(out).toEqual({
      observability: true,
      log: { host: "https://parent", apiKey: "parent-key", projectId: "parent-proj" },
    });
  });
});

describe("resolveDepthCap", () => {
  afterEach(() => setSubprocessRunInfo({ depth: 0 }));

  it("uses the param cap when no ancestor cap exists", () => {
    expect(resolveDepthCap(DEFAULT_MAX_SUBPROCESS_DEPTH)).toBe(DEFAULT_MAX_SUBPROCESS_DEPTH);
  });

  it("clamps the param cap to the hard ceiling", () => {
    expect(resolveDepthCap(100)).toBe(SUBPROCESS_DEPTH_CEILING);
  });

  it("a tighter ancestor cap always wins", () => {
    setSubprocessRunInfo({ depth: 1, maxDepth: 2 });
    expect(resolveDepthCap(5)).toBe(2);
  });

  it("a looser param cap cannot loosen the ancestor cap", () => {
    setSubprocessRunInfo({ depth: 1, maxDepth: 3 });
    expect(resolveDepthCap(10)).toBe(3);
  });
});

describe("trusted modules on the startup instructions", () => {
  const limits = clampLimits({ wallClock: 1000, memory: 1000, ipcPayload: 1000, stdout: 1000 });
  const identity = {
    depth: 1,
    trustedModules: [{ source: "/p/src/agent", compiled: "/p/dist/agent" }],
  };

  it("a run and a resume instruction carry the same list", () => {
    const run = buildRunInstruction({ scriptPath: "/s.js", node: "main", limits, identity });
    const resume = buildResumeInstruction({
      scriptPath: "/s.js",
      saved: { node: "main", childCheckpoint: {}, interrupts: [] } as any,
      responses: [],
      limits,
      identity,
    });
    expect(run.trustedModules).toEqual(identity.trustedModules);
    expect(resume.trustedModules).toEqual(identity.trustedModules);
  });
});

describe("trustedModulesForChild", () => {
  afterEach(() => setSubprocessRunInfo({ depth: 0 }));
  const agent = { source: "/p/src/agent", compiled: "/p/dist/agent" };
  const other = { source: "/p/src/other", compiled: "/p/dist/other" };
  const child = { subprocessDepth: 1 } as any;

  it("hands the whole list to a program marked with a host file, so a nested workflow may use any entry", () => {
    setSubprocessRunInfo({ depth: 1, trustedModules: [agent, other] });
    expect(trustedModulesForChild(child, { trustedModules: ["/p/dist/agent/lists.js"] })).toEqual([
      agent,
      other,
    ]);
    expect(trustedModulesForChild(child, { trustedModules: [] })).toEqual([]);
    expect(trustedModulesForChild(child, {})).toEqual([]);
  });

  it("hands down nothing for a mark that names a file outside every entry", () => {
    setSubprocessRunInfo({ depth: 1, trustedModules: [agent, other] });
    expect(trustedModulesForChild(child, { trustedModules: ["/etc/hosts"] })).toEqual([]);
    expect(
      trustedModulesForChild(child, { trustedModules: ["/p/dist/agent/lists.js", "/etc/hosts"] }),
    ).toEqual([]);
  });
});

describe("subprocess run info", () => {
  // Module-scoped per-PROCESS state (one run per subprocess). Tests share
  // the module instance, so isolate via afterEach instead of relying on
  // in-test reset ordering.
  afterEach(() => setSubprocessRunInfo({ depth: 0 }));

  it("defaults to depth 0 and round-trips", () => {
    expect(getSubprocessRunInfo()).toEqual({ depth: 0 });
    setSubprocessRunInfo({ runId: "r1", subprocessSessionId: "s1", parentSpanId: "sp1", depth: 1 });
    expect(getSubprocessRunInfo()).toEqual({
      runId: "r1",
      subprocessSessionId: "s1",
      parentSpanId: "sp1",
      depth: 1,
    });
  });

  it("serializeInterruptsForIpc echoes the seeded session id", () => {
    setSubprocessRunInfo({ runId: "r1", subprocessSessionId: "sess-42", depth: 1 });
    const msg = serializeInterruptsForIpc([
      {
        type: "interrupt",
        interruptId: "i1",
        runId: "r1",
        effect: "e",
        message: "m",
        data: {},
        origin: "o",
      } as any,
    ]);
    expect(msg.subprocessSessionId).toBe("sess-42");
  });
});

describe("serializeInterruptsForIpc", () => {
  it("strips per-interrupt checkpoints and hoists the shared one", () => {
    const cp = { id: 1, nodeId: "main", stack: [] };
    const interrupts = [
      {
        type: "interrupt",
        interruptId: "i1",
        runId: "r",
        effect: "std::bash",
        message: "m",
        data: {},
        origin: "o",
        checkpoint: cp,
        checkpointId: 1,
      },
      {
        type: "interrupt",
        interruptId: "i2",
        runId: "r",
        effect: "std::bash",
        message: "m",
        data: {},
        origin: "o",
        checkpoint: cp,
        checkpointId: 1,
      },
    ] as any[];
    const msg = serializeInterruptsForIpc(interrupts as any);
    expect(msg.type).toBe("interrupted");
    expect(msg.checkpoint).toBe(cp);
    expect(msg.interrupts.map((i) => i.interruptId)).toEqual(["i1", "i2"]);
    expect(msg.interrupts[0].runId).toBe("r");
    expect((msg.interrupts[0] as any).checkpoint).toBeUndefined();
    expect((msg.interrupts[0] as any).checkpointId).toBeUndefined();
    // The message must survive the JSON round-trip process.send performs —
    // a class instance anywhere in the tree would silently degrade here.
    expect(JSON.parse(JSON.stringify(msg))).toEqual(msg);
  });
});

describe("clampLimits", () => {
  it("clamps wallClock above 1h to 1h", () => {
    const out = clampLimits({
      wallClock: 10 * 60 * 60 * 1000,
      memory: 1,
      ipcPayload: 1,
      stdout: 1,
    });
    expect(out.wallClock).toBe(60 * 60 * 1000);
  });

  it("clamps memory above 4gb to 4gb", () => {
    const out = clampLimits({
      wallClock: 1,
      memory: 8 * 1024 * 1024 * 1024,
      ipcPayload: 1,
      stdout: 1,
    });
    expect(out.memory).toBe(4 * 1024 * 1024 * 1024);
  });

  it("clamps ipcPayload above 1gb to 1gb", () => {
    const out = clampLimits({
      wallClock: 1,
      memory: 1,
      ipcPayload: 4 * 1024 * 1024 * 1024,
      stdout: 1,
    });
    expect(out.ipcPayload).toBe(1024 * 1024 * 1024);
  });

  it("clamps stdout above 100mb to 100mb", () => {
    const out = clampLimits({
      wallClock: 1,
      memory: 1,
      ipcPayload: 1,
      stdout: 500 * 1024 * 1024,
    });
    expect(out.stdout).toBe(100 * 1024 * 1024);
  });

  it("leaves below-ceiling values unchanged", () => {
    const out = clampLimits({
      wallClock: 30000,
      memory: 256 * 1024 * 1024,
      ipcPayload: 1024,
      stdout: 512,
    });
    expect(out).toEqual({
      wallClock: 30000,
      memory: 256 * 1024 * 1024,
      ipcPayload: 1024,
      stdout: 512,
    });
  });
});

/** One canonical RunSession mock — when `RunSession` gains a field the
 * code under test reads, add it HERE so every suite sees it (the mocks
 * are `any`-typed, so a second hand-rolled literal would go stale
 * silently). Suites layer their specifics via `overrides`. */
/** The run a real session captures as `parentStore`: built from the
 *  session's own ctx, so callbacks fired for the child are read from it. */
const parentRunOf = (session: any): Run =>
  runInTestContext(session.ctx, session.stateStack, new ThreadStore(), (run) => run);

const makeSession = (overrides: Record<string, any> = {}): any => {
  const session = makeBareSession(overrides);
  return { parentStore: parentRunOf(session), ...session };
};

/** A connected fake child that records what stopping it sends and kills. */
const makeStoppableChild = () => {
  const sent: any[] = [];
  const kills: string[] = [];
  const child = {
    connected: true,
    send: (message: any) => sent.push(message) > 0,
    once: () => {},
    kill: (sig: string) => kills.push(sig) > 0,
  };
  return { child, sent, kills };
};
const ASKED_TO_EXIT = [{ type: "shutdown" }];

const makeBareSession = (overrides: Record<string, any> = {}): any => ({
  sessionId: "test-session",
  child: {
    stdout: null,
    stderr: null,
    on: () => {},
    once: () => {},
    send: () => true,
    connected: true,
    kill: () => true,
  },
  limits: { wallClock: 1000, memory: 1, ipcPayload: 1, stdout: 1 },
  ctx: { lockReleasers: {}, callbacks: {}, invocationUsage: new InvocationUsageMeter() },
  stateStack: {},
  resolvePromise: () => {},
  rejectPromise: () => {},
  settled: false,
  startedAt: Date.now(),
  wallClockTimer: null,
  stdoutBytes: 0,
  stoppedForwarding: false,
  detachAbortListener: null,
  hostCalls: {},
  ...overrides,
});

describe("stopOnAbort", () => {
  const budgetTrip = () =>
    new AgencyCancelledError("guard exceeded: time limit 100", {
      kind: "guardTrip",
      dimension: "time",
      limit: 100,
      spent: 101,
      guardId: "g1",
    } as any);

  const watched = () => {
    const { child, sent } = makeStoppableChild();
    const rejections: unknown[] = [];
    const session = makeSession({
      child,
      rejectPromise: (error: unknown) => rejections.push(error),
    });
    return { session, sent, rejections };
  };

  /** A budget to watch, whose overrun is the value a test can recognise. */
  const watch = (overrun: unknown = budgetTrip()) => {
    const controller = new AbortController();
    return { controller, overrun, budget: { signal: controller.signal, overrun: () => overrun } };
  };

  it("a root budget that runs out stops the child and rejects with the budget's overrun", () => {
    const { session, sent, rejections } = watched();
    const cancel = new AbortController();
    const { controller, overrun, budget } = watch();
    expect(stopOnAbort(session, cancel.signal, [budget])).toBe(false);

    controller.abort(new Error("the copy's own reason"));

    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(rejections).toEqual([overrun]);
    expect(session.settled).toBe(true);
  });

  it("a cancel stops the child and rejects with a bare cancel", () => {
    const { session, sent, rejections } = watched();
    const cancel = new AbortController();
    stopOnAbort(session, cancel.signal, [watch().budget]);

    cancel.abort(budgetTrip());

    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toBeInstanceOf(AgencyCancelledError);
    expect((rejections[0] as AgencyCancelledError).message).not.toContain("guard exceeded");
  });

  it("a budget that had already run out stops the child before it is started", () => {
    const { session, sent, rejections } = watched();
    const { controller, overrun, budget } = watch();
    controller.abort(new Error("the copy's own reason"));

    expect(stopOnAbort(session, undefined, [budget])).toBe(true);
    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(rejections).toEqual([overrun]);
  });

  it("does nothing with no signal to watch", () => {
    const { session, sent } = watched();
    expect(stopOnAbort(session, undefined, [])).toBe(false);
    expect(sent).toEqual([]);
    expect(session.detachAbortListener).toBeNull();
  });

  it("stops listening when the session settles", () => {
    const { session, sent } = watched();
    const { controller, budget } = watch();
    stopOnAbort(session, undefined, [budget]);
    session.detachAbortListener();

    controller.abort(budgetTrip());

    expect(sent).toEqual([]);
  });
});

describe("wall-clock timer is per execution segment", () => {
  // Replaces the deleted pause-limit-wallclock-resets execution test: the
  // per-segment property (paused time never counts against wallClock)
  // cannot be asserted end-to-end without segment-time-vs-cap arithmetic,
  // which is inherently flaky on loaded CI runners (observed ~2s of pure
  // per-segment overhead). The property is structural — each session arms
  // its own timer and settle() clears it — so pin it with fake timers.
  const makeFakeChild = () => {
    const listeners: Record<string, (arg: any) => void> = {};
    return {
      child: {
        stdout: null,
        stderr: null,
        on: (evt: string, cb: (arg: any) => void) => {
          listeners[evt] = cb;
        },
        once: () => {},
        send: () => true,
        connected: true,
        kill: () => true,
      },
      listeners,
    };
  };

  const makeSegmentSession = (child: any, outcomes: any[]): any =>
    makeSession({
      sessionId: "seg-test",
      child,
      limits: {
        wallClock: 5000,
        memory: 1,
        ipcPayload: 1024 * 1024 * 1024,
        stdout: 1024 * 1024 * 1024,
      },
      resolvePromise: (v: any) => outcomes.push({ kind: "resolve", v }),
      rejectPromise: (e: any) => outcomes.push({ kind: "reject", e }),
    });

  it("arms on session start and is cleared when the child pauses; never fires afterward", async () => {
    vi.useFakeTimers();
    try {
      const { child, listeners } = makeFakeChild();
      const outcomes: any[] = [];
      const session = makeSegmentSession(child, outcomes);

      attachSessionHandlers(session, { type: "run", scriptPath: "/x.js", node: "main", args: {} });
      expect(session.wallClockTimer).not.toBeNull();

      // Child pauses (self-checkpointed): the segment is over — its
      // remaining budget must die with it.
      listeners["message"]({
        type: "interrupted",
        interrupts: [],
        checkpoint: {},
        subprocessSessionId: "s",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(session.settled).toBe(true);
      expect(session.wallClockTimer).toBeNull();

      // Long past the cap: no wall_clock failure may fire — paused time
      // never counts.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0].kind).toBe("resolve");
      expect(outcomes[0].v.type).toBe("interrupted");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a running segment that exceeds its own budget fails with the wall_clock limit", async () => {
    vi.useFakeTimers();
    try {
      const { child } = makeFakeChild();
      const outcomes: any[] = [];
      const session = makeSegmentSession(child, outcomes);

      attachSessionHandlers(session, { type: "run", scriptPath: "/x.js", node: "main", args: {} });
      await vi.advanceTimersByTimeAsync(5001);

      expect(outcomes).toHaveLength(1);
      expect(outcomes[0].kind).toBe("resolve");
      expect(outcomes[0].v.type).toBe("result");
      expect(outcomes[0].v.value.data.limit).toBe("wall_clock");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a message that can't be read fails the run, and doesn't reach the process", async () => {
    const { child, listeners } = makeFakeChild();
    const outcomes: any[] = [];
    const session = makeSegmentSession(child, outcomes);
    attachSessionHandlers(session, { type: "run", scriptPath: "/x.js", node: "main", args: {} });

    // An interrupt message with no interrupt in it.
    listeners["message"]({ type: "interrupt", interruptId: "i" });
    await vi.waitFor(() => expect(outcomes).toHaveLength(1));
    expect(outcomes[0].kind).toBe("reject");
    expect(outcomes[0].e.message).toContain("sent a message that can't be read");
  });

  it("each new session arms a fresh timer with the full budget", () => {
    vi.useFakeTimers();
    try {
      const first = makeFakeChild();
      const firstOutcomes: any[] = [];
      const s1 = makeSegmentSession(first.child, firstOutcomes);
      attachSessionHandlers(s1, { type: "run", scriptPath: "/x.js", node: "main", args: {} });
      first.listeners["message"]({
        type: "interrupted",
        interrupts: [],
        checkpoint: {},
        subprocessSessionId: "s",
      });

      // A resume segment (second session) gets its own full budget,
      // independent of how much the first segment used.
      const second = makeFakeChild();
      const secondOutcomes: any[] = [];
      const s2 = makeSegmentSession(second.child, secondOutcomes);
      attachSessionHandlers(s2, {
        type: "resume",
        scriptPath: "/x.js",
        node: "main",
        checkpoint: {},
        interrupts: [],
        responses: [],
      });
      expect(s2.wallClockTimer).not.toBeNull();
      expect(s2.wallClockTimer).not.toBe(s1.wallClockTimer);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("handleInvocationUsageMessage (untrusted recovery + relay)", () => {
  const originalSend = process.send;
  afterEach(() => {
    process.send = originalSend;
    vi.unstubAllEnvs();
  });

  const fullCost = {
    inputCost: 0.3,
    outputCost: 0.2,
    cachedInputCost: 0,
    cacheCreationInputCost: 0,
    hostedToolsCost: 0,
    totalCost: 0.5,
    currency: "USD",
  };
  const fullTokens = {
    inputTokens: 100,
    outputTokens: 20,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    totalTokens: 120,
  };

  const makeUsageSession = () => {
    const stack = new StateStack();
    const ctx = { lockReleasers: {}, callbacks: {}, invocationUsage: new InvocationUsageMeter() };
    const rejections: any[] = [];
    const { child, sent, kills } = makeStoppableChild();
    const session = makeSession({
      ctx,
      stateStack: stack,
      child,
      rejectPromise: (err: any) => {
        rejections.push(err);
      },
    });
    return { session, ctx, stack, rejections, sent, kills };
  };

  it("merges a recovered delta into the parent meter, bills the stack, and buckets the entry", () => {
    const { session, ctx, stack } = makeUsageSession();
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: { kind: "completion", model: "opus-4.8", cost: fullCost, tokens: fullTokens },
    });
    expect(stack.localCost).toBeCloseTo(0.5);
    const usage = ctx.invocationUsage.snapshot();
    expect(usage.cost.totalCost).toBeCloseTo(0.5);
    expect(usage.tokens.inputTokens).toBe(100);
    expect(usage.entries.map((e) => `${e.kind}:${e.model}`)).toEqual(["completion:opus-4.8"]);
  });

  it("tells the parent's onUsage of a child's charge once", () => {
    const { session, ctx } = makeUsageSession();
    const told: unknown[] = [];
    ctx.callbacks = { onUsage: (event: unknown) => told.push(event) };
    const entry = { kind: "image", model: "painter", cost: fullCost, tokens: fullTokens };
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry,
    });
    expect(told).toEqual([{ entry: expect.objectContaining({ ...entry }), priced: true }]);
  });

  it("keeps two concurrent sessions' entries independent", () => {
    const first = makeUsageSession();
    const second = makeUsageSession();
    handleInvocationUsageMessage(first.session, {
      type: "invocationUsage",
      cost: { totalCost: 0.1, currency: "USD" },
      unpricedCallCount: 0,
      entry: {
        kind: "completion",
        model: "opus",
        cost: { totalCost: 0.1, currency: "USD" },
        tokens: fullTokens,
      },
    });
    handleInvocationUsageMessage(second.session, {
      type: "invocationUsage",
      cost: { totalCost: 0.2, currency: "USD" },
      unpricedCallCount: 0,
      entry: {
        kind: "completion",
        model: "haiku",
        cost: { totalCost: 0.2, currency: "USD" },
        tokens: fullTokens,
      },
    });
    expect(first.ctx.invocationUsage.snapshot().entries.map((e) => e.model)).toEqual(["opus"]);
    expect(second.ctx.invocationUsage.snapshot().entries.map((e) => e.model)).toEqual(["haiku"]);
  });

  it("recovers flat money but omits an unusable entry and degrades usageComplete", () => {
    const { session, ctx } = makeUsageSession();
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: { kind: "nope", model: "x", cost: fullCost, tokens: fullTokens },
    });
    const s = ctx.invocationUsage.snapshot();
    expect(s.cost.totalCost).toBeCloseTo(0.5);
    expect(s.entries).toHaveLength(0);
    expect(s.complete).toBe(false);
  });

  it("drops a wholly non-object message", () => {
    const { session, ctx, stack } = makeUsageSession();
    handleInvocationUsageMessage(session, 42 as any);
    expect(stack.localCost).toBe(0);
    expect(ctx.invocationUsage.snapshot().cost.totalCost).toBe(0);
  });

  it("accumulates exact totals across multiple child messages (one-child)", () => {
    const { session, ctx } = makeUsageSession();
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: { totalCost: 0.1, currency: "USD" },
      tokens: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
      unpricedCallCount: 0,
    });
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: { totalCost: 0.2, currency: "USD" },
      tokens: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
      unpricedCallCount: 1,
    });
    const s = ctx.invocationUsage.snapshot();
    expect(s.cost.totalCost).toBeCloseTo(0.3);
    expect(s.tokens.inputTokens).toBe(12);
    expect(s.tokens.outputTokens).toBe(3);
    expect(s.unpricedCallCount).toBe(1);
    expect(s.unpricedCallCount).toBeGreaterThan(0);
  });

  it("re-relays the recovered delta upward once when this process is itself a child (grandchild path)", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const { session } = makeUsageSession();
    const wireTokens = {
      inputTokens: 3,
      outputTokens: 1,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalTokens: 4,
    };
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: fullCost,
      tokens: wireTokens,
      unpricedCallCount: 0,
      entry: { kind: "completion", model: "opus", cost: fullCost, tokens: wireTokens },
    });
    // A fully well-formed message recovers cleanly, so exactly the usage delta is
    // re-relayed (no incompleteness marker).
    const relayed = (send.mock.calls as any[]).map((c) => c[0].type);
    expect(relayed).toEqual(["invocationUsage"]);
  });

  it("recovers an invalid cost as an unknown-cost call without dropping tokens", () => {
    const { session, ctx, stack } = makeUsageSession();
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: { totalCost: -1, currency: "USD" },
      tokens: { inputTokens: 9, outputTokens: 3, totalTokens: 12 },
      unpricedCallCount: 0,
    });
    expect(stack.localCost).toBe(0);
    const s = ctx.invocationUsage.snapshot();
    expect(s.tokens.inputTokens).toBe(9);
    expect(s.unpricedCallCount).toBe(1);
  });

  it("a guard trip from a usage message stops the child and rejects the session", () => {
    const { session, stack, rejections, sent, kills } = makeUsageSession();
    stack.guards.push(new CostGuard(0.1));
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: { totalCost: 0.2, currency: "USD" },
      tokens: fullTokens,
      unpricedCallCount: 0,
    });
    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(kills).toEqual([]);
    expect(rejections).toHaveLength(1);
    expect(isGuardExceededError(rejections[0])).toBe(true);
    expect(session.settled).toBe(true);
  });

  it("post-settle usage still merges (lower bound) but does not enforce", () => {
    const { session, ctx, stack } = makeUsageSession();
    session.settled = true;
    handleInvocationUsageMessage(session, {
      type: "invocationUsage",
      cost: { totalCost: 0.2, currency: "USD" },
      unpricedCallCount: 0,
    });
    expect(stack.localCost).toBeCloseTo(0.2);
    expect(ctx.invocationUsage.snapshot().cost.totalCost).toBeCloseTo(0.2);
  });
});

describe("handleInvocationUsageIncompleteMessage", () => {
  const originalSend = process.send;
  afterEach(() => {
    process.send = originalSend;
    vi.unstubAllEnvs();
  });

  it("marks the invocation incomplete and relays the marker once when a child", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const ctx = { lockReleasers: {}, invocationUsage: new InvocationUsageMeter() };
    const session = makeSession({ ctx });
    handleInvocationUsageIncompleteMessage(session);
    handleInvocationUsageIncompleteMessage(session);
    expect(ctx.invocationUsage.snapshot().complete).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "invocationUsageIncomplete" });
  });
});

const flush = () => new Promise((r) => setImmediate(r));

describe("handleCallbackMessage", () => {
  it("fires the parent's registered callback with the forwarded data", async () => {
    const fired: any[] = [];
    const stack = new StateStack();
    const ctx: any = {
      callbacks: { onNodeStart: (d: any) => fired.push(d) },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({
      ctx,
      stateStack: stack,
      limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 },
    });

    handleCallbackMessage(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "childNode" },
    });
    await flush();

    expect(fired).toEqual([{ nodeName: "childNode" }]);
  });

  it("fires a SCOPED parent callback registered on an ancestor stack frame", async () => {
    // Regression guard: a node-level `callback("onNodeStart")` registers a
    // SCOPED callback on the parent's stack, found only by walking
    // ctx.stateStack. s.stateStack is the run() call-site SLICE and does NOT
    // contain the ancestor frame — the handler must ignore it and walk
    // ctx.stateStack (as in-process callHook does). With the old
    // `stateStack: s.stateStack` this callback was silently missed.
    const fired: any[] = [];
    const frame = new State();
    frame.addScopedCallback("onNodeStart", (d: any) => fired.push(d));
    const fullStack = new StateStack();
    fullStack.stack = [frame];
    const ctx: any = { callbacks: {}, topLevelCallbacks: [], stateStack: fullStack };
    // A DIFFERENT, empty slice — mimics the run() call-site slice.
    const session = makeSession({
      ctx,
      stateStack: new StateStack(),
      limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 },
    });

    handleCallbackMessage(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "child" },
    });
    await flush();

    expect(fired).toEqual([{ nodeName: "child" }]);
  });

  it("ignores an unknown callback name (child is less-trusted)", async () => {
    // Register the handler UNDER the bogus name. gatherCallbacks reads
    // ctx.callbacks[name] dynamically, so WITHOUT the isForwardableCallbackName
    // guard this would fire. This makes the test actually discriminate the guard
    // (registering it under a valid name would pass either way — false confidence).
    const fired: any[] = [];
    const stack = new StateStack();
    const ctx: any = {
      callbacks: { onBogus: (d: any) => fired.push(d) },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({ ctx, stateStack: stack });

    handleCallbackMessage(session, { type: "callback", name: "onBogus" as any, data: { x: 1 } });
    await flush();

    expect(fired).toEqual([]);
  });

  it("drops a callback that arrives after the session settled", async () => {
    const fired: any[] = [];
    const stack = new StateStack();
    const ctx: any = {
      callbacks: { onNodeStart: (d: any) => fired.push(d) },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({ ctx, stateStack: stack, settled: true });

    handleCallbackMessage(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "late" },
    });
    await flush();

    expect(fired).toEqual([]);
  });

  it("reconstructs onAgentStart.cancel to stop the child and settle cancelled", async () => {
    const { child, sent, kills } = makeStoppableChild();
    const rejections: any[] = [];
    const stack = new StateStack();
    const ctx: any = {
      callbacks: { onAgentStart: (d: any) => d.cancel("parent said stop") },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({
      ctx,
      stateStack: stack,
      child,
      rejectPromise: (err: any) => {
        rejections.push(err);
      },
    });

    handleCallbackMessage(session, {
      type: "callback",
      name: "onAgentStart",
      data: { nodeName: "childToCancel", args: {}, messages: [] },
    });
    await flush();

    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(kills).toEqual([]);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toBeInstanceOf(AgencyCancelledError);
    expect(session.settled).toBe(true);
  });

  it("routes an AgencyAbort thrown by a parent callback to stop + settle (guard trip / cancel)", async () => {
    // fireWithGuard re-throws AgencyAbort, so invokeCallbacks can reject. The
    // fire-and-forget `.catch` must route it to the session (not orphan it as an
    // unhandledRejection and lose the trip), mirroring handleTelemetryMessage.
    const { child, sent, kills } = makeStoppableChild();
    const rejections: any[] = [];
    const stack = new StateStack();
    const abort = new AgencyCancelledError("callback tripped a guard"); // an AgencyAbort
    const ctx: any = {
      callbacks: {
        onNodeStart: () => {
          throw abort;
        },
      },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({
      ctx,
      stateStack: stack,
      child,
      rejectPromise: (e: any) => {
        rejections.push(e);
      },
      limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 },
    });

    handleCallbackMessage(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "n" },
    });
    await flush();

    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(kills).toEqual([]);
    expect(rejections).toEqual([abort]);
    expect(rejections[0]).toBeInstanceOf(AgencyAbort);
    expect(session.settled).toBe(true);
  });

  it("re-fires the mid-tier's own callback AND re-forwards upward (nested relay, both fire)", async () => {
    // Models a MID-TIER that is itself a subprocess: on a forwarded grandchild
    // event it must BOTH fire its own registered callback AND re-forward the
    // event to its parent (invokeCallbacks re-emits because this process is in
    // IPC mode). Fast/deterministic complement to the E2E
    // callback-forwarding-relay-both-fire.agency.
    vi.stubEnv("AGENCY_IPC", "1");
    const originalSend = process.send;
    const sent: any[] = [];
    process.send = ((m: any) => {
      sent.push(m);
      return true;
    }) as any;
    try {
      const fired: any[] = [];
      const stack = new StateStack();
      const ctx: any = {
        callbacks: { onNodeStart: (d: any) => fired.push(d) },
        topLevelCallbacks: [],
        stateStack: stack,
      };
      const session = makeSession({
        ctx,
        stateStack: stack,
        limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 },
      });

      handleCallbackMessage(session, {
        type: "callback",
        name: "onNodeStart",
        data: { nodeName: "grandNode" },
      });
      await flush();

      expect(fired).toEqual([{ nodeName: "grandNode" }]); // mid-tier's own callback fired
      expect(sent).toEqual([
        { type: "callback", name: "onNodeStart", data: { nodeName: "grandNode" } },
      ]); // and re-forwarded upward
    } finally {
      process.send = originalSend;
    }
  });

  it("does not fire a denylisted callback name even if the parent registered it", async () => {
    // onStream/onOAuthRequired are non-forwardable (function/Promise fields). The
    // parent guard must reject them too — not just the child sender — else a
    // version-skewed child could fire a broken (function-stripped) callback.
    const fired: any[] = [];
    const stack = new StateStack();
    const ctx: any = {
      callbacks: { onStream: (d: any) => fired.push(d) },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({ ctx, stateStack: stack });

    handleCallbackMessage(session, {
      type: "callback",
      name: "onStream" as any,
      data: { type: "text", text: "x" },
    });
    await flush();

    expect(fired).toEqual([]);
  });
});

describe("handleChildMessage oversize handling", () => {
  it("drops an oversize callback message instead of killing the run", async () => {
    const rejections: any[] = [];
    const stack = new StateStack();
    const ctx: any = { callbacks: {}, topLevelCallbacks: [], stateStack: stack };
    // makeSession default ipcPayload is 1 byte, so any callback payload is oversize.
    const session = makeSession({
      ctx,
      stateStack: stack,
      rejectPromise: (e: any) => rejections.push(e),
    });

    await handleChildMessage(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "big" },
    });

    expect(session.settled).toBe(false);
    expect(rejections).toEqual([]);
  });

  it("still kills the run for an oversize non-callback message", async () => {
    const stack = new StateStack();
    const ctx: any = { lockReleasers: {}, stateStack: stack };
    const session = makeSession({ ctx, stateStack: stack });

    await handleChildMessage(session, { type: "result", value: { big: "x".repeat(50) } } as any);

    expect(session.settled).toBe(true); // settleWithLimitFailure fired
  });

  it("stops a child that reports its own ipc_payload overflow, and settles with the limit", async () => {
    const { child, sent, kills } = makeStoppableChild();
    const outcomes: any[] = [];
    const session = makeSession({
      child,
      limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 },
      resolvePromise: (outcome: any) => outcomes.push(outcome),
    });
    const error = JSON.stringify({
      reason: "limit_exceeded",
      limit: "ipc_payload",
      threshold: 10,
      value: 20,
    });
    await handleChildMessage(session, { type: "error", error });
    expect(sent).toEqual(ASKED_TO_EXIT);
    expect(kills).toEqual([]);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].value.data).toMatchObject({
      reason: "limit_exceeded",
      limit: "ipc_payload",
    });
  });

  it("never runs a host function for an oversize hostCall", async () => {
    const shown: unknown[] = [];
    const host = memoryHost({
      functions: { displayImage: { run: ({ path }) => shown.push(path) } },
    });
    const callWith = async (path: string) => {
      const session = makeSession({
        ctx: { lockReleasers: {}, host },
        limits: { wallClock: 1000, memory: 1, ipcPayload: 200, stdout: 1 },
      });
      const msg = { type: "hostCall", requestId: "r1", name: "displayImage", args: { path } };
      await handleChildMessage(session, msg);
      return session;
    };

    expect((await callWith("small")).settled).toBe(false);
    expect((await callWith("x".repeat(300))).settled).toBe(true); // settleWithLimitFailure fired
    expect(shown).toEqual(["small"]);
  });

  it("does not throw on a malformed (undefined) child message; settles instead of hanging", async () => {
    // Regression for the null-safety fix: undefined -> serializedByteLength !ok
    // -> isObservationalMessage(undefined) must NOT throw (a throw would escape
    // the void-invoked handler, leaving the session unsettled = a hung run).
    const rejections: any[] = [];
    const stack = new StateStack();
    const ctx: any = { lockReleasers: {}, stateStack: stack };
    const session = makeSession({
      ctx,
      stateStack: stack,
      rejectPromise: (e: any) => rejections.push(e),
    });

    await expect(handleChildMessage(session, undefined as any)).resolves.toBeUndefined();

    expect(session.settled).toBe(true); // settled via the serialize-error path, not a throw
    expect(rejections).toHaveLength(1);
  });

  it("drops an UNSERIALIZABLE callback message instead of killing the run", async () => {
    // Covers the `!serialized.ok` observational branch (separate from oversize).
    const rejections: any[] = [];
    const stack = new StateStack();
    const ctx: any = { callbacks: {}, topLevelCallbacks: [], stateStack: stack };
    const session = makeSession({
      ctx,
      stateStack: stack,
      limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 }, // large, so oversize is NOT the cause
      rejectPromise: (e: any) => rejections.push(e),
    });
    const circular: any = { type: "callback", name: "onNodeStart", data: {} };
    circular.data.self = circular; // JSON.stringify throws -> serialized.ok === false

    await handleChildMessage(session, circular);

    expect(session.settled).toBe(false);
    expect(rejections).toEqual([]);
  });

  it("routes a within-limit callback through the dispatch case to the parent callback", async () => {
    // Directly exercises Task 3(d) — the `msg.type === "callback"` dispatch case
    // in handleChildMessage. The other handleCallbackMessage tests call it
    // directly, and the oversize test drops BEFORE dispatch, so without this the
    // dispatch wiring is only covered by the slow E2E (Task 5). A missing/typo'd
    // dispatch case would leave `fired` empty here.
    const fired: any[] = [];
    const stack = new StateStack();
    const ctx: any = {
      callbacks: { onNodeStart: (d: any) => fired.push(d) },
      topLevelCallbacks: [],
      stateStack: stack,
    };
    const session = makeSession({
      ctx,
      stateStack: stack,
      limits: { wallClock: 1000, memory: 1, ipcPayload: 1e9, stdout: 1 },
    });

    await handleChildMessage(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "routed" },
    });
    await flush(); // handleCallbackMessage void-invokes invokeCallbacks; let the microtask chain drain

    expect(fired).toEqual([{ nodeName: "routed" }]);
  });
});

describe("resolveNodeCallArgs", () => {
  it("delivers a string task to a one-parameter node, whatever the parameter is named", () => {
    expect(resolveNodeCallArgs({ node: "main", args: {}, input: "do it" }, ["prompt"])).toEqual({
      args: ["do it"],
    });
  });

  it("delivers an object task as the single argument", () => {
    const task = { rows: [1, 2], mode: "fast" };
    expect(resolveNodeCallArgs({ node: "main", args: {}, input: task }, ["data"])).toEqual({
      args: [task],
    });
  });

  it("errors when the node takes no parameters", () => {
    const result = resolveNodeCallArgs({ node: "main", args: {}, input: "t" }, []);
    expect(result).toMatchObject({ error: expect.stringContaining("takes none") });
  });

  it("errors when the node takes more than one parameter, naming them", () => {
    const result = resolveNodeCallArgs({ node: "main", args: {}, input: "t" }, ["a", "b"]);
    expect(result).toMatchObject({ error: expect.stringContaining("takes 2 (a, b)") });
  });

  it("rejects an instruction carrying both task and args", () => {
    const result = resolveNodeCallArgs({ node: "main", args: { x: 1 }, input: "t" }, ["x"]);
    expect(result).toMatchObject({ error: expect.stringContaining("mutually exclusive") });
  });

  it("without a task, refuses an argument the node does not have", () => {
    expect(resolveNodeCallArgs({ node: "main", args: { typo: 1 } }, ["n"])).toEqual({
      error: 'Node "main" has no parameter "typo". Its parameters are: n.',
    });
  });

  it("without a task, maps named args positionally as before", () => {
    expect(resolveNodeCallArgs({ node: "main", args: { b: 2, a: 1 } }, ["a", "b"])).toEqual({
      args: [1, 2],
    });
  });
});

// A throwaway home for one test: a temp root, and a folder that stands in
// for the agency-lang package, with a marker file in it. No test links to
// the real package or to this checkout, so a test that fails, or a cleanup
// that one day follows the link, can delete only what is in this home.
const MARKER = "marker.txt";
let runHome = "";
function throwawayPlace(): RunPlace {
  runHome = fs.mkdtempSync(path.join(os.tmpdir(), "agency-run-temp-"));
  const place = {
    tempRoot: path.join(runHome, "tmp"),
    packageRoot: path.join(runHome, "fake-package"),
  };
  fs.mkdirSync(place.tempRoot, { mode: 0o700 });
  fs.mkdirSync(place.packageRoot);
  fs.writeFileSync(path.join(place.packageRoot, MARKER), "still here");
  return place;
}
function removeThrowawayHome(): void {
  if (runHome === "") return;
  // The real path: on macOS os.tmpdir() is a link into /private.
  expect(
    safeDeleteDirectoryWithin(fs.realpathSync(os.tmpdir()), fs.realpathSync(runHome)).success,
  ).toBe(true);
  runHome = "";
}

describe("materializeCompiledScript", () => {
  const tempRoot = throwawayPlace;
  afterEach(removeThrowawayHome);

  it("rejects a moduleId that is not a plain identifier, before writing anything", () => {
    const root = tempRoot();
    expect(() =>
      materializeCompiledScript({ moduleId: "../escape", code: "export {};" }, root),
    ).toThrow(/plain identifier/);
    expect(fs.readdirSync(root.tempRoot)).toEqual([]);
  });

  it("refuses an entryPath or module path that escapes the script directory", () => {
    const root = tempRoot();
    expect(() =>
      materializeCompiledScript({ moduleId: "agency_x", code: "x", entryPath: "../out.js" }, root),
    ).toThrow(/escapes/);
    expect(() =>
      materializeCompiledScript(
        { moduleId: "agency_x", code: "x", modules: { "../m.js": "x" } },
        root,
      ),
    ).toThrow(/escapes/);
  });

  it("refuses a program whose trusted module file is missing, naming the path", () => {
    expect(() =>
      materializeCompiledScript(
        {
          moduleId: "agency_x",
          code: "export {};",
          trustedModules: ["/no/such/build/tools.js"],
        },
        tempRoot(),
      ),
    ).toThrow(/trusted module '\/no\/such\/build\/tools\.js', which is not a file here/);
  });

  it("keeps a nested entry in its layout beside its modules", () => {
    const scriptPath = materializeCompiledScript(
      {
        moduleId: "agency_x",
        code: "export {};",
        entryPath: "sub/main.js",
        modules: { "sub/helper.js": "export const h = 1;" },
      },
      tempRoot(),
    );
    expect(path.basename(path.dirname(scriptPath))).toBe("sub");
    expect(fs.existsSync(path.join(path.dirname(scriptPath), "helper.js"))).toBe(true);
  });

  it("writes the program in a run folder under the temp root", () => {
    const root = tempRoot();
    const scriptPath = materializeCompiledScript(
      { moduleId: "agency_x", code: "export {};" },
      root,
    );
    const runDir = path.dirname(path.dirname(scriptPath));
    expect(path.dirname(runDir)).toBe(root.tempRoot);
    expect(path.basename(runDir)).toMatch(/^run-/);
    expect(path.basename(path.dirname(scriptPath))).toBe("program");
  });

  it("links the run folder to the package it was given, so the program's imports resolve", () => {
    const root = tempRoot();
    const scriptPath = materializeCompiledScript(
      { moduleId: "agency_x", code: "export {};" },
      root,
    );
    const link = path.join(path.dirname(path.dirname(scriptPath)), "node_modules", "agency-lang");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(root.packageRoot));
  });

  it("keeps a path that names node_modules inside the program folder, away from the link", () => {
    const root = tempRoot();
    const scriptPath = materializeCompiledScript(
      {
        moduleId: "agency_x",
        code: "export {};",
        modules: { "node_modules/agency-lang/planted.js": "export {};" },
      },
      root,
    );
    const programDir = path.dirname(scriptPath);
    expect(fs.existsSync(path.join(programDir, "node_modules/agency-lang/planted.js"))).toBe(true);
    expect(fs.readdirSync(root.packageRoot)).toEqual([MARKER]);
  });

  // The program used to sit under agency-lang's own package.json. Under
  // the Agency home, Node takes the nearest package.json above it, and one
  // that says "commonjs" would make every program fail to load.
  it("loads as an ES module under a home whose package.json says commonjs", () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(runHome, "package.json"), '{ "type": "commonjs" }');
    const scriptPath = materializeCompiledScript(
      {
        moduleId: "agency_x",
        code: 'import { h } from "./helper.js";\nprocess.stdout.write(String(h));',
        modules: { "helper.js": "export const h = 41 + 1;" },
      },
      root,
    );
    const runDir = path.dirname(path.dirname(scriptPath));
    expect(JSON.parse(fs.readFileSync(path.join(runDir, "package.json"), "utf-8"))).toEqual({
      type: "module",
    });
    const ran = spawnSync(process.execPath, [scriptPath], { encoding: "utf-8" });
    expect({ status: ran.status, stdout: ran.stdout, stderr: ran.stderr }).toEqual({
      status: 0,
      stdout: "42",
      stderr: "",
    });
  });
});

describe("openRunTempRoot", () => {
  it("makes tmp under the host's Agency home, through the host, and returns it", async () => {
    const host = memoryHost({ variables: { AGENCY_HOME: "/elsewhere" } });
    const tempRoot = await openRunTempRoot(host);
    expect(tempRoot).toBe(path.join("/elsewhere", "tmp"));
    const home = await host.files.root("/elsewhere");
    expect((await host.files.stat(home, "tmp"))?.kind).toBe("dir");
  });

  it("says which folder and names AGENCY_HOME when the host cannot make it", async () => {
    const host = memoryHost({ variables: { AGENCY_HOME: "/elsewhere" } });
    host.files.privateDir = async () => {
      throw new Error("/elsewhere/tmp is writable by other users.");
    };
    await expect(openRunTempRoot(host)).rejects.toThrow(
      /under \/elsewhere\/tmp, and that folder cannot be used: \/elsewhere\/tmp is writable by other users\. Set AGENCY_HOME/,
    );
  });
});

describe("cleanupTempDir", () => {
  afterEach(removeThrowawayHome);
  const materialized = (): { root: string; packageRoot: string; scriptPath: string } => {
    const place = throwawayPlace();
    return {
      root: place.tempRoot,
      packageRoot: place.packageRoot,
      scriptPath: materializeCompiledScript({ moduleId: "agency_x", code: "export {};" }, place),
    };
  };

  it("deletes the run folder and leaves what the link points at", () => {
    const { root, packageRoot, scriptPath } = materialized();
    cleanupTempDir(scriptPath, root);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.readFileSync(path.join(packageRoot, MARKER), "utf-8")).toBe("still here");
  });

  it("deletes nothing for a path outside the temp root or outside a run folder", () => {
    const { root, scriptPath } = materialized();
    const other = path.join(root, "kept");
    fs.mkdirSync(other);
    cleanupTempDir(path.join(other, "x.js"), root);
    cleanupTempDir(path.join(root, "..", "x.js"), root);
    cleanupTempDir(root, root);
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(scriptPath)).toBe(true);
  });
});

describe("runTempRoot", () => {
  it("is tmp under the Agency home, which AGENCY_HOME moves", () => {
    const plain = memoryHost();
    expect(runTempRoot(plain)).toBe(path.join(plain.system.homeDir(), ".agency", "tmp"));
    const withHome = memoryHost({ variables: { AGENCY_HOME: "/elsewhere" } });
    expect(runTempRoot(withHome)).toBe(path.join("/elsewhere", "tmp"));
  });
});

const parentSettings = (): ParentSettings => ({
  smoltalkDefaults: {
    model: "gemini-3.8-flash",
    provider: "google",
    apiKey: { google: "k" },
    baseUrl: { openAiCompat: "http://local/v1" },
    logLevel: "error",
  },
  maxToolResultChars: 500,
  maxToolSchemaChars: 0,
  maxCallDepth: 64,
  failurePropagation: "warn",
  maxRestores: 7,
});

describe("parentConfigOverrides", () => {
  it("turns the parent's settings into the config a child starts with", () => {
    expect(parentConfigOverrides(parentSettings())).toEqual({
      client: {
        defaultModel: "gemini-3.8-flash",
        defaultProvider: "google",
        apiKey: { google: "k" },
        baseUrl: { openAiCompat: "http://local/v1" },
        logLevel: "error",
        maxToolResultChars: 500,
        maxToolSchemaChars: 0,
      },
      maxCallDepth: 64,
      failurePropagation: "warn",
      checkpoints: { maxRestores: 7 },
    });
  });

  it("puts the calling branch's setLlmOptions defaults over the parent's", () => {
    const branch = { model: "gpt-4o", maxToolResultChars: 9, temperature: 0.2 };
    const sent = parentConfigOverrides(withBranchDefaults(parentSettings(), branch));
    expect(sent.client?.defaultModel).toBe("gpt-4o");
    expect(sent.client?.maxToolResultChars).toBe(9);
    // No config slot carries a temperature, so it is not sent.
    expect(JSON.stringify(sent)).not.toContain("temperature");
  });

  it("merges a branch base URL into the parent's, per provider", () => {
    const branch = { baseUrl: { liteLlm: "http://l/v1" } };
    const sent = parentConfigOverrides(withBranchDefaults(parentSettings(), branch));
    expect(sent.client?.baseUrl).toEqual({
      openAiCompat: "http://local/v1",
      liteLlm: "http://l/v1",
    });
  });

  it("sends the model alone when the parent has no provider", () => {
    const parent = parentSettings();
    delete parent.smoltalkDefaults.provider;
    const client = parentConfigOverrides(parent).client ?? {};
    expect(client.defaultModel).toBe("gemini-3.8-flash");
    expect("defaultProvider" in client).toBe(false);
  });

  it("sends only the keys and base URLs the parent has a value for", () => {
    const parent = parentSettings();
    parent.smoltalkDefaults.apiKey = { google: "k", openAi: "", anthropic: undefined };
    parent.smoltalkDefaults.baseUrl = { openAiCompat: "", liteLlm: "" };
    const client = parentConfigOverrides(parent).client ?? {};
    expect(client.apiKey).toEqual({ google: "k" });
    expect("baseUrl" in client).toBe(false);
  });

  it("never sets log or providerModules", () => {
    const sent = parentConfigOverrides(parentSettings());
    expect(sent.log).toBeUndefined();
    expect(sent.observability).toBeUndefined();
    expect(sent.client?.providerModules).toBeUndefined();
  });

  // What a parent tells a child that asks is the parent's own choice, and
  // the trusted modules reach a child another way (SubprocessRunInfo).
  it("never hands a child the sandbox settings", async () => {
    const execCtx = await propagatingContext().createExecutionContext({ runId: "run-1" });
    expect(execCtx.unansweredChildInterrupts).toBe("propagate");
    expect(parentConfigOverrides(execCtx).sandbox).toBeUndefined();
  });

  it("a served context passes its invocation's limits on", async () => {
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: { model: "gpt-5-mini" },
      dirname: "/project",
      maxCallDepth: 2048,
    });
    const execCtx = await ctx.createExecutionContext({
      runId: "run-1",
      contextOverride: { maxCallDepth: 5 },
    });
    expect(parentConfigOverrides(execCtx).maxCallDepth).toBe(5);
  });
});

/** A program compiled with `sandbox.unansweredChildInterrupts: "propagate"`. */
function propagatingContext(): RuntimeContext<any> {
  return new RuntimeContext({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: { model: "gpt-5-mini" },
    dirname: "/project",
    unansweredChildInterrupts: "propagate",
  });
}

describe("outcomeForChildProcess", () => {
  const anotherAgent: InterruptSource = {
    address: "https://agent.example",
    groups: [],
    connection: "conn-1",
    name: "hawk",
    via: [],
  };
  const noResponse: HandlerChainOutcome = { kind: "noResponse" };
  const propagated: HandlerChainOutcome = { kind: "propagated" };
  const approved: HandlerChainOutcome = { kind: "approved", value: undefined };
  const rejected: HandlerChainOutcome = { kind: "rejected", value: "no" };

  // Only one row changes anything: a child process, a parent that sends on
  // what it has no answer for, and a chain that gave no response. A child
  // process that passes on another agent's interrupt is a "child process"
  // row too: the session has no source, whatever the interrupt's `from`.
  const cases: {
    name: string;
    source: InterruptSource | undefined;
    unanswered: "pass" | "propagate";
    outcome: HandlerChainOutcome;
    expected: HandlerChainOutcome;
  }[] = [
    {
      name: "child process, propagate, no response",
      source: undefined,
      unanswered: "propagate",
      outcome: noResponse,
      expected: propagated,
    },
    {
      name: "child process, propagate, approved",
      source: undefined,
      unanswered: "propagate",
      outcome: approved,
      expected: approved,
    },
    {
      name: "child process, propagate, rejected",
      source: undefined,
      unanswered: "propagate",
      outcome: rejected,
      expected: rejected,
    },
    {
      name: "child process, propagate, propagated",
      source: undefined,
      unanswered: "propagate",
      outcome: propagated,
      expected: propagated,
    },
    {
      name: "child process, pass, no response",
      source: undefined,
      unanswered: "pass",
      outcome: noResponse,
      expected: noResponse,
    },
    {
      name: "child process, pass, approved",
      source: undefined,
      unanswered: "pass",
      outcome: approved,
      expected: approved,
    },
    {
      name: "another agent, propagate, no response",
      source: anotherAgent,
      unanswered: "propagate",
      outcome: noResponse,
      expected: noResponse,
    },
    {
      name: "another agent, propagate, approved",
      source: anotherAgent,
      unanswered: "propagate",
      outcome: approved,
      expected: approved,
    },
    {
      name: "another agent, pass, no response",
      source: anotherAgent,
      unanswered: "pass",
      outcome: noResponse,
      expected: noResponse,
    },
  ];

  // `baseIt`: the function is pure and keeps nothing on a frame.
  baseIt.each(cases)("$name", ({ source, unanswered, outcome, expected }) => {
    expect(outcomeForChildProcess({ source, unanswered, outcome })).toEqual(expected);
  });
});

describe("replyToChild", () => {
  const reply = async (overrides: { cannotPause: boolean }): Promise<HandlerChainOutcome> => {
    const ctx = await propagatingContext().createExecutionContext({ runId: "run-1" });
    ctx.cannotPause = overrides.cannotPause;
    const branchRun = { ctx, stack: new StateStack(), calls: countRootCalls() } as Run;
    return replyToChild({
      session: { source: undefined, branchRun },
      effect: "std::write",
      outcome: { kind: "noResponse" },
    });
  };

  it("sends on what a child process asked and this program left unanswered", async () => {
    expect(await reply({ cannotPause: false })).toEqual({ kind: "propagated" });
  });

  // The order of the two steps: "no response" becomes "propagated" first,
  // and a run that cannot pause then turns it into a rejection.
  it("rejects it in a run that cannot pause", async () => {
    const told = await reply({ cannotPause: true });
    expect(told.kind).toBe("rejected");
  });

  it("rejects it when an earlier call of the asking step has finished", async () => {
    const ctx = await propagatingContext().createExecutionContext({ runId: "run-1" });
    const stack = new StateStack();
    const step = countCalls(stack.getNewState(), "1");
    stack.release(stack.getNewState(nextCall(step)));
    const asking = stack.getNewState(nextCall(step));
    const branchRun = { ctx, stack, calls: countCalls(asking, "0") } as Run;
    const told = replyToChild({
      session: { source: undefined, branchRun },
      effect: "std::write",
      outcome: { kind: "noResponse" },
    });
    expect(told).toEqual({ kind: "rejected", value: expect.stringContaining("before it") });
  });

  it("a hostConfig turns the setting on for one run", async () => {
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: { model: "gpt-5-mini" },
      dirname: "/project",
    });
    const plain = await ctx.createExecutionContext({ runId: "run-1" });
    const guarded = await ctx.createExecutionContext({
      runId: "run-2",
      hostConfig: { sandbox: { unansweredChildInterrupts: "propagate" } },
    });
    expect(plain.unansweredChildInterrupts).toBe("pass");
    expect(guarded.unansweredChildInterrupts).toBe("propagate");
  });
});

describe("withParentConfig", () => {
  it("is the overrides alone when the parent sends nothing", () => {
    expect(withParentConfig({ observability: true }, {})).toEqual({ observability: true });
    expect(withParentConfig(undefined, {})).toEqual({});
  });

  it("fills in the parent's config under the overrides", () => {
    expect(
      withParentConfig(
        { observability: true, log: { logFile: "/tmp/child.jsonl" } },
        { client: { defaultModel: "m", defaultProvider: "p" }, maxCallDepth: 7 },
      ),
    ).toEqual({
      observability: true,
      log: { logFile: "/tmp/child.jsonl" },
      client: { defaultModel: "m", defaultProvider: "p" },
      maxCallDepth: 7,
    });
  });

  it("an override naming a model alone drops the parent's provider", () => {
    expect(
      withParentConfig(
        { client: { defaultModel: "mine" } },
        { client: { defaultModel: "theirs", defaultProvider: "google", apiKey: { google: "k" } } },
      ),
    ).toEqual({ client: { defaultModel: "mine", apiKey: { google: "k" } } });
  });

  it("an override naming a model and a provider replaces both", () => {
    expect(
      withParentConfig(
        { client: { defaultModel: "mine", defaultProvider: "p" } },
        { client: { defaultModel: "theirs", defaultProvider: "google" } },
      ).client,
    ).toEqual({ defaultModel: "mine", defaultProvider: "p" });
  });

  it("an explicit override wins over an inherited field, key by key", () => {
    expect(
      withParentConfig(
        { client: { defaultModel: "mine" } },
        { client: { defaultModel: "theirs", apiKey: { anthropic: "k" } } },
      ),
    ).toEqual({ client: { defaultModel: "mine", apiKey: { anthropic: "k" } } });
  });
});
