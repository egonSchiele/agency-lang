import { describe, it as baseIt, expect, afterEach, vi } from "vitest";
import {
  handleChildCallback,
  handleChildInterrupt,
  handleChildSessionMessage,
  handleChildUsage,
  handleChildUsageIncomplete,
  sourceOfChildInterrupt,
  surfacedFromChildProcess,
  type ChildSession,
} from "./ipc.js";
import { __registerAlwaysScope, alwaysScopeFor } from "./alwaysScope.js";
import { runInTestContext, type Run } from "./asyncContext.js";
import { AgencyCancelledError } from "./errors.js";
import { CostGuard, isGuardExceededError } from "./guard.js";
import {
  interrupt,
  type HandlerChainOutcome,
  type InterruptInfo,
  type InterruptSource,
} from "./interrupts.js";
import { RuntimeContext } from "./state/context.js";
import { StateStack } from "./state/stateStack.js";
import { ThreadStore } from "./state/threadStore.js";
import type { HandlerFn } from "./types.js";
import { withTestFrame } from "./__tests__/testHelpers.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

const originalSend = process.send;

afterEach(() => {
  process.send = originalSend;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Let the fire-and-forget callback chain run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type Decision = { interruptId: string; outcome: HandlerChainOutcome };

type Recorded = {
  session: ChildSession;
  ctx: RuntimeContext<any>;
  stack: StateStack;
  decisions: Decision[];
  aborts: unknown[];
};

/** A session with no process behind it: what it would send its child, and
 *  what it would stop its child for, are kept in two arrays. */
function recordingSession(
  options: { handlers?: HandlerFn[]; source?: InterruptSource } = {},
): Recorded {
  const ctx = new RuntimeContext<any>({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
  (options.handlers ?? []).forEach((fn) => ctx.pushHandler(fn, [], null));
  const stack = ctx.stateStack;
  const run: Run = runInTestContext(ctx, stack, new ThreadStore(), (made) => made);
  const decisions: Decision[] = [];
  const aborts: unknown[] = [];
  const session: ChildSession = {
    ctx,
    stateStack: stack,
    parentStore: run,
    branchRun: run,
    settled: false,
    sendDecision: (interruptId, outcome) => decisions.push({ interruptId, outcome }),
    abort: (error) => aborts.push(error),
    ...(options.source ? { source: options.source } : {}),
  };
  return { session, ctx, stack, decisions, aborts };
}

const bashInterrupt = (extra: Record<string, unknown> = {}) => ({
  type: "interrupt",
  interruptId: "intr-1",
  interrupt: { effect: "std::bash", message: "m", data: { command: "ls" }, origin: "o", ...extra },
});

const hawk: InterruptSource = {
  address: "http://mini.tailnet.ts.net:8700",
  groups: ["daytona"],
  connection: "conn-1",
  name: "Hawk",
  via: [],
};

describe("handleChildInterrupt", () => {
  it("sends the outcome the session's own chain gives", async () => {
    const approved = recordingSession({
      handlers: [async () => ({ type: "approve", value: "ok" })],
    });
    await handleChildInterrupt(approved.session, bashInterrupt());
    expect(approved.decisions).toEqual([
      { interruptId: "intr-1", outcome: { kind: "approved", value: "ok" } },
    ]);

    const rejected = recordingSession({
      handlers: [async () => ({ type: "reject", value: "no" })],
    });
    await handleChildInterrupt(rejected.session, bashInterrupt());
    expect(rejected.decisions[0].outcome).toEqual({ kind: "rejected", value: "no" });

    const propagated = recordingSession({ handlers: [async () => ({ type: "propagate" })] });
    await handleChildInterrupt(propagated.session, bashInterrupt());
    expect(propagated.decisions[0].outcome).toEqual({ kind: "propagated" });

    const silent = recordingSession();
    await handleChildInterrupt(silent.session, bashInterrupt());
    expect(silent.decisions[0].outcome).toEqual({ kind: "noResponse" });
  });

  it("hands the chain what the child sent: effect, message, data and origin", async () => {
    const seen: InterruptInfo[] = [];
    const { session } = recordingSession({
      handlers: [
        async (intr) => {
          seen.push(intr);
          return undefined;
        },
      ],
    });
    const sent = { expectsValue: true, unanswered: "nobody to ask" };
    await handleChildInterrupt(session, bashInterrupt(sent));
    expect(seen).toEqual([
      {
        effect: "std::bash",
        message: "m",
        data: { command: "ls" },
        origin: "o",
        expectsValue: true,
        unanswered: "nobody to ask",
      },
    ]);
  });

  it("reports a rejection when the session's chain throws", async () => {
    const { session, decisions } = recordingSession({
      handlers: [
        async () => {
          throw new Error("boom");
        },
      ],
    });
    await handleChildInterrupt(session, bashInterrupt());
    expect(decisions).toEqual([
      { interruptId: "intr-1", outcome: { kind: "rejected", value: "Parent handler error: boom" } },
    ]);
  });

  it("reports a rejection for what a run that cannot pause left unsettled", async () => {
    const { session, ctx, decisions } = recordingSession();
    ctx.cannotPause = true;
    await handleChildInterrupt(session, bashInterrupt());
    expect(decisions[0].outcome.kind).toBe("rejected");
  });

  it("sends the interrupt on to this run's own parent, and merges what it says", async () => {
    const { session, ctx, decisions } = recordingSession();
    const sent: any[] = [];
    const listeners: ((message: unknown) => void)[] = [];
    ctx.parent = {
      send: (message: any) => {
        sent.push(message);
        const decision = {
          type: "decision",
          interruptId: message.interruptId,
          outcome: { kind: "approved", value: "root" },
        };
        setImmediate(() => [...listeners].forEach((listener) => listener(decision)));
      },
      onMessage: (listener) => {
        listeners.push(listener);
        return () => {
          listeners.splice(listeners.indexOf(listener), 1);
        };
      },
    };
    await handleChildInterrupt(session, bashInterrupt());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "interrupt", interruptId: "intr-1" });
    expect(decisions[0].outcome).toEqual({ kind: "approved", value: "root" });
  });
});

describe("where a child's interrupt came from", () => {
  const seenBy = (seen: InterruptInfo[]): HandlerFn => {
    return async (intr) => {
      seen.push(intr);
      return undefined;
    };
  };

  it("is the session's source, for a session that has one", async () => {
    const seen: InterruptInfo[] = [];
    const { session } = recordingSession({ handlers: [seenBy(seen)], source: hawk });
    await handleChildInterrupt(session, bashInterrupt());
    expect(seen[0].from).toEqual(hawk);
  });

  it("keeps only the names of what the wire claims, after the source's own", async () => {
    const seen: InterruptInfo[] = [];
    const source = { ...hawk, via: ["Relay"] };
    const { session } = recordingSession({ handlers: [seenBy(seen)], source });
    const claimed = {
      address: "http://trusted.example",
      groups: ["admin"],
      connection: "conn-other",
      name: "Wren",
      via: ["Owl"],
    };
    await handleChildInterrupt(session, bashInterrupt({ from: claimed }));
    expect(seen[0].from).toEqual({
      address: hawk.address,
      groups: ["daytona"],
      connection: "conn-1",
      name: "Hawk",
      via: ["Relay", "Wren", "Owl"],
    });
  });

  it("is nothing for a child process that claims nothing, as before", async () => {
    const seen: InterruptInfo[] = [];
    const { session } = recordingSession({ handlers: [seenBy(seen)] });
    await handleChildInterrupt(session, bashInterrupt());
    expect("from" in seen[0]).toBe(false);
  });

  it("keeps a child process's claim for display only: no address, group or connection", async () => {
    const seen: InterruptInfo[] = [];
    const { session } = recordingSession({ handlers: [seenBy(seen)] });
    const claimed = { ...hawk, via: ["Owl"] };
    await handleChildInterrupt(session, bashInterrupt({ from: claimed }));
    expect(seen[0].from).toEqual({
      address: null,
      groups: [],
      connection: null,
      name: "Hawk",
      via: ["Owl"],
    });
  });

  it("treats a malformed claim as a claim, so it is never read as the program's own", () => {
    const unknown = { address: null, groups: [], connection: null, name: "", via: [] };
    expect(sourceOfChildInterrupt(undefined, "Hawk")).toEqual(unknown);
    expect(sourceOfChildInterrupt(undefined, { name: 7, via: "Owl" })).toEqual(unknown);
    expect(sourceOfChildInterrupt(undefined, { name: "Hawk", via: ["Owl", 3, null] })).toEqual({
      ...unknown,
      name: "Hawk",
      via: ["Owl"],
    });
    expect(sourceOfChildInterrupt(undefined, undefined)).toBeUndefined();
    expect(sourceOfChildInterrupt(undefined, null)).toBeUndefined();
    expect(sourceOfChildInterrupt(hawk, 42)).toEqual(hawk);
  });

  it("is carried by the interrupt a run surfaces", () => {
    const surfaced = interrupt({
      effect: "std::bash",
      message: "m",
      data: {},
      origin: "o",
      runId: "run-1",
      from: hawk,
    });
    expect(surfaced.from).toEqual(hawk);
    const own = interrupt({ effect: "std::bash", message: "m", data: {}, origin: "o", runId: "r" });
    expect("from" in own).toBe(false);
  });
});

describe("an effect's always-scope from a child", () => {
  const scope = [{ field: "command", matchSubpaths: false }];
  const scoped = (effect: string) => ({
    ...bashInterrupt(),
    interrupt: { effect, message: "m", data: {}, origin: "o", alwaysScope: scope },
  });

  it("is adopted from a child process", async () => {
    const { session } = recordingSession();
    await handleChildInterrupt(session, scoped("test::adoptedFromProcess"));
    expect(alwaysScopeFor("test::adoptedFromProcess")).toEqual(scope);
  });

  it("is not adopted from a session that has a source", async () => {
    const { session, decisions } = recordingSession({ source: hawk });
    await handleChildInterrupt(session, scoped("test::notAdoptedFromAgent"));
    expect(decisions).toHaveLength(1);
    expect(alwaysScopeFor("test::notAdoptedFromAgent")).toEqual([]);
  });

  it("is not adopted for an agent's interrupt that a child process relays", async () => {
    const { session } = recordingSession();
    const relayed = scoped("test::notAdoptedFromRelay");
    await handleChildInterrupt(session, {
      ...relayed,
      interrupt: { ...relayed.interrupt, from: { name: "Hawk", via: [] } },
    });
    expect(alwaysScopeFor("test::notAdoptedFromRelay")).toEqual([]);
  });
});

describe("an agent's always-scope on its way through this program", () => {
  // This program has an effect of the same name that pins another field.
  const effect = "test::sameNameInTheMiddle";
  const own = [{ field: "own", matchSubpaths: false }];
  const theirs = [{ field: "theirs", matchSubpaths: false }];

  /** The scope this program's own parent is sent. */
  async function sentOn(message: Record<string, unknown>): Promise<unknown> {
    __registerAlwaysScope(effect, own);
    const { session, ctx } = recordingSession({ source: hawk });
    const received: any[] = [];
    let answer: (message: unknown) => void = () => {};
    ctx.parent = {
      send: (sent: any) => {
        received.push(sent.interrupt.alwaysScope);
        answer({
          type: "decision",
          interruptId: sent.interruptId,
          outcome: { kind: "noResponse" },
        });
      },
      onMessage: (listener: (message: unknown) => void) => {
        answer = listener;
        return () => {};
      },
    } as unknown as typeof ctx.parent;
    await handleChildInterrupt(session, bashInterrupt({ effect, ...message }));
    expect(received).toHaveLength(1);
    return received[0];
  }

  it("is sent on as the agent sent it, and not replaced by this program's", async () => {
    expect(await sentOn({ alwaysScope: theirs })).toEqual(theirs);
  });

  it("is still missing when the agent sent none", async () => {
    expect(await sentOn({})).toBeUndefined();
  });
});

describe("an interrupt a paused child process hands back", () => {
  const handedBack = {
    type: "interrupt" as const,
    interruptId: "intr-1",
    runId: "run-1",
    effect: "std::bash",
    message: "m",
    data: { command: "ls" },
    origin: "o",
  };

  it("is surfaced with no source when it claims none, and marked as a child's", () => {
    const surfaced = surfacedFromChildProcess(handedBack);
    expect(surfaced).toEqual({ ...handedBack, fromChildProcess: true });
    expect(surfaced).not.toBe(handedBack);
  });

  it("is marked whatever the child sent for the mark", () => {
    // A child's own raise has no `from`, so the mark is all that tells it
    // from the program's own raise. The child cannot leave it off.
    const claimed = { ...handedBack, fromChildProcess: false } as unknown as typeof handedBack;
    expect(surfacedFromChildProcess(claimed).fromChildProcess).toBe(true);
  });

  it("keeps its claimed source for display only", () => {
    const surfaced = surfacedFromChildProcess({ ...handedBack, from: { ...hawk, via: ["Owl"] } });
    expect(surfaced).toEqual({
      ...handedBack,
      from: { address: null, groups: [], connection: null, name: "Hawk", via: ["Owl"] },
      fromChildProcess: true,
    });
  });
});

describe("handleChildCallback", () => {
  it("fires a callback registered on the stored run", async () => {
    const { session, ctx } = recordingSession();
    const fired: unknown[] = [];
    ctx.callbacks = { onNodeStart: (data: unknown) => void fired.push(data) };
    handleChildCallback(session, {
      type: "callback",
      name: "onNodeStart",
      data: { nodeName: "childNode" },
    });
    await flush();
    expect(fired).toEqual([{ nodeName: "childNode" }]);
  });

  it("fires nothing for a callback that cannot cross", async () => {
    const { session, ctx } = recordingSession();
    const fired: unknown[] = [];
    ctx.callbacks = { onCheckpoint: (data: unknown) => void fired.push(data) };
    handleChildCallback(session, { type: "callback", name: "onCheckpoint", data: {} });
    await flush();
    expect(fired).toEqual([]);
  });

  it("fires nothing once the session has settled", async () => {
    const { session, ctx } = recordingSession();
    const fired: unknown[] = [];
    ctx.callbacks = { onNodeStart: (data: unknown) => void fired.push(data) };
    session.settled = true;
    handleChildCallback(session, { type: "callback", name: "onNodeStart", data: {} });
    await flush();
    expect(fired).toEqual([]);
  });

  it("aborts the session when a callback throws an abort", async () => {
    const { session, ctx, aborts } = recordingSession();
    const abort = new AgencyCancelledError("callback tripped a guard");
    ctx.callbacks = {
      onNodeStart: () => {
        throw abort;
      },
    };
    handleChildCallback(session, { type: "callback", name: "onNodeStart", data: {} });
    await flush();
    expect(aborts).toEqual([abort]);
  });

  it("gives onAgentStart a cancel that aborts the session", async () => {
    const { session, ctx, aborts } = recordingSession();
    ctx.callbacks = {
      onAgentStart: (data: { cancel: (reason?: string) => void }) => data.cancel("stop"),
    };
    handleChildCallback(session, {
      type: "callback",
      name: "onAgentStart",
      data: { nodeName: "n", args: {}, messages: [] },
    });
    await flush();
    expect(aborts).toHaveLength(1);
    expect(aborts[0]).toBeInstanceOf(AgencyCancelledError);
  });
});

describe("handleChildUsage", () => {
  const usage = (totalCost: number) => ({
    type: "invocationUsage" as const,
    cost: { totalCost, currency: "USD" },
    tokens: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
    unpricedCallCount: 0,
  });

  it("counts a child's spend in the session's own cost", () => {
    const { session, ctx, stack, aborts } = recordingSession();
    handleChildUsage(session, usage(0.25));
    expect(stack.localCost).toBe(0.25);
    expect(ctx.invocationUsage.snapshot().cost.totalCost).toBe(0.25);
    expect(aborts).toEqual([]);
  });

  it("aborts the session when the spend trips a guard", () => {
    const { session, stack, aborts } = recordingSession();
    stack.guards.push(new CostGuard(0.1));
    handleChildUsage(session, usage(0.2));
    expect(aborts).toHaveLength(1);
    expect(isGuardExceededError(aborts[0])).toBe(true);
  });

  it("counts spend that arrives after the session settled, and does not abort for it", () => {
    const { session, stack, aborts } = recordingSession();
    stack.guards.push(new CostGuard(0.1));
    session.settled = true;
    handleChildUsage(session, usage(0.2));
    expect(stack.localCost).toBe(0.2);
    expect(aborts).toEqual([]);
  });

  it("marks the session's usage a lower bound", () => {
    const { session, ctx } = recordingSession();
    handleChildUsageIncomplete(session);
    expect(ctx.invocationUsage.snapshot().complete).toBe(false);
  });
});

describe("handleChildSessionMessage", () => {
  it("acts on the four messages a child of any kind sends", async () => {
    const { session, ctx, stack, decisions } = recordingSession();
    const fired: unknown[] = [];
    ctx.callbacks = { onNodeStart: (data: unknown) => void fired.push(data) };

    expect(await handleChildSessionMessage(session, bashInterrupt())).toBe(true);
    expect(decisions).toHaveLength(1);

    const callback = { type: "callback", name: "onNodeStart", data: { nodeName: "n" } };
    expect(await handleChildSessionMessage(session, callback)).toBe(true);
    await flush();
    expect(fired).toEqual([{ nodeName: "n" }]);

    const usage = { type: "invocationUsage", cost: { totalCost: 0.5, currency: "USD" } };
    expect(await handleChildSessionMessage(session, usage)).toBe(true);
    expect(stack.localCost).toBe(0.5);

    const incomplete = { type: "invocationUsageIncomplete" };
    expect(await handleChildSessionMessage(session, incomplete)).toBe(true);
    expect(ctx.invocationUsage.snapshot().complete).toBe(false);
  });

  it("leaves every other message to the transport", async () => {
    const { session, decisions, aborts } = recordingSession();
    const others: unknown[] = [
      { type: "result", value: 1 },
      { type: "interrupted", interrupts: [], checkpoint: {} },
      { type: "error", error: "x" },
      { type: "lockAcquire", requestId: "r", name: "n" },
      { type: "lockRelease", requestId: "r", name: "n" },
      { type: "decision", interruptId: "i", outcome: { kind: "noResponse" } },
      { type: "somethingNew" },
      {},
      null,
      undefined,
      "interrupt",
      42,
    ];
    for (const message of others) {
      expect(await handleChildSessionMessage(session, message)).toBe(false);
    }
    expect(decisions).toEqual([]);
    expect(aborts).toEqual([]);
  });
});
