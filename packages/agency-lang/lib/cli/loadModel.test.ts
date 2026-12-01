import { describe, it, expect, beforeEach } from "vitest";
import { createLoader, type ServedAs } from "./loadModel.js";
import { createModelPool, PoolRefusal, type ModelPlan, type ModelPool } from "./modelPool.js";
import type { ServedModel } from "../local/serveConfig.js";
import type { Child } from "./localServe.js";

const GIB = 1024 ** 3;

function exitsWhenKilled(): Child {
  const listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
  return {
    on: (_event, listener) => listeners.push(listener),
    kill: () => listeners.forEach((listener) => listener(null, "SIGTERM")),
  };
}

/** The plan and how-served record a real planner would make, from the
 *  entry alone: every model is a chat model on mlx_lm unless `vlm` says
 *  mlx-vlm, and a model named "bad" is one `serve` refuses. */
function planEntry(entry: ServedModel): { plan: ModelPlan; servedAs: ServedAs } {
  if (entry.model === "bad") {
    throw new Error("bad is not downloaded.");
  }
  return {
    plan: {
      model: entry.model,
      upstreamModel: `/models/${entry.model}`,
      label: `the server for ${entry.model}`,
      kind: entry.kind ?? "chat",
      rules: null,
      lazy: entry.lazy === true,
      needBytes: entry.model === "huge" ? 1000 * GIB : GIB,
      stopsOnClose: () => true,
    },
    servedAs: {
      entry,
      kind: entry.kind ?? "chat",
      backend: "mlx",
      runtime: entry.vlm === true ? "mlx-vlm" : "mlx-lm",
    },
  };
}

describe("createLoader", () => {
  let spawned: string[];
  let failNext: string | null;
  let missingRuntime: string | null;
  let pool: ModelPool;
  let servedAs: Record<string, ServedAs>;
  let load: (entry: ServedModel) => Promise<string>;

  beforeEach(async () => {
    spawned = [];
    failNext = null;
    missingRuntime = null;
    pool = createModelPool([planEntry({ model: "a", reasoningBudget: 100 }).plan], {
      now: Date.now,
      spawn: async (plan) => {
        spawned.push(plan.model);
        return { child: exitsWhenKilled(), port: 9000 + spawned.length };
      },
      waitReady: async (plan) => {
        if (plan.model === failNext) {
          throw new Error(`${plan.model} has no weights`);
        }
      },
      availableMemory: async () => ({ available: 10 * GIB, total: 10 * GIB }),
      allowOvercommit: false,
      log: () => {},
      wait: async () => {},
    });
    await pool.load("a");
    spawned = [];
    servedAs = { a: planEntry({ model: "a", reasoningBudget: 100 }).servedAs };
    load = createLoader({
      pool,
      plan: planEntry,
      checkRuntime: () => missingRuntime,
      servedAs,
    });
  });

  it("adds and loads a new model, answering its served name", async () => {
    expect(await load({ model: "b" })).toBe("b");
    expect(pool.models()).toEqual(["a", "b"]);
    expect(pool.status().find((row) => row.model === "b")?.state).toBe("ready");
  });

  it("answers at once for a ready model", async () => {
    expect(await load({ model: "a" })).toBe("a");
    expect(spawned).toEqual([]);
  });

  it("adds a new model once for two loads", async () => {
    const [first, second] = await Promise.all([load({ model: "b" }), load({ model: "b" })]);
    expect([first, second]).toEqual(["b", "b"]);
    expect(spawned).toEqual(["b"]);
  });

  it("leaves a model unlisted when its first load fails", async () => {
    failNext = "b";
    await expect(load({ model: "b" })).rejects.toThrow("b has no weights");
    expect(pool.models()).toEqual(["a"]);
    expect(servedAs.b).toBeUndefined();
  });

  it("refuses with not-enough-memory and leaves the model unlisted", async () => {
    await expect(load({ model: "huge", lazy: true })).rejects.toMatchObject({
      reason: "not-enough-memory",
    });
    expect(pool.models()).toEqual(["a"]);
  });

  it("loads a model named alone that is served with a reasoning budget", async () => {
    expect(await load({ model: "a" })).toBe("a");
  });

  it("matches kind chat against a chat model whose entry left kind out", async () => {
    expect(await load({ model: "a", kind: "chat" })).toBe("a");
  });

  it("refuses vlm on a model served on mlx_lm, and another reasoning budget", async () => {
    await expect(load({ model: "a", vlm: true })).rejects.toMatchObject({ reason: "conflict" });
    await expect(load({ model: "a", reasoningBudget: 5 })).rejects.toMatchObject({
      reason: "conflict",
    });
  });

  it("refuses a model serve refuses, as invalid", async () => {
    await expect(load({ model: "bad" })).rejects.toMatchObject({ reason: "invalid" });
    expect(pool.models()).toEqual(["a"]);
  });

  it("refuses with the runtime's message when its program is missing, and keeps serving", async () => {
    missingRuntime = "Install mlx_lm into the Python.";
    const refusal = load({ model: "b" });
    await expect(refusal).rejects.toBeInstanceOf(PoolRefusal);
    await expect(refusal).rejects.toThrow("Install mlx_lm into the Python.");
    expect(pool.models()).toEqual(["a"]);
    expect(spawned).toEqual([]);
    expect(await load({ model: "a" })).toBe("a");
  });

  it("honours lazy from the entry, so the handle may pin a model", async () => {
    await load({ model: "b" });
    await load({ model: "c", lazy: true });
    expect(pool.plan("b")?.lazy).toBe(false);
    expect(pool.plan("c")?.lazy).toBe(true);
  });
});
