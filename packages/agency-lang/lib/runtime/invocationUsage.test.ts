import { describe, it, expect } from "vitest";
import {
  InvocationUsageMeter,
  normalizeObservation,
  normalizeIpcUsageDelta,
  usageReconcileTolerance,
  unwrapServedInvocationOutcome,
  unwrapWithUsage,
  type RunUsage,
  type NormalizedDelta,
  type ServedInvocationOutcome,
} from "./invocationUsage.js";

const MAX = Number.MAX_SAFE_INTEGER;
const fullCost = {
  inputCost: 0.1,
  outputCost: 0.2,
  cachedInputCost: 0.03,
  cacheCreationInputCost: 0.04,
  hostedToolsCost: 0.05,
  totalCost: 0.42,
  currency: "USD",
};
const fullTokens = {
  inputTokens: 100,
  outputTokens: 20,
  cachedInputTokens: 5,
  cacheCreationInputTokens: 3,
  totalTokens: 128,
};

describe("normalizeObservation — provider cost", () => {
  it("keeps each component and the authoritative total for a valid USD cost", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "opus",
      cost: fullCost as any,
      tokens: fullTokens as any,
    });
    expect(d.cost).toEqual(fullCost);
    expect(d.unpricedCallCount).toBe(0);
    expect(d.attributionLost).toBe(false);
    expect(d.entry).toMatchObject({ kind: "completion", model: "opus" });
  });
  it("maps absent/negative/NaN/±Infinity components to 0 without touching the total", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "m",
      cost: {
        totalCost: 0.42,
        currency: "USD",
        inputCost: -1,
        outputCost: Number.NaN,
        cachedInputCost: Number.POSITIVE_INFINITY,
        cacheCreationInputCost: Number.NEGATIVE_INFINITY,
      } as any,
    });
    expect(d.cost.totalCost).toBe(0.42);
    expect(d.cost.inputCost).toBe(0);
    expect(d.cost.outputCost).toBe(0);
    expect(d.cost.cachedInputCost).toBe(0);
    expect(d.cost.cacheCreationInputCost).toBe(0);
    expect(d.cost.hostedToolsCost).toBe(0);
  });
  it("treats an invalid or non-USD total as unpriced (all cost zero, +1 unknown) but keeps the entry+tokens", () => {
    const nonUsd = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "m",
      cost: { ...fullCost, currency: "EUR" } as any,
      tokens: fullTokens as any,
    });
    expect(nonUsd.cost).toEqual({
      inputCost: 0,
      outputCost: 0,
      cachedInputCost: 0,
      cacheCreationInputCost: 0,
      hostedToolsCost: 0,
      totalCost: 0,
      currency: "USD",
    });
    expect(nonUsd.unpricedCallCount).toBe(1);
    expect(nonUsd.entry?.tokens.totalTokens).toBe(128);
    const noCost = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "m",
    });
    expect(noCost.unpricedCallCount).toBe(1);
    expect(noCost.cost.totalCost).toBe(0);
  });
  it("known-free (totalCost 0) is priced", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "embedding",
      reportedModel: "e",
      cost: { totalCost: 0, currency: "USD" } as any,
    });
    expect(d.unpricedCallCount).toBe(0);
    expect(d.cost.totalCost).toBe(0);
  });
});

describe("normalizeObservation — audio (transcription/speech) kinds", () => {
  it("prices a transcription with usage like any provider kind", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "transcription",
      reportedModel: "whisper-1",
      cost: { totalCost: 0.006, currency: "USD" } as any,
      tokens: { totalTokens: 7 } as any,
    });
    expect(d.unpricedCallCount).toBe(0);
    expect(d.cost.totalCost).toBe(0.006);
    expect(d.entry).toMatchObject({ kind: "transcription", model: "whisper-1" });
    expect(d.tokens.totalTokens).toBe(7);
  });
  it("prices a cost-only speech observation (no tokens) as a valid entry", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "speech",
      configuredModel: "tts-1",
      cost: { totalCost: 0.015, currency: "USD" } as any,
    });
    expect(d.unpricedCallCount).toBe(0);
    expect(d.cost.totalCost).toBe(0.015);
    expect(d.entry).toMatchObject({ kind: "speech", model: "tts-1" });
    expect(d.tokens.totalTokens).toBe(0);
    expect(d.attributionLost).toBe(false);
  });
  it("prices a decision observation as its own kind, with only input tokens", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "decision",
      configuredModel: "jev-1.13",
      cost: { totalCost: 0.000002, currency: "USD" } as any,
      tokens: { inputTokens: 42, outputTokens: 0 } as any,
    });
    expect(d.unpricedCallCount).toBe(0);
    expect(d.cost.totalCost).toBe(0.000002);
    expect(d.entry).toMatchObject({ kind: "decision", model: "jev-1.13" });
    expect(d.tokens.totalTokens).toBe(42);
  });
  it("authoritative totalTokens already includes audio tokens — used verbatim, no separate buckets", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "gpt-audio-1.5",
      tokens: {
        inputTokens: 50,
        outputTokens: 10,
        inputAudioTokens: 40,
        outputAudioTokens: 5,
        totalTokens: 60,
      } as any,
    });
    expect(d.tokens.totalTokens).toBe(60);
    // Audio buckets never leak into the normalized breakdown.
    expect(d.tokens).not.toHaveProperty("inputAudioTokens");
    expect(d.tokens).not.toHaveProperty("outputAudioTokens");
    expect(d.attributionLost).toBe(false);
  });
  it("absent total with audio counters uses max(text-sum, audio-sum) as the lower bound and degrades", () => {
    // text-sum = 5, audio-sum = 44 → max = 44
    const d = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "gpt-audio-1.5",
      tokens: {
        inputTokens: 3,
        outputTokens: 2,
        inputAudioTokens: 40,
        outputAudioTokens: 4,
      } as any,
    });
    expect(d.tokens.totalTokens).toBe(44);
    expect(d.attributionLost).toBe(true);
  });
  it("malformed total with audio counters still lower-bounds via audio-sum", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "gpt-audio-1.5",
      tokens: {
        inputTokens: 1,
        outputTokens: 1,
        inputAudioTokens: 20,
        outputAudioTokens: 20,
        totalTokens: Number.NaN,
      } as any,
    });
    expect(d.tokens.totalTokens).toBe(40);
    expect(d.attributionLost).toBe(true);
  });
});

describe("normalizeObservation — tokens & model", () => {
  it("uses the provider totalTokens verbatim (cached-image not double-counted)", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "image",
      reportedModel: "img",
      tokens: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 30, totalTokens: 100 } as any,
    });
    expect(d.tokens.totalTokens).toBe(100);
  });
  it("kind-specific fallback when totalTokens absent", () => {
    const comp = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "c",
      tokens: {
        inputTokens: 10,
        outputTokens: 2,
        cachedInputTokens: 5,
        cacheCreationInputTokens: 3,
      } as any,
    });
    expect(comp.tokens.totalTokens).toBe(20);
    const img = normalizeObservation({
      type: "provider",
      kind: "image",
      reportedModel: "i",
      tokens: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 5 } as any,
    });
    expect(img.tokens.totalTokens).toBe(12);
  });
  it("present-malformed totalTokens falls back and degrades", () => {
    const d = normalizeObservation({
      type: "provider",
      kind: "completion",
      reportedModel: "c",
      tokens: { inputTokens: 4, outputTokens: 2, totalTokens: -1 } as any,
    });
    expect(d.tokens.totalTokens).toBe(6);
    expect(d.attributionLost).toBe(true);
  });
  it("resolves reported → configured → unknown model", () => {
    expect(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "opus",
        configuredModel: "sonnet",
      }).entry?.model,
    ).toBe("opus");
    expect(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "",
        configuredModel: "sonnet",
      }).entry?.model,
    ).toBe("sonnet");
    expect(normalizeObservation({ type: "provider", kind: "completion" }).entry?.model).toBe(
      "unknown model",
    );
  });
});

describe("normalizeObservation — manual & attempt", () => {
  it("manual → entry with model '' and totalCost=amount", () => {
    const d = normalizeObservation({ type: "manual", amount: 0.03 });
    expect(d.entry).toMatchObject({ kind: "manual", model: "" });
    expect(d.entry?.cost.totalCost).toBe(0.03);
    expect(d.cost.totalCost).toBe(0.03);
    expect(d.unpricedCallCount).toBe(0);
  });
  it("attempt → no entry, +1 unknown, zero money", () => {
    const d = normalizeObservation({ type: "attempt", kind: "completion" });
    expect(d.entry).toBeUndefined();
    expect(d.unpricedCallCount).toBe(1);
    expect(d.cost.totalCost).toBe(0);
  });
});

describe("InvocationUsageMeter", () => {
  it("keeps separate (kind, model) buckets in first-seen order and reconciles when complete", () => {
    const m = new InvocationUsageMeter();
    m.merge(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "opus",
        cost: { totalCost: 0.1, currency: "USD" } as any,
      }),
    );
    m.merge(
      normalizeObservation({
        type: "provider",
        kind: "embedding",
        reportedModel: "opus",
        cost: { totalCost: 0.2, currency: "USD" } as any,
      }),
    );
    m.merge(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "opus",
        cost: { totalCost: 0.05, currency: "USD" } as any,
      }),
    );
    const usage = m.snapshot();
    expect(usage.complete).toBe(true);
    expect(usage.entries.map((e) => `${e.kind}:${e.model}`)).toEqual([
      "completion:opus",
      "embedding:opus",
    ]);
    expect(usage.cost.totalCost).toBeCloseTo(0.35);
    const sum = usage.entries.reduce((a, e) => a + e.cost.totalCost, 0);
    expect(Math.abs(sum - usage.cost.totalCost)).toBeLessThanOrEqual(
      usageReconcileTolerance(usage.cost.totalCost),
    );
  });
  it("snapshot returns deep copies (top-level + nested entry fields)", () => {
    const m = new InvocationUsageMeter();
    m.merge(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "opus",
        cost: { totalCost: 0.1, currency: "USD" } as any,
        tokens: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } as any,
      }),
    );
    const a = m.snapshot();
    a.cost.totalCost = 999;
    a.tokens.inputTokens = 999;
    a.entries[0].cost.totalCost = 999;
    a.entries[0].tokens.inputTokens = 999;
    a.entries.push({ kind: "manual", model: "", cost: {} as any, tokens: {} as any });
    const b = m.snapshot();
    expect(b.cost.totalCost).toBeCloseTo(0.1);
    expect(b.entries).toHaveLength(1);
    expect(b.entries[0].cost.totalCost).toBeCloseTo(0.1);
    expect(b.entries[0].tokens.inputTokens).toBe(5);
  });
  it("saturates a token overflow, marks incomplete, and merge reports only the first transition", () => {
    const m = new InvocationUsageMeter();
    const near: NormalizedDelta = {
      cost: {
        inputCost: 0,
        outputCost: 0,
        cachedInputCost: 0,
        cacheCreationInputCost: 0,
        hostedToolsCost: 0,
        totalCost: 0,
        currency: "USD",
      },
      tokens: {
        inputTokens: MAX,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: MAX,
      },
      unpricedCallCount: 0,
      attributionLost: false,
    };
    const one: NormalizedDelta = {
      ...near,
      tokens: {
        inputTokens: 1,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: 1,
      },
    };
    expect(m.merge(near)).toBe(false);
    expect(m.merge(one)).toBe(true);
    expect(m.merge(one)).toBe(false);
    const s = m.snapshot();
    expect(s.complete).toBe(false);
    expect(s.tokens.inputTokens).toBe(MAX);
  });
  it("markIncomplete is idempotent", () => {
    const m = new InvocationUsageMeter();
    expect(m.markIncomplete()).toBe(true);
    expect(m.markIncomplete()).toBe(false);
    expect(m.snapshot().complete).toBe(false);
  });
});

describe("normalizeIpcUsageDelta — recover, never drop", () => {
  it("recovers a well-formed delta", () => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: { kind: "completion", model: "opus", cost: fullCost, tokens: fullTokens },
    });
    expect(d?.cost.totalCost).toBe(0.42);
    expect(d?.entry?.model).toBe("opus");
    expect(d?.attributionLost).toBe(false);
  });
  // A child on an older version sends none, and its usage is still whole.
  it.each([
    ["anthropic", "anthropic"],
    [undefined, undefined],
    ["", undefined],
    [7, undefined],
  ])("a provider of %j is read as %j, and degrades nothing", (provider, read) => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: { kind: "completion", model: "opus", cost: fullCost, tokens: fullTokens },
      provider,
    });
    expect(d?.provider).toBe(read);
    expect(d?.attributionLost).toBe(false);
  });
  it("invalid cost + valid tokens → keep tokens, +1 unknown, not a known-free zero", () => {
    const d = normalizeIpcUsageDelta({
      cost: { totalCost: -1, currency: "USD" },
      tokens: {
        inputTokens: 5,
        outputTokens: 1,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: 6,
      },
      unpricedCallCount: 0,
    });
    expect(d?.cost.totalCost).toBe(0);
    expect(d?.unpricedCallCount).toBe(1);
    expect(d?.tokens.inputTokens).toBe(5);
  });
  it("unusable entry kind → preserve flat money, omit entry, degrade", () => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: { kind: "nope", model: "x", cost: fullCost, tokens: fullTokens },
    });
    expect(d?.cost.totalCost).toBe(0.42);
    expect(d?.entry).toBeUndefined();
    expect(d?.attributionLost).toBe(true);
  });
  it("token-only entry (valid kind/model, invalid entry cost) survives with zero cost", () => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: {
        kind: "completion",
        model: "opus",
        cost: { totalCost: -1, currency: "USD" },
        tokens: fullTokens,
      },
    });
    expect(d?.entry?.model).toBe("opus");
    expect(d?.entry?.cost.totalCost).toBe(0);
    expect(d?.entry?.tokens.totalTokens).toBe(128);
  });
  it("recovers a missing total as an input+output lower bound (never sums cache) and degrades", () => {
    // The trusted completion fallback would give 130; the untrusted boundary must
    // not — cache may overlap input, so the safe lower bound is input+output.
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      unpricedCallCount: 0,
      tokens: {
        inputTokens: 100,
        outputTokens: 0,
        cachedInputTokens: 30,
        cacheCreationInputTokens: 0,
      },
      entry: { kind: "image", model: "img", cost: fullCost, tokens: fullTokens },
    });
    expect(d?.tokens.totalTokens).toBe(100);
    expect(d?.attributionLost).toBe(true);
  });
  it("an absent IPC token field becomes zero and degrades (no benign absence here)", () => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
      unpricedCallCount: 0,
      entry: { kind: "completion", model: "m", cost: fullCost, tokens: fullTokens },
    });
    expect(d?.tokens.cachedInputTokens).toBe(0);
    expect(d?.attributionLost).toBe(true);
  });
  it("a measurable flat delta with NO entry degrades (attribution lost in transit)", () => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
    });
    expect(d?.entry).toBeUndefined();
    expect(d?.cost.totalCost).toBe(0.42);
    expect(d?.attributionLost).toBe(true);
  });
  it("an all-zero unresolved attempt with no entry stays complete", () => {
    const d = normalizeIpcUsageDelta({
      cost: { totalCost: 0, currency: "USD" },
      tokens: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: 0,
      },
      unpricedCallCount: 1,
    });
    expect(d?.entry).toBeUndefined();
    expect(d?.unpricedCallCount).toBe(1);
    expect(d?.attributionLost).toBe(false);
  });
  it("a valid-kind/model entry with malformed components survives but degrades", () => {
    const d = normalizeIpcUsageDelta({
      cost: fullCost,
      tokens: fullTokens,
      unpricedCallCount: 0,
      entry: {
        kind: "completion",
        model: "opus",
        cost: { totalCost: -1, currency: "USD" },
        tokens: fullTokens,
      },
    });
    expect(d?.entry?.model).toBe("opus");
    expect(d?.entry?.cost.totalCost).toBe(0);
    expect(d?.attributionLost).toBe(true);
  });
  it("a malformed-cost bump that saturates unpricedCallCount degrades", () => {
    const d = normalizeIpcUsageDelta({
      cost: { totalCost: -1, currency: "USD" },
      tokens: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: 0,
      },
      unpricedCallCount: MAX,
    });
    expect(d?.unpricedCallCount).toBe(MAX);
    expect(d?.attributionLost).toBe(true);
  });
  it("a non-object message is dropped", () => {
    expect(normalizeIpcUsageDelta(42)).toBeNull();
    expect(normalizeIpcUsageDelta(null)).toBeNull();
  });
});

describe("unwrapServedInvocationOutcome", () => {
  const snap = {
    usage: {
      cost: {} as any,
      tokens: {} as any,
      entries: [],
      complete: true,
      unpricedCallCount: 0,
    },
    traceId: "test-trace",
  };
  it("returns / rethrows identity", () => {
    expect(
      unwrapServedInvocationOutcome({
        status: "returned",
        value: "hi",
        ...snap,
      } as ServedInvocationOutcome<string>),
    ).toBe("hi");
    const frozen = Object.freeze(new Error("x"));
    try {
      unwrapServedInvocationOutcome({ status: "threw", error: frozen, ...snap });
      expect.fail("throw");
    } catch (e) {
      expect(e).toBe(frozen);
    }
  });
});

describe("unwrapWithUsage", () => {
  const usage: RunUsage = {
    cost: {
      inputCost: 0,
      outputCost: 0,
      cachedInputCost: 0,
      cacheCreationInputCost: 0,
      hostedToolsCost: 0,
      totalCost: 0.5,
      currency: "USD",
    },
    tokens: {
      inputTokens: 10,
      outputTokens: 2,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalTokens: 12,
    },
    entries: [],
    complete: true,
    unpricedCallCount: 0,
  };

  it("puts the usage on a returned value and keeps the value's own fields", () => {
    const out = unwrapWithUsage({
      status: "returned",
      value: { data: "hi", messages: {} },
      traceId: "t1",
      usage,
    });
    expect(out.data).toBe("hi");
    expect(out.messages).toEqual({});
    expect(out.usage).toEqual(usage);
  });

  it("throws the identical error for a thrown outcome", () => {
    const frozen = Object.freeze(new Error("boom"));
    try {
      unwrapWithUsage({
        status: "threw",
        error: frozen,
        traceId: "t1",
        usage,
      });
      expect.fail("throw");
    } catch (e) {
      expect(e).toBe(frozen);
    }
  });
});

describe("InvocationUsageMeter.resumeFrom", () => {
  const spent = (): InvocationUsageMeter => {
    const meter = new InvocationUsageMeter();
    meter.merge(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "opus",
        cost: { inputCost: 0.25, outputCost: 0.25, totalCost: 0.5, currency: "USD" } as any,
        tokens: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } as any,
      }),
    );
    return meter;
  };

  it("starts from the saved usage and keeps counting into the same entry", () => {
    const saved = JSON.parse(JSON.stringify(spent().snapshot()));
    const resumed = new InvocationUsageMeter();
    resumed.resumeFrom(saved);
    expect(resumed.snapshot()).toEqual(saved);

    resumed.merge(
      normalizeObservation({
        type: "provider",
        kind: "completion",
        reportedModel: "opus",
        cost: { inputCost: 0.25, outputCost: 0.25, totalCost: 0.5, currency: "USD" } as any,
        tokens: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } as any,
      }),
    );
    const usage = resumed.snapshot();
    expect(usage.cost.totalCost).toBeCloseTo(1);
    expect(usage.tokens.totalTokens).toBe(24);
    expect(usage.entries).toHaveLength(1);
    expect(usage.complete).toBe(true);
  });

  it("keeps a saved lower bound a lower bound", () => {
    const resumed = new InvocationUsageMeter();
    resumed.resumeFrom({ ...spent().snapshot(), complete: false });
    expect(resumed.snapshot().complete).toBe(false);
    expect(resumed.snapshot().cost.totalCost).toBeCloseTo(0.5);
  });

  it.each([
    ["no saved usage", undefined],
    ["a non-object", "0.5"],
  ])("reports a lower bound for %s", (_label, saved) => {
    const resumed = new InvocationUsageMeter();
    resumed.resumeFrom(saved);
    expect(resumed.snapshot().complete).toBe(false);
    expect(resumed.snapshot().cost.totalCost).toBe(0);
  });

  it("keeps the valid totals and reports a lower bound when an entry is unusable", () => {
    const resumed = new InvocationUsageMeter();
    resumed.resumeFrom({ ...spent().snapshot(), entries: [{ kind: "nonsense", model: "x" }] });
    const usage = resumed.snapshot();
    expect(usage.cost.totalCost).toBeCloseTo(0.5);
    expect(usage.entries).toHaveLength(0);
    expect(usage.complete).toBe(false);
  });
});
