import { describe, it as baseIt, expect, vi, afterEach } from "vitest";
import type { ParentChannel } from "../host/host.js";
import { parentOf } from "./runParent.js";
import { addCostTo } from "./cost.js";
import { withInvocationSignal } from "./externalSignals.js";
import { CostGuard } from "./guard.js";
import { invokeCallbacks } from "./hooks.js";
import {
  interruptWithHandlers,
  topLevelOfChildRefusal,
  type HandlerChainOutcome,
} from "./interrupts.js";
import { resolveInvocation } from "./invocationOptions.js";
import { installRootBudget } from "./rootBudget.js";
import { installRunPolicyHandler } from "./runPolicyHandler.js";
import { RuntimeContext } from "./state/context.js";
import { StateStack } from "./state/stateStack.js";
import type { HandlerFn } from "./types.js";
import { inFrameOf, withTestFrame } from "./__tests__/testHelpers.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

const originalSend = process.send;

afterEach(() => {
  process.send = originalSend;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Message = { type: string; [key: string]: unknown };
type Listener = (message: unknown) => void;

/** A parent made of two arrays: what the run sent, and who is listening.
 *  `answer` is the parent's chain outcome for every interrupt it is sent. */
function memoryParent(answer?: HandlerChainOutcome): {
  channel: ParentChannel;
  sent: Message[];
  listeners: Listener[];
} {
  const sent: Message[] = [];
  const listeners: Listener[] = [];
  const decide = (message: Message): void => {
    const decision = { type: "decision", interruptId: message.interruptId, outcome: answer };
    setImmediate(() => [...listeners].forEach((listener) => listener(decision)));
  };
  const channel: ParentChannel = {
    send: (message) => {
      const sentMessage = message as Message;
      sent.push(sentMessage);
      if (sentMessage.type === "interrupt" && answer !== undefined) decide(sentMessage);
    },
    onMessage: (listener) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
  };
  return { channel, sent, listeners };
}

function makeCtx(handlers: HandlerFn[] = []): RuntimeContext<any> {
  const ctx = new RuntimeContext<any>({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
  ctx.runId = "run-test";
  // The raise is inside a node, as nearly every raise is. Code at the top
  // level of a program has no node and cannot pause; that case has its own
  // test below.
  ctx.stateStack.nodesTraversed = ["main"];
  handlers.forEach((fn) => ctx.pushHandler(fn, [], null));
  return ctx;
}

const raiseBash = (ctx: RuntimeContext<any>, stack: StateStack = new StateStack()) =>
  inFrameOf(ctx, stack, (run) =>
    interruptWithHandlers(run, "std::bash", "m", { command: "ls" }, "o"),
  );

const typesOf = (sent: Message[]): string[] => sent.map((message) => message.type);

describe("parentOf", () => {
  it("is the parent the invocation named", () => {
    const { channel } = memoryParent();
    expect(parentOf({ parent: channel })).toBe(channel);
  });

  it("is the parent process's channel in a child process", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const channel = parentOf({});
    channel?.send({ type: "probe" });
    expect(send).toHaveBeenCalledWith({ type: "probe" });
  });

  it("prefers the invocation's parent to the parent process", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    process.send = vi.fn(() => true) as any;
    const { channel } = memoryParent();
    expect(parentOf({ parent: channel })).toBe(channel);
  });

  it("is null with no invocation parent in a process that is not a child", () => {
    process.send = vi.fn(() => true) as any;
    expect(parentOf({})).toBeNull();
  });
});

describe("an interrupt in a run that was given a parent", () => {
  const approveHandler: HandlerFn = async () => ({ type: "approve", value: "inner" });
  const rejectHandler: HandlerFn = async () => ({ type: "reject", value: "inner-no" });
  const propagateHandler: HandlerFn = async () => ({ type: "propagate" });

  it("is sent to the parent whole, with the id its decision is keyed by", async () => {
    const parent = memoryParent({ kind: "approved", value: "outer" });
    const ctx = makeCtx();
    ctx.parent = parent.channel;
    await raiseBash(ctx);
    expect(parent.sent).toHaveLength(1);
    expect(parent.sent[0]).toMatchObject({
      type: "interrupt",
      interrupt: { effect: "std::bash", message: "m", data: { command: "ls" }, origin: "o" },
    });
    expect(typeof parent.sent[0].interruptId).toBe("string");
    // The listener for the decision is removed once it has arrived.
    expect(parent.listeners).toHaveLength(0);
  });

  it("is never sent when the run's own chain rejects it", async () => {
    const parent = memoryParent({ kind: "approved", value: "outer" });
    const ctx = makeCtx([rejectHandler]);
    ctx.parent = parent.channel;
    expect(await raiseBash(ctx)).toEqual({ type: "reject", value: "inner-no" });
    expect(parent.sent).toEqual([]);
  });

  it("that cannot be sent is rejected, and the parent is sent an error message", async () => {
    const parent = memoryParent({ kind: "approved", value: "outer" });
    const ctx = makeCtx();
    ctx.parent = parent.channel;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", circular, "o"),
    );
    expect(verdict).toMatchObject({ type: "reject" });
    // A parent that is not a process ignores this message.
    expect(typesOf(parent.sent)).toEqual(["error"]);
  });

  // The table in docs/dev/runtime/subprocess-ipc.md, one row at a time.
  const rows: {
    name: string;
    inner: HandlerFn[];
    outer: HandlerChainOutcome;
    verdict: "approve" | "reject" | "surface";
  }[] = [
    {
      name: "any + reject = reject",
      inner: [approveHandler],
      outer: { kind: "rejected", value: "outer-no" },
      verdict: "reject",
    },
    {
      name: "propagate + approve = surface",
      inner: [propagateHandler],
      outer: { kind: "approved", value: "outer" },
      verdict: "surface",
    },
    {
      name: "propagate + noResponse = surface",
      inner: [propagateHandler],
      outer: { kind: "noResponse" },
      verdict: "surface",
    },
    {
      name: "approve + propagate = surface",
      inner: [approveHandler],
      outer: { kind: "propagated" },
      verdict: "surface",
    },
    {
      name: "approve + noResponse = approve",
      inner: [approveHandler],
      outer: { kind: "noResponse" },
      verdict: "approve",
    },
    {
      name: "noResponse + approve = approve",
      inner: [],
      outer: { kind: "approved", value: "outer" },
      verdict: "approve",
    },
    {
      name: "noResponse + noResponse = surface",
      inner: [],
      outer: { kind: "noResponse" },
      verdict: "surface",
    },
  ];

  for (const row of rows) {
    it(`merges the parent's decision: ${row.name}`, async () => {
      const parent = memoryParent(row.outer);
      const ctx = makeCtx(row.inner);
      ctx.parent = parent.channel;
      const verdict = await raiseBash(ctx);
      expect(typesOf(parent.sent)).toEqual(["interrupt"]);
      if (row.verdict === "surface") {
        expect(verdict).toEqual([
          expect.objectContaining({
            type: "interrupt",
            effect: "std::bash",
            interruptId: parent.sent[0].interruptId,
          }),
        ]);
      } else {
        expect(verdict).toMatchObject({ type: row.verdict });
      }
    });
  }

  // Top-level code runs before any node, so it cannot pause. When the
  // parent sends its raise on, the raise is rejected with a reason, not
  // surfaced: a surfaced one would fail at the checkpoint, with advice to
  // write the `with approve` the author already wrote.
  it("at the top level, what the parent sends on is rejected with the reason", async () => {
    const parent = memoryParent({ kind: "propagated" });
    const ctx = makeCtx([approveHandler]);
    ctx.stateStack.nodesTraversed = [];
    ctx.parent = parent.channel;
    const verdict = await raiseBash(ctx);
    expect(verdict).toEqual({ type: "reject", value: topLevelOfChildRefusal("std::bash") });
  });

  it("at the top level, what the parent approves still runs", async () => {
    const parent = memoryParent({ kind: "approved", value: "outer" });
    const ctx = makeCtx();
    ctx.stateStack.nodesTraversed = [];
    ctx.parent = parent.channel;
    expect(await raiseBash(ctx)).toMatchObject({ type: "approve" });
  });
});

describe("a callback in a run that was given a parent", () => {
  const fire = (ctx: RuntimeContext<any>, name: string, data: unknown): Promise<void> =>
    inFrameOf(ctx, ctx.stateStack, (run) => invokeCallbacks(run, { name, data } as any));

  it("is sent to the parent whole", async () => {
    const parent = memoryParent();
    const ctx = makeCtx();
    ctx.parent = parent.channel;
    await fire(ctx, "onToolCallStart", { toolName: "search", args: { query: "x" } });
    expect(parent.sent).toEqual([
      {
        type: "callback",
        name: "onToolCallStart",
        data: { toolName: "search", args: { query: "x" } },
      },
    ]);
  });

  it("is not sent when it is one that cannot cross", async () => {
    const parent = memoryParent();
    const ctx = makeCtx();
    ctx.parent = parent.channel;
    await fire(ctx, "onStream", { type: "text", text: "hi" });
    expect(parent.sent).toEqual([]);
  });
});

describe("spend in a run that was given a parent", () => {
  it("is sent to the parent as it is counted", () => {
    const parent = memoryParent();
    const ctx = makeCtx();
    ctx.parent = parent.channel;
    const stack = new StateStack();
    addCostTo({ ctx, stack }, 0.25);
    expect(parent.sent).toHaveLength(1);
    expect(parent.sent[0]).toMatchObject({
      type: "invocationUsage",
      cost: { totalCost: 0.25 },
      entry: { kind: "manual" },
    });
    // It is the run's own spend too.
    expect(stack.localCost).toBe(0.25);
  });

  it("that loses a call's attribution is followed by one incompleteness marker", () => {
    const parent = memoryParent();
    const ctx = makeCtx();
    ctx.parent = parent.channel;
    ctx.invocationUsage.markIncomplete = () => true;
    ctx.invocationUsage.merge = () => true;
    addCostTo({ ctx, stack: new StateStack() }, 0.25);
    expect(typesOf(parent.sent)).toEqual(["invocationUsage", "invocationUsageIncomplete"]);
  });
});

describe("a run that was given no parent, in a process that is not a child", () => {
  it("sends nothing for an interrupt, a callback or spend", async () => {
    const send = vi.fn(() => true);
    process.send = send as any;
    const ctx = makeCtx();
    const verdict = await raiseBash(ctx);
    expect(Array.isArray(verdict)).toBe(true);
    await inFrameOf(ctx, ctx.stateStack, (run) =>
      invokeCallbacks(run, { name: "onToolCallStart", data: { toolName: "t", args: {} } }),
    );
    addCostTo({ ctx, stack: new StateStack() }, 0.25);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("an invocation that names a parent", () => {
  const rejectBash = { "std::bash": [{ action: "reject" as const }] };

  it("puts it on the run's context, and a resume is given it again", async () => {
    const parent = memoryParent();
    const base = makeCtx();
    const fresh = resolveInvocation({ kind: "fresh", options: { parent: parent.channel } });
    expect((await base.createExecutionContext(fresh)).parent).toBe(parent.channel);
    const resumed = resolveInvocation({
      kind: "resume",
      runId: "run-1",
      options: { parent: parent.channel },
    });
    expect((await base.createExecutionContext(resumed)).parent).toBe(parent.channel);
    const forgotten = resolveInvocation({ kind: "resume", runId: "run-1" });
    expect((await base.createExecutionContext(forgotten)).parent).toBeUndefined();
  });

  it("carries the run's abort signal", () => {
    const controller = new AbortController();
    const fresh = resolveInvocation({ kind: "fresh", options: { signal: controller.signal } });
    expect(fresh.signal).toBe(controller.signal);
    const resumed = resolveInvocation({
      kind: "resume",
      runId: "run-1",
      options: { signal: controller.signal },
    });
    expect(resumed.signal).toBe(controller.signal);
  });

  it("cancels the run when its signal or the caller's own aborts", () => {
    const invocation = new AbortController();
    const caller = new AbortController();
    const pause = new AbortController();
    // With no invocation signal the caller's signals are passed on as they are.
    const untouched = { abortSignal: caller.signal, pauseSignal: pause.signal };
    expect(withInvocationSignal(untouched, undefined)).toBe(untouched);
    // Alone, it is the run's abort signal.
    expect(withInvocationSignal({ pauseSignal: pause.signal }, invocation.signal)).toEqual({
      abortSignal: invocation.signal,
      pauseSignal: pause.signal,
    });
    // With the caller's, either one cancels.
    const both = withInvocationSignal({ abortSignal: caller.signal }, invocation.signal);
    expect(both.abortSignal?.aborted).toBe(false);
    invocation.abort();
    expect(both.abortSignal?.aborted).toBe(true);
    const other = new AbortController();
    const second = withInvocationSignal({ abortSignal: caller.signal }, other.signal);
    caller.abort();
    expect(second.abortSignal?.aborted).toBe(true);
  });

  it("still applies the run's own root policy, whose reject the parent never hears of", async () => {
    const parent = memoryParent({ kind: "approved", value: "outer" });
    const base = makeCtx();
    const resolved = resolveInvocation({
      kind: "fresh",
      options: { parent: parent.channel, policy: rejectBash },
    });
    const execCtx = await base.createExecutionContext(resolved);
    installRunPolicyHandler(execCtx, resolved.policy);
    expect(execCtx.runPolicy).toEqual(rejectBash);
    expect(await raiseBash(execCtx, execCtx.stateStack)).toMatchObject({ type: "reject" });
    expect(parent.sent).toEqual([]);
  });

  it("still installs the run's own budget", async () => {
    const parent = memoryParent();
    const base = makeCtx();
    const resolved = resolveInvocation({
      kind: "fresh",
      options: { parent: parent.channel, config: { budget: { maxCost: 1 } } },
    });
    const execCtx = await base.createExecutionContext(resolved);
    installRootBudget(execCtx.stateStack, execCtx.host, execCtx.budget, execCtx.hostBudget);
    const rootGuards = execCtx.stateStack.guards.filter((guard) => guard.isRootBudget);
    expect(rootGuards).toHaveLength(1);
    expect(rootGuards[0]).toBeInstanceOf(CostGuard);
  });
});
