import { describe, it, expect, vi, afterEach } from "vitest";
import {
  recordUsage,
  recordCompletionUsage,
  recordUnresolvedAttempt,
  recordNormalizedUsageDelta,
  meteredDispatch,
  markInvocationUsageIncompleteAt,
} from "./recordPaidUsage.js";
import { addCost } from "./cost.js";
import { RuntimeContext } from "./state/context.js";
import { StateStack } from "./state/stateStack.js";
import { ThreadStore } from "./state/threadStore.js";
import { CostGuard } from "./guard.js";
import { runInTestContext } from "./asyncContext.js";
import type { UsageEvent } from "./hooks.js";
import type { GraphState } from "./types.js";
import type { CostBreakdown, NormalizedDelta, TokenBreakdown } from "./invocationUsage.js";

const MAX = Number.MAX_SAFE_INTEGER;

function makeCtx() {
  return new RuntimeContext<GraphState>({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: "/project",
  });
}

function zeroCost(): CostBreakdown {
  return {
    inputCost: 0,
    outputCost: 0,
    cachedInputCost: 0,
    cacheCreationInputCost: 0,
    hostedToolsCost: 0,
    totalCost: 0,
    currency: "USD",
  };
}
function zeroTokens(): TokenBreakdown {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    totalTokens: 0,
  };
}
function delta(over: Partial<NormalizedDelta>): NormalizedDelta {
  return {
    cost: zeroCost(),
    tokens: zeroTokens(),
    unpricedCallCount: 0,
    attributionLost: false,
    ...over,
  };
}
function sentTypes(send: ReturnType<typeof vi.fn>): string[] {
  return send.mock.calls.map((c) => (c[0] as { type: string }).type);
}

const originalSend = process.send;
afterEach(() => {
  process.send = originalSend;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("recordUsage (provider + manual observations)", () => {
  it("records a priced completion: bills the target branch and merges the meter once", () => {
    const ctx = makeCtx();
    const branch = new StateStack();
    branch.guards.push(new CostGuard(1));
    recordUsage(ctx, branch, {
      type: "provider",
      kind: "completion",
      reportedModel: "opus",
      cost: { totalCost: 0.25, currency: "USD" } as any,
      tokens: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } as any,
    });
    expect(branch.localCost).toBeCloseTo(0.25);
    const usage = ctx.invocationUsage.snapshot();
    expect(usage.cost.totalCost).toBeCloseTo(0.25);
    expect(usage.tokens.inputTokens).toBe(100);
    expect(usage.entries.map((e) => `${e.kind}:${e.model}`)).toEqual(["completion:opus"]);
    // Billed the given branch, not ctx.stateStack.
    expect(ctx.stateStack.localCost).toBe(0);
  });

  it("records a manual charge as a manual entry (model '') and bills it", () => {
    const ctx = makeCtx();
    const branch = new StateStack();
    recordUsage(ctx, branch, { type: "manual", amount: 0.03 });
    expect(branch.localCost).toBeCloseTo(0.03);
    const usage = ctx.invocationUsage.snapshot();
    expect(usage.cost.totalCost).toBeCloseTo(0.03);
    expect(usage.entries).toHaveLength(1);
    expect(usage.entries[0]).toMatchObject({ kind: "manual", model: "" });
    expect(usage.entries[0].cost.totalCost).toBeCloseTo(0.03);
  });

  it("keeps a separate entry per model", () => {
    const ctx = makeCtx();
    const b = new StateStack();
    recordUsage(ctx, b, {
      type: "provider",
      kind: "completion",
      reportedModel: "opus",
      cost: { totalCost: 0.1, currency: "USD" } as any,
    });
    recordUsage(ctx, b, {
      type: "provider",
      kind: "completion",
      reportedModel: "sonnet",
      cost: { totalCost: 0.2, currency: "USD" } as any,
    });
    expect(ctx.invocationUsage.snapshot().entries.map((e) => e.model)).toEqual(["opus", "sonnet"]);
  });
});

describe("recordCompletionUsage — usage kind", () => {
  it("books a decision completion under the decision kind, not completion", () => {
    const ctx = makeCtx();
    const branch = new StateStack();
    recordCompletionUsage(
      ctx,
      branch,
      {
        model: "typesafe/jev-1.13-20260917" as any,
        cost: { inputCost: 0.000002, outputCost: 0, totalCost: 0.000002, currency: "USD" },
        usage: { inputTokens: 42, outputTokens: 0 },
      },
      { model: "jev-1.13" },
      "decision",
    );
    const usage = ctx.invocationUsage.snapshot();
    // The entry names the model the server reported, as it does for a text call.
    expect(usage.entries.map((e) => `${e.kind}:${e.model}`)).toEqual([
      "decision:typesafe/jev-1.13-20260917",
    ]);
    expect(branch.localCost).toBeCloseTo(0.000002);
  });
});

describe("recordCompletionUsage — audio-token projection consistency", () => {
  it("branch total matches the meter total for an audio completion with no authoritative totalTokens", () => {
    // {text-sum 5, audio-sum 44} with no totalTokens → projected total 44.
    // Before the single projection, the meter recorded 44 while the branch added 0.
    const ctx = makeCtx();
    const branch = new StateStack();
    recordCompletionUsage(
      ctx,
      branch,
      {
        model: "gpt-audio-1.5",
        cost: { totalCost: 0.01, currency: "USD" } as any,
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          inputAudioTokens: 40,
          outputAudioTokens: 4,
        } as any,
      },
      { model: "gpt-audio-1.5" },
    );
    const usage = ctx.invocationUsage.snapshot();
    expect(usage.tokens.totalTokens).toBe(44); // meter
    expect(branch.localTokens).toBe(44); // branch total agrees
    // Audio-token fields never surface in the normalized breakdown.
    expect(usage.tokens).not.toHaveProperty("inputAudioTokens");
    expect(usage.tokens).not.toHaveProperty("outputAudioTokens");
  });
});

describe("recordUnresolvedAttempt", () => {
  it("adds one unknown-cost call, no cost, and flips pricingComplete false", () => {
    const ctx = makeCtx();
    recordUnresolvedAttempt(ctx, ctx.stateStack, "completion");
    const usage = ctx.invocationUsage.snapshot();
    expect(usage.unpricedCallCount).toBe(1);
    expect(usage.unpricedCallCount).toBeGreaterThan(0);
    expect(usage.cost.totalCost).toBe(0);
    expect(ctx.stateStack.localCost).toBe(0);
  });
});

describe("recordUsageDelta sink: order, suppression, and degrade-once", () => {
  it("relays the delta, then ONE incompleteness marker after it, on attribution loss", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const ctx = makeCtx();
    recordNormalizedUsageDelta(
      ctx,
      new StateStack(),
      delta({
        cost: { ...zeroCost(), totalCost: 0.5 },
        tokens: { ...zeroTokens(), inputTokens: 1, totalTokens: 1 },
        attributionLost: true,
      }),
    );
    // FIFO preserves the recovered money before degrading the ancestor.
    expect(sentTypes(send)).toEqual(["invocationUsage", "invocationUsageIncomplete"]);
    expect(ctx.invocationUsage.snapshot().complete).toBe(false);
  });

  it("a no-op (all-zero) delta emits no IPC message", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    recordNormalizedUsageDelta(makeCtx(), new StateStack(), delta({}));
    expect(send).not.toHaveBeenCalled();
  });

  it("outside IPC mode nothing is emitted even for a real delta", () => {
    const send = vi.fn(() => true);
    process.send = send as any;
    recordNormalizedUsageDelta(
      makeCtx(),
      new StateStack(),
      delta({ cost: { ...zeroCost(), totalCost: 1 } }),
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("a count overflow degrades once: marker only on the first transition, always after the delta", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const ctx = makeCtx();
    const branch = new StateStack();
    recordNormalizedUsageDelta(
      ctx,
      branch,
      delta({ tokens: { ...zeroTokens(), inputTokens: MAX, totalTokens: MAX } }),
    );
    send.mockClear();
    recordNormalizedUsageDelta(
      ctx,
      branch,
      delta({ tokens: { ...zeroTokens(), inputTokens: 1, totalTokens: 1 } }),
    );
    expect(sentTypes(send)).toEqual(["invocationUsage", "invocationUsageIncomplete"]);
    send.mockClear();
    recordNormalizedUsageDelta(
      ctx,
      branch,
      delta({ tokens: { ...zeroTokens(), inputTokens: 1, totalTokens: 1 } }),
    );
    expect(sentTypes(send)).toEqual(["invocationUsage"]);
    const s = ctx.invocationUsage.snapshot();
    expect(s.tokens.inputTokens).toBe(MAX);
    expect(s.complete).toBe(false);
  });
});

describe("meteredDispatch", () => {
  it("a resolved dispatch records nothing", async () => {
    const ctx = makeCtx();
    await meteredDispatch(ctx, ctx.stateStack, "completion", async () => "ok");
    expect(ctx.invocationUsage.snapshot().unpricedCallCount).toBe(0);
  });

  it("a rejected dispatch records exactly one unresolved attempt", async () => {
    const ctx = makeCtx();
    await expect(
      meteredDispatch(ctx, ctx.stateStack, "completion", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await Promise.resolve();
    expect(ctx.invocationUsage.snapshot().unpricedCallCount).toBe(1);
  });

  it("returns the dispatch promise unchanged (no extra microtask tick)", () => {
    const ctx = makeCtx();
    const p = Promise.resolve(7);
    expect(meteredDispatch(ctx, ctx.stateStack, "completion", () => p)).toBe(p);
  });
});

describe("addCost (ambient target)", () => {
  it("records a manual charge against the active frame and enforces guards", async () => {
    const ctx = makeCtx();
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async () => addCost(0.25));
    expect(ctx.invocationUsage.snapshot().cost.totalCost).toBeCloseTo(0.25);
    expect(ctx.stateStack.localCost).toBeCloseTo(0.25);
  });

  it("an over-budget charge trips the guard (enforcement preserved)", async () => {
    const ctx = makeCtx();
    ctx.stateStack.guards.push(new CostGuard(0.1));
    await expect(
      runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async () => addCost(0.25)),
    ).rejects.toBeTruthy();
  });

  it("rejects a negative or non-finite amount before any mutation", async () => {
    const ctx = makeCtx();
    const msg = "addCost: amount must be a finite, non-negative number";
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async () => {
      expect(() => addCost(-1)).toThrow(msg);
      expect(() => addCost(Number.NaN)).toThrow(msg);
      expect(() => addCost(Number.POSITIVE_INFINITY)).toThrow(msg);
    });
    expect(ctx.stateStack.localCost).toBe(0);
    expect(ctx.invocationUsage.snapshot().cost.totalCost).toBe(0);
  });
});

describe("onUsage", () => {
  /** A context whose `onUsage` keeps what it is told, and its branch. */
  function listening() {
    const ctx = makeCtx();
    const told: UsageEvent[] = [];
    ctx.callbacks.onUsage = (event) => {
      told.push(event);
    };
    return { ctx, told };
  }
  const image = {
    type: "provider",
    kind: "image",
    reportedModel: "painter",
    cost: { totalCost: 0.04, currency: "USD" } as any,
  } as const;

  it("is told of each provider charge once, with its kind, model and cost", () => {
    const { ctx, told } = listening();
    recordCompletionUsage(
      ctx,
      ctx.stateStack,
      {
        model: "opus",
        cost: { totalCost: 0.25, currency: "USD" } as any,
        usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } as any,
      },
      {},
    );
    recordUsage(ctx, ctx.stateStack, image);
    expect(
      told.map(({ entry, priced }) => [entry.kind, entry.model, entry.cost.totalCost, priced]),
    ).toEqual([
      ["completion", "opus", 0.25, true],
      ["image", "painter", 0.04, true],
    ]);
    expect(told[0].entry.tokens.totalTokens).toBe(6);
  });

  it("names the provider a call asked for, and none when it named none", () => {
    const { ctx, told } = listening();
    const completion = { model: "opus", cost: undefined, usage: undefined };
    for (const provider of ["anthropic", "", undefined]) {
      recordCompletionUsage(ctx, ctx.stateStack, completion, { provider });
    }
    expect(told.map((event) => event.provider)).toEqual(["anthropic", undefined, undefined]);
  });

  it("is told of a charge code added", async () => {
    const { ctx, told } = listening();
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async () => addCost(0.02));
    expect(told.map(({ entry, priced }) => [entry.kind, entry.cost.totalCost, priced])).toEqual([
      ["manual", 0.02, true],
    ]);
  });

  it("says when the provider gave no price, and a price of 0 is a price", () => {
    const { ctx, told } = listening();
    recordUsage(ctx, ctx.stateStack, { ...image, cost: undefined });
    recordUsage(ctx, ctx.stateStack, { ...image, cost: { totalCost: 0, currency: "USD" } as any });
    expect(told.map((event) => event.priced)).toEqual([false, true]);
  });

  it("is not told of an attempt that never resolved", () => {
    const { ctx, told } = listening();
    recordUnresolvedAttempt(ctx, ctx.stateStack, "completion");
    expect(told).toEqual([]);
  });

  // The money must not go untold because its entry was lost on the way.
  it("is told of a child's charge that lost its entry, as one code added", () => {
    const { ctx, told } = listening();
    const cost = { ...zeroCost(), totalCost: 0.3 };
    recordNormalizedUsageDelta(ctx, ctx.stateStack, delta({ cost, attributionLost: true }));
    expect(told).toEqual([
      { entry: { kind: "manual", model: "", cost, tokens: zeroTokens() }, priced: true },
    ]);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("broken listener");
      },
    ],
    ["rejects", () => Promise.reject(new Error("broken listener"))],
  ])("that %s is a warning, and the run's usage is right", async (_what, listener) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = makeCtx();
    ctx.callbacks.onUsage = listener;
    recordUsage(ctx, ctx.stateStack, image);
    await Promise.resolve();
    expect(ctx.invocationUsage.snapshot().cost.totalCost).toBeCloseTo(0.04);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("[agency] onUsage failed: broken listener"),
    );
  });
});

describe("markInvocationUsageIncompleteAt", () => {
  it("relays the marker only on the first transition", () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const ctx = makeCtx();
    markInvocationUsageIncompleteAt(ctx);
    markInvocationUsageIncompleteAt(ctx);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "invocationUsageIncomplete" });
    expect(ctx.invocationUsage.snapshot().complete).toBe(false);
  });
});
