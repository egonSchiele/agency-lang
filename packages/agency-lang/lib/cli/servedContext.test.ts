import { describe, it, expect } from "vitest";
import { FIT_FLOOR_MIB } from "./llamaServer.js";
import {
  catalogContextWindowOf,
  learnLlamaContext,
  llamaFitTarget,
  type LearnedContexts,
} from "./servedContext.js";

describe("catalogContextWindowOf", () => {
  it("finds the catalog's window by name or by the URI it resolves to", () => {
    expect(catalogContextWindowOf("qwen3-0.6b-mlx")).toBe(32768);
    expect(catalogContextWindowOf("mlx:mlx-community/Qwen3-0.6B-4bit")).toBe(32768);
  });

  it("is null for a model Agency knows nothing of", () => {
    expect(catalogContextWindowOf("mlx:org/unknown-model")).toBeNull();
    expect(catalogContextWindowOf("not a model")).toBeNull();
  });
});

describe("learnLlamaContext", () => {
  const props = (status: number, nCtx?: number) =>
    (async () =>
      new Response(JSON.stringify({ default_generation_settings: { n_ctx: nCtx } }), {
        status,
      })) as unknown as typeof fetch;

  it("keeps and logs the context a load chose, and forgets it when a load does not say", async () => {
    const learned: LearnedContexts = {};
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    await learnLlamaContext({
      model: "m",
      port: 1,
      learned,
      deps: { fetch: props(200, 8192), log },
    });
    expect(learned).toEqual({ m: 8192 });
    expect(lines).toEqual(["  m: 8,192 tokens of context"]);
    await learnLlamaContext({ model: "m", port: 1, learned, deps: { fetch: props(500), log } });
    expect(learned).toEqual({});
  });
});

describe("llamaFitTarget", () => {
  const GIB = 1024 ** 3;
  const deps = { availableMemory: async () => ({ available: 40 * GIB, total: 64 * GIB }) };

  it("gives the floor when llama-server is missing", async () => {
    const target = await llamaFitTarget({
      llamaServer: () => ({ missing: "no llama-server" }),
      keepBytes: 0,
      deps,
    });
    expect(target).toBe(FIT_FLOOR_MIB);
  });

  // The margin from available memory applies where the GPU shares it.
  it.skipIf(process.platform !== "darwin")(
    "keeps room for the config's models not loaded yet",
    async () => {
      const llamaServer = () => ({ path: "/opt/llama-server", deviceFreeMiB: 48 * 1024 });
      const alone = await llamaFitTarget({ llamaServer, keepBytes: 0, deps });
      const withAnother = await llamaFitTarget({ llamaServer, keepBytes: 6 * GIB, deps });
      // 40 GiB available, less a 2 GiB reserve, leaves 38 GiB of a 48 GiB device.
      expect(alone).toBe(10 * 1024);
      expect(withAnother).toBe(16 * 1024);
    },
  );
});
