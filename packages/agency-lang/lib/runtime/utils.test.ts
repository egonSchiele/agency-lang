import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AssistantMessage, type PromptResult } from "smoltalk";
import {
  buildReplyMessage,
  deepFreeze,
  extractStructuredResponse,
  normalizeModelUsage,
  serializableExtra,
  deepClone,
  sameInCheckpointForm,
  updateTokenStats,
} from "./utils.js";
import { isSuccess, isFailure, success } from "./result.js";
import { z } from "zod";
import { GlobalStore } from "./state/globalStore.js";

const usage = (i: number, o: number) => ({
  inputTokens: i,
  outputTokens: o,
  totalTokens: i + o,
});
const cost = (c: number) => ({ inputCost: 0, outputCost: 0, totalCost: c });

describe("deepFreeze", () => {
  it("freezes a plain object", () => {
    const obj = deepFreeze({ a: 1, b: "hello" });
    expect(Object.isFrozen(obj)).toBe(true);
    expect(() => {
      (obj as any).a = 2;
    }).toThrow(TypeError);
  });

  it("freezes nested objects", () => {
    const obj = deepFreeze({ nested: { x: 1 } });
    expect(Object.isFrozen(obj.nested)).toBe(true);
    expect(() => {
      (obj.nested as any).x = 2;
    }).toThrow(TypeError);
  });

  it("freezes arrays", () => {
    const arr = deepFreeze([1, 2, 3]);
    expect(Object.isFrozen(arr)).toBe(true);
    expect(() => {
      (arr as any).push(4);
    }).toThrow(TypeError);
  });

  it("freezes nested arrays inside objects", () => {
    const obj = deepFreeze({ items: [1, 2] });
    expect(Object.isFrozen(obj.items)).toBe(true);
    expect(() => {
      (obj.items as any).push(3);
    }).toThrow(TypeError);
  });

  it("returns primitives as-is", () => {
    expect(deepFreeze(42)).toBe(42);
    expect(deepFreeze("hello")).toBe("hello");
    expect(deepFreeze(true)).toBe(true);
    expect(deepFreeze(null)).toBe(null);
    expect(deepFreeze(undefined)).toBe(undefined);
  });

  it("handles already-frozen objects", () => {
    const obj = Object.freeze({ a: 1 });
    expect(() => deepFreeze(obj)).not.toThrow();
    expect(Object.isFrozen(deepFreeze(obj))).toBe(true);
  });

  it("handles cyclic references without infinite recursion", () => {
    const obj: any = { a: 1 };
    obj.self = obj;
    expect(() => deepFreeze(obj)).not.toThrow();
    expect(Object.isFrozen(obj)).toBe(true);
  });

  it("freezes class instances at top level only", () => {
    const s = deepFreeze(new Set([1, 2, 3]));
    expect(Object.isFrozen(s)).toBe(true);
    // Internal state is still mutable (known limitation)
    expect(() => s.add(4)).not.toThrow();
  });

  it("does not recurse into class instance properties", () => {
    const obj = deepFreeze({ data: new Map([["a", 1]]) });
    expect(Object.isFrozen(obj)).toBe(true);
    expect(Object.isFrozen(obj.data)).toBe(true);
    // Map internal state still mutable (known limitation)
    expect(() => obj.data.set("b", 2)).not.toThrow();
  });
});

describe("updateTokenStats per-model breakdown", () => {
  it("records a new model on first call", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "opus-4.8" });
    const stats = globals.getTokenStats();
    expect(stats.models["opus-4.8"]).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalCost: 0.001,
    });
    // The aggregate totals still accumulate independently.
    expect(stats.usage.inputTokens).toBe(10);
    expect(stats.cost.totalCost).toBe(0.001);
  });

  it("accumulates repeated calls to the same model", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "opus-4.8" });
    updateTokenStats({ globals, usage: usage(2, 3), cost: cost(0.0005), model: "opus-4.8" });
    expect(globals.getTokenStats().models["opus-4.8"]).toEqual({
      inputTokens: 12,
      outputTokens: 8,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalCost: 0.0015,
    });
  });

  it("tracks multiple models separately (e.g. a subagent on a different model)", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "gpt-5-mini" });
    updateTokenStats({ globals, usage: usage(20, 10), cost: cost(0.03), model: "opus-4.8" });
    const models = globals.getTokenStats().models;
    expect(models["gpt-5-mini"]).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      totalCost: 0.001,
    });
    expect(models["opus-4.8"]).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
      totalCost: 0.03,
    });
  });

  it("does not record a model entry when no model name is supplied", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001) });
    expect(globals.getTokenStats().models).toEqual({});
    // Aggregate totals still update even without a model name.
    expect(globals.getTokenStats().usage.totalTokens).toBe(15);
  });

  it("records usage + model even when cost is undefined (free/local models)", () => {
    // A local llama-cpp model has no pricing, so the completion's `cost` is
    // undefined. The token usage must still be recorded (otherwise the agent
    // footer shows ↑0 ↓0 and no model name).
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(15, 7), cost: undefined, model: "smollm2-135m" });
    const stats = globals.getTokenStats();
    expect(stats.usage.inputTokens).toBe(15);
    expect(stats.usage.outputTokens).toBe(7);
    expect(stats.usage.totalTokens).toBe(22);
    expect(stats.models["smollm2-135m"]).toMatchObject({
      inputTokens: 15,
      outputTokens: 7,
      totalCost: 0,
    });
    expect(stats.cost.totalCost).toBe(0);
  });

  it("does not pollute the prototype when a model is named __proto__", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(1, 1), cost: cost(0.001), model: "__proto__" });
    // The object prototype is untouched (no `inputTokens` leaked onto it).
    expect(({} as Record<string, unknown>).inputTokens).toBeUndefined();
    // …and the entry is recorded as a normal own key.
    const models = globals.getTokenStats().models;
    expect(Object.prototype.hasOwnProperty.call(models, "__proto__")).toBe(true);
    expect(models["__proto__"]).toMatchObject({
      inputTokens: 1,
      outputTokens: 1,
      totalCost: 0.001,
    });
  });

  it("backfills the models slot for token-stats restored from older checkpoints", () => {
    const globals = GlobalStore.withTokenStats();
    // Simulate a checkpoint written before per-model tracking existed.
    const stats = globals.getTokenStats();
    delete stats.models;
    updateTokenStats({ globals, usage: usage(1, 1), cost: cost(0.0002), model: "opus-4.8" });
    expect(globals.getTokenStats().models["opus-4.8"]).toMatchObject({
      inputTokens: 1,
      outputTokens: 1,
      totalCost: 0.0002,
    });
  });
});

describe("updateTokenStats cache accounting", () => {
  // A prompt-cached call: a few uncached tokens, a block written to the cache,
  // a block read back from it. Providers price all three differently.
  const cachedUsage = {
    inputTokens: 2,
    outputTokens: 100,
    cachedInputTokens: 5000,
    cacheCreationInputTokens: 400,
    totalTokens: 5502,
  };
  const cachedCost = {
    inputCost: 0.000006,
    outputCost: 0.0015,
    cachedInputCost: 0.0015,
    cacheCreationInputCost: 0.0015,
    totalCost: 0.004506,
  };

  it("records cache reads and writes alongside ordinary input", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: cachedUsage, cost: cachedCost, model: "sonnet-5" });
    const stats = globals.getTokenStats();
    expect(stats.usage.cachedInputTokens).toBe(5000);
    expect(stats.usage.cacheCreationInputTokens).toBe(400);
    expect(stats.cost.cachedInputCost).toBeCloseTo(0.0015, 10);
    expect(stats.cost.cacheCreationInputCost).toBeCloseTo(0.0015, 10);
  });

  // The bug this guards: `totalCost` counted cache spend but the breakdown did
  // not, so a caller adding up the parts got a number far below the total.
  it("reports a breakdown that adds up to the total", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: cachedUsage, cost: cachedCost, model: "sonnet-5" });
    updateTokenStats({ globals, usage: cachedUsage, cost: cachedCost, model: "sonnet-5" });
    const { cost: c } = globals.getTokenStats();
    const parts = c.inputCost + c.outputCost + c.cachedInputCost + c.cacheCreationInputCost;
    expect(parts).toBeCloseTo(c.totalCost, 10);
  });

  it("counts every token class in the usage breakdown", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: cachedUsage, cost: cachedCost, model: "sonnet-5" });
    const { usage: u } = globals.getTokenStats();
    const parts = u.inputTokens + u.outputTokens + u.cachedInputTokens + u.cacheCreationInputTokens;
    expect(parts).toBe(u.totalTokens);
  });

  // Token-stats restored from a checkpoint written before these fields existed
  // have `undefined` there. `undefined += n` is NaN, which would then poison
  // every later total on the run.
  it("accumulates onto token-stats restored from older checkpoints", () => {
    const globals = GlobalStore.withTokenStats();
    const stats = globals.getTokenStats();
    delete stats.usage.cacheCreationInputTokens;
    delete stats.cost.cachedInputCost;
    delete stats.cost.cacheCreationInputCost;
    updateTokenStats({ globals, usage: cachedUsage, cost: cachedCost, model: "sonnet-5" });
    const restored = globals.getTokenStats();
    expect(restored.usage.cacheCreationInputTokens).toBe(400);
    expect(restored.cost.cachedInputCost).toBeCloseTo(0.0015, 10);
    expect(restored.cost.cacheCreationInputCost).toBeCloseTo(0.0015, 10);
  });

  it("leaves the cache fields at zero for a model that does not cache", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "gpt-5-mini" });
    const stats = globals.getTokenStats();
    expect(stats.usage.cacheCreationInputTokens).toBe(0);
    expect(stats.cost.cacheCreationInputCost).toBe(0);
    expect(stats.cost.cachedInputCost).toBe(0);
  });
});

describe("extractStructuredResponse — wrapper-key unwrapping (step 5)", () => {
  const envelope = z.object({ response: z.number() });

  it("unwraps a properties-wrapped envelope instead of returning success(undefined)", () => {
    // Regression (PR #500 review): the old heuristic returned
    // inner.data["properties"], which is undefined for this common shape.
    const r = extractStructuredResponse({ properties: { response: 42 } }, envelope);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) {
      expect(r.value).toBe(42);
    }
  });

  it("unwraps a double-wrapped response envelope", () => {
    const r = extractStructuredResponse({ response: { response: 42 } }, envelope);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) {
      expect(r.value).toBe(42);
    }
  });

  it("still fails when the wrapped value does not match the schema", () => {
    const r = extractStructuredResponse({ properties: { response: "prose" } }, envelope);
    expect(isFailure(r)).toBe(true);
  });
});

describe("extractStructuredResponse — markdown code fences (step 2)", () => {
  const schema = z.object({ path: z.string(), plan: z.array(z.string()) });
  const value = { path: "complex", plan: ["a", "b"] };

  it("extracts JSON wrapped in a ```json fence", () => {
    const fenced = "```json\n" + JSON.stringify(value) + "\n```";
    const r = extractStructuredResponse(fenced, schema);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) expect(r.value).toEqual(value);
  });

  it("extracts JSON wrapped in a bare ``` fence (no language tag)", () => {
    const fenced = "```\n" + JSON.stringify(value) + "\n```";
    const r = extractStructuredResponse(fenced, schema);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) expect(r.value).toEqual(value);
  });

  it("still parses an un-fenced JSON string (regression)", () => {
    const r = extractStructuredResponse(JSON.stringify(value), schema);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) expect(r.value).toEqual(value);
  });

  it("fails on a fenced blob that is not valid JSON", () => {
    const r = extractStructuredResponse("```json\nnot json\n```", schema);
    expect(isFailure(r)).toBe(true);
  });

  it("extracts a fenced block with prose AFTER it (real Sonnet triage shape)", () => {
    const s =
      "```json\n" +
      JSON.stringify(value) +
      "\n```\n\nThis is complex because it needs decomposition.";
    const r = extractStructuredResponse(s, schema);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) expect(r.value).toEqual(value);
  });

  it("extracts a fenced block with prose BEFORE it", () => {
    const s = "Here's the classification:\n```json\n" + JSON.stringify(value) + "\n```";
    const r = extractStructuredResponse(s, schema);
    expect(isSuccess(r)).toBe(true);
    if (isSuccess(r)) expect(r.value).toEqual(value);
  });
});

describe("extractStructuredResponse — envelope as JSON text (step 1.2)", () => {
  const answer = "All three keep sessions running.\n\n| a | b |\n|---|---|";
  const envelopeText = JSON.stringify({ response: answer });

  it("unwraps the envelope's text for an `any` schema", () => {
    const r = extractStructuredResponse(envelopeText, z.object({ response: z.any() }));
    expect(r).toEqual(success(answer));
  });

  it("unwraps the envelope's text for a `string` schema", () => {
    const r = extractStructuredResponse(envelopeText, z.object({ response: z.string() }));
    expect(r).toEqual(success(answer));
  });

  it("unwraps an envelope inside one code fence", () => {
    const fenced = "```json\n" + envelopeText + "\n```";
    const r = extractStructuredResponse(fenced, z.object({ response: z.string() }));
    expect(r).toEqual(success(answer));
  });

  it("unwraps an envelope that has extra keys beside `response`", () => {
    const text = JSON.stringify({ response: "hi", reasoning: "short question" });
    const r = extractStructuredResponse(text, z.object({ response: z.string() }));
    expect(r).toEqual(success("hi"));
  });

  it("returns the parsed object when the schema is not the envelope", () => {
    const text = JSON.stringify({ response: 1, name: "tmux" });
    const r = extractStructuredResponse(text, z.object({ name: z.string() }));
    expect(r).toEqual(success({ name: "tmux" }));
  });

  it("keeps prose that quotes an envelope", () => {
    const prose = "The model replied:\n```json\n" + envelopeText + "\n```\nwhich is wrong.";
    const r = extractStructuredResponse(prose, z.object({ response: z.string() }));
    expect(r).toEqual(success(prose));
  });

  it("keeps a JSON string with no envelope for a `string` schema", () => {
    const json = JSON.stringify({ name: "tmux" });
    const r = extractStructuredResponse(json, z.object({ response: z.string() }));
    expect(r).toEqual(success(json));
  });

  it("keeps plain prose", () => {
    const r = extractStructuredResponse(answer, z.object({ response: z.string() }));
    expect(r).toEqual(success(answer));
  });
});

describe("normalizeModelUsage", () => {
  it("carries cache reads and writes through to the per-model view", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({
      globals,
      usage: {
        inputTokens: 2,
        outputTokens: 100,
        cachedInputTokens: 5000,
        cacheCreationInputTokens: 400,
        totalTokens: 5502,
      },
      cost: { inputCost: 0, outputCost: 0, totalCost: 0.004506 },
      model: "sonnet-5",
    });
    const [row] = normalizeModelUsage(globals.getTokenStats().models);
    expect(row).toEqual({
      model: "sonnet-5",
      inputTokens: 2,
      outputTokens: 100,
      cachedInputTokens: 5000,
      cacheCreationInputTokens: 400,
      cost: 0.004506,
    });
  });

  // Entries written before the cache fields existed have no key for them; the
  // per-model view must read zero rather than undefined, or the `/cost`
  // totals that add these up become NaN.
  it("reads zero for a per-model entry missing the cache fields", () => {
    const [row] = normalizeModelUsage({
      "opus-4.8": { inputTokens: 10, outputTokens: 5, totalCost: 0.02 },
    });
    expect(row.cachedInputTokens).toBe(0);
    expect(row.cacheCreationInputTokens).toBe(0);
  });
});

describe("token-stats counters: missing vs malformed", () => {
  // A missing counter is ordinary — an older checkpoint, or a provider that
  // does not cache — so it reads as zero without comment. A malformed one is
  // a bug, and has to be audible or it hides behind a plausible total.
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("reads a missing counter as zero, silently", () => {
    const globals = GlobalStore.withTokenStats();
    delete globals.getTokenStats().usage.cacheCreationInputTokens;
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "opus-4.8" });
    expect(globals.getTokenStats().usage.cacheCreationInputTokens).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not warn about a provider that omits cache counts entirely", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "gpt-5-mini" });
    expect(warn).not.toHaveBeenCalled();
  });

  // `tokenStats.cost` holds `currency: "USD"` next to its counters, so the
  // object being accumulated into is not uniformly numeric. Adding must never
  // touch a non-counter slot.
  it("leaves the currency field alone", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "opus-4.8" });
    expect(globals.getTokenStats().cost.currency).toBe("USD");
    expect(warn).not.toHaveBeenCalled();
  });

  // NaN is the signature of an earlier `undefined + n`. Left alone it spreads
  // to every total it touches, so it recovers to zero — and says why.
  it("recovers from a NaN counter and warns", () => {
    const globals = GlobalStore.withTokenStats();
    globals.getTokenStats().usage.inputTokens = NaN;
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "opus-4.8" });
    expect(globals.getTokenStats().usage.inputTokens).toBe(10);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("inputTokens");
  });

  it("restarts a counter holding a string, and warns instead of concatenating", () => {
    const globals = GlobalStore.withTokenStats();
    globals.getTokenStats().usage.outputTokens = "12" as unknown as number;
    updateTokenStats({ globals, usage: usage(10, 5), cost: cost(0.001), model: "opus-4.8" });
    // 5, not "125".
    expect(globals.getTokenStats().usage.outputTokens).toBe(5);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // The incoming side matters too: nothing validates a provider's usage
  // payload at runtime, so a string there would otherwise be counted silently.
  it("warns when a provider supplies a non-numeric usage value", () => {
    const globals = GlobalStore.withTokenStats();
    updateTokenStats({
      globals,
      usage: { inputTokens: "900" as unknown as number, outputTokens: 5, totalTokens: 905 },
      cost: cost(0.001),
      model: "opus-4.8",
    });
    expect(globals.getTokenStats().usage.inputTokens).toBe(0);
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0][0])).toContain("incoming");
  });

  it("warns when a per-model entry holds a malformed counter", () => {
    normalizeModelUsage({ "opus-4.8": { inputTokens: {}, outputTokens: 5, totalCost: 0.02 } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("models.opus-4.8.inputTokens");
  });
});

describe("serializableExtra", () => {
  const anything = z.object({ details: z.array(z.unknown()) });

  it("drops a value JSON cannot encode, even when the schema accepts it", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const dropped: unknown[] = [];
    expect(
      serializableExtra({ details: [circular] }, anything, (e) => dropped.push(e)),
    ).toBeUndefined();
    expect(serializableExtra({ details: [10n] }, anything, (e) => dropped.push(e))).toBeUndefined();
    expect(dropped).toHaveLength(2);
  });

  it("keeps a copy that later changes to the original do not reach", () => {
    const original = { details: [{ text: "a" }] };
    const kept = serializableExtra(original, anything);
    (original.details[0] as { text: string }).text = "changed";
    expect(kept).toEqual({ details: [{ text: "a" }] });
  });
});

describe("buildReplyMessage", () => {
  const build = (completion: Partial<PromptResult>) =>
    buildReplyMessage({ output: "It is 26.", toolCalls: [], ...completion }, [], "error", {
      log: () => undefined,
    });

  it("keeps the notes a model wrote before its answer, through a checkpoint", () => {
    const reply = build({ commentary: ["Looking it up."], phase: "final_answer" });
    const restored = AssistantMessage.fromJSON(JSON.parse(JSON.stringify(reply)));
    expect(restored.content).toBe("It is 26.");
    expect(restored.commentary).toEqual(["Looking it up."]);
    expect(restored.phase).toBe("final_answer");
  });

  it("drops notes and a label it could not restore", () => {
    const reply = build({ commentary: [1], phase: "draft" } as any);
    expect(reply.commentary).toBeUndefined();
    expect(reply.phase).toBeUndefined();
  });
});

describe("sameInCheckpointForm", () => {
  it("says two separate objects with the same contents are equal", () => {
    expect(sameInCheckpointForm({ name: "a", log: ["x"] }, { name: "a", log: ["x"] })).toBe(true);
  });

  it("says a Date and its copy from a checkpoint are equal", () => {
    const when = { at: new Date("2026-01-02T03:04:05Z") };
    expect(sameInCheckpointForm(when, deepClone(when))).toBe(true);
  });

  it("says objects with different contents are not equal", () => {
    expect(sameInCheckpointForm({ log: ["x"] }, { log: ["x", "y"] })).toBe(false);
  });

  // The comparison is on the JSON text. Both sides of a real comparison
  // come from the same checkpoint, so their keys are in the same order.
  it("says the same keys in a different order are not equal", () => {
    expect(sameInCheckpointForm({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
  });
});
