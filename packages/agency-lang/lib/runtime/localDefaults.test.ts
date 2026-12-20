import { describe, it, expect } from "vitest";
import {
  withLocalDefaults,
  mlxThinkingAttributes,
  localProviderOf,
  mergeFields,
} from "./localDefaults.js";

describe("localProviderOf", () => {
  it("knows the two local providers by name, and a .gguf path with no provider as llama.cpp", () => {
    expect(localProviderOf({ provider: "mlx" })).toBe("mlx");
    expect(localProviderOf({ provider: "llama-cpp" })).toBe("llama-cpp");
    expect(localProviderOf({ model: "/models/x.gguf" })).toBe("llama-cpp");
    expect(localProviderOf({ model: "/models/x.gguf", provider: "openai" })).toBeUndefined();
    expect(localProviderOf({ model: "gpt-x" })).toBeUndefined();
  });
});

describe("withLocalDefaults", () => {
  it("gives a local model the local temperature when the call names none", () => {
    expect(withLocalDefaults({ provider: "llama-cpp", model: "m" })).toEqual({
      provider: "llama-cpp",
      model: "m",
      temperature: 0.7,
      metadata: undefined,
    });
    expect(withLocalDefaults({ model: "/models/m.gguf" }).temperature).toBe(0.7);
  });

  it("keeps a temperature the call names", () => {
    expect(withLocalDefaults({ provider: "llama-cpp", temperature: 0 }).temperature).toBe(0);
  });

  it("sends the MLX server its sampling in the request body, since the client sends none", () => {
    expect(withLocalDefaults({ provider: "mlx", model: "m" })).toEqual({
      provider: "mlx",
      model: "m",
      temperature: 0.7,
      rawAttributes: { temperature: 0.7, top_p: 0.95 },
    });
    expect(withLocalDefaults({ provider: "mlx", temperature: 0.2 }).rawAttributes).toEqual({
      temperature: 0.2,
      top_p: 0.95,
    });
    expect(
      withLocalDefaults({ provider: "mlx", rawAttributes: { top_p: 0.5, top_k: 20 } })
        .rawAttributes,
    ).toEqual({ top_p: 0.5, top_k: 20, temperature: 0.7 });
  });

  it("leaves a hosted provider's config alone", () => {
    const config = { provider: "anthropic", model: "m", thinking: { enabled: false } };
    expect(withLocalDefaults(config)).toBe(config);
    expect(withLocalDefaults({ model: "gpt-x" })).toEqual({ model: "gpt-x" });
  });

  it("turns the thinking option into the MLX server's request fields", () => {
    expect(
      withLocalDefaults({ provider: "mlx", thinking: { enabled: false } }).rawAttributes,
    ).toEqual({
      temperature: 0.7,
      top_p: 0.95,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(
      withLocalDefaults({ provider: "mlx", thinking: { enabled: true, budgetTokens: 2048 } })
        .rawAttributes,
    ).toEqual({
      temperature: 0.7,
      top_p: 0.95,
      chat_template_kwargs: { enable_thinking: true },
      reasoning_budget: 2048,
    });
  });

  it("turns a reasoning effort into the effort's budget, and tells a Harmony template the effort", () => {
    expect(withLocalDefaults({ provider: "mlx", reasoningEffort: "low" }).rawAttributes).toEqual({
      temperature: 0.7,
      top_p: 0.95,
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" },
      reasoning_budget: 2048,
    });
    expect(
      withLocalDefaults({ provider: "mlx", reasoningEffort: "high" }).rawAttributes
        ?.reasoning_budget,
    ).toBe(16384);
  });

  it("lets an explicit budget win over an effort, and thinking off win over both", () => {
    expect(
      withLocalDefaults({
        provider: "mlx",
        reasoningEffort: "high",
        thinking: { enabled: true, budgetTokens: 100 },
      }).rawAttributes?.reasoning_budget,
    ).toBe(100);
    expect(
      withLocalDefaults({ provider: "mlx", reasoningEffort: "high", thinking: { enabled: false } })
        .rawAttributes?.chat_template_kwargs,
    ).toEqual({ enable_thinking: false, reasoning_effort: "high" });
  });

  it.each([
    ["minimal", "low", 2048],
    ["low", "low", 2048],
    ["medium", "medium", 8192],
    ["high", "high", 16384],
    ["xhigh", "high", 16384],
    ["max", "high", 16384],
  ] as const)("treats the effort %s as %s on both backends", (asked, sent, budget) => {
    const mlx = withLocalDefaults({ provider: "mlx", reasoningEffort: asked });
    expect(mlx.reasoningEffort).toBe(sent);
    expect(mlx.rawAttributes).toMatchObject({
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: sent },
      reasoning_budget: budget,
    });
    const llamaCpp = withLocalDefaults({ provider: "llama-cpp", reasoningEffort: asked });
    expect(llamaCpp.reasoningEffort).toBe(sent);
    expect(llamaCpp.thinking).toBeUndefined();
  });

  it("turns thinking off for the effort none, and asks gpt-oss for its lowest", () => {
    const mlx = withLocalDefaults({ provider: "mlx", reasoningEffort: "none" });
    expect(mlx.rawAttributes?.chat_template_kwargs).toEqual({
      enable_thinking: false,
      reasoning_effort: "low",
    });
    expect(mlx.rawAttributes?.reasoning_budget).toBeUndefined();
    const llamaCpp = withLocalDefaults({ provider: "llama-cpp", reasoningEffort: "none" });
    expect(llamaCpp.thinking).toEqual({ enabled: false });
    expect(llamaCpp.reasoningEffort).toBe("low");
  });

  it("keeps thinking on when the call turns it on itself beside the effort none", () => {
    const both = { reasoningEffort: "none", thinking: { enabled: true } } as const;
    const mlx = withLocalDefaults({ provider: "mlx", ...both });
    expect(mlx.rawAttributes?.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(mlx.rawAttributes?.reasoning_budget).toBeUndefined();
    const llamaCpp = withLocalDefaults({ provider: "llama-cpp", ...both });
    expect(llamaCpp.thinking).toEqual({ enabled: true });
    expect(llamaCpp.reasoningEffort).toBeUndefined();
  });

  it("leaves a hosted model's effort alone", () => {
    const hosted = {
      provider: "anthropic",
      model: "claude-opus-5-5",
      reasoningEffort: "max",
    } as const;
    expect(withLocalDefaults(hosted)).toEqual(hosted);
  });

  it("does not translate thinking for llama.cpp, which reads the option itself", () => {
    expect(
      withLocalDefaults({ provider: "llama-cpp", thinking: { enabled: false } }).rawAttributes,
    ).toBeUndefined();
  });

  it("runs a drafted llama.cpp model greedy unless the call names a temperature", () => {
    const metadata = { llamaCppDraftModel: "/m/small.gguf" };
    expect(
      withLocalDefaults({ provider: "llama-cpp", model: "/m/big.gguf", metadata }, "/m/big.gguf")
        .temperature,
    ).toBe(0);
    expect(
      withLocalDefaults(
        { provider: "llama-cpp", model: "/m/big.gguf", metadata, temperature: 0.5 },
        "/m/big.gguf",
      ).temperature,
    ).toBe(0.5);
  });

  it("samples a catalog model the way its card asks, on both backends", () => {
    // Qwen3.5's card: temperature 1.0, top-p 0.95, top-k 20.
    expect(withLocalDefaults({ provider: "mlx", model: "mlx-community/Qwen3.5-9B-4bit" })).toEqual({
      provider: "mlx",
      model: "mlx-community/Qwen3.5-9B-4bit",
      temperature: 1.0,
      rawAttributes: { temperature: 1.0, top_p: 0.95, top_k: 20 },
    });
    expect(withLocalDefaults({ model: "/models/hf_unsloth_Qwen3.5-2B.Q4_K_M.gguf" })).toEqual({
      model: "/models/hf_unsloth_Qwen3.5-2B.Q4_K_M.gguf",
      temperature: 1.0,
      metadata: undefined,
      rawAttributes: { topP: 0.95, topK: 20 },
    });
    // Mistral Small's card names a temperature and no cut-offs.
    expect(
      withLocalDefaults({
        model: "/models/hf_unsloth_Mistral-Small-3.2-24B-Instruct-2503.Q4_K_M.gguf",
      }).rawAttributes,
    ).toBeUndefined();
  });

  it("lets the call's own sampling win over the card's", () => {
    expect(
      withLocalDefaults({
        provider: "mlx",
        model: "mlx-community/Qwen3.5-9B-4bit",
        temperature: 0.2,
        rawAttributes: { top_k: 5 },
      }).rawAttributes,
    ).toEqual({ top_k: 5, temperature: 0.2, top_p: 0.95 });
    expect(
      withLocalDefaults({
        model: "/models/hf_unsloth_Qwen3.5-2B.Q4_K_M.gguf",
        rawAttributes: { topK: 5 },
      }).rawAttributes,
    ).toEqual({ topK: 5, topP: 0.95 });
  });

  it("keeps a drafted catalog model greedy", () => {
    expect(
      withLocalDefaults({
        model: "/models/hf_unsloth_Qwen3.5-9B.Q4_K_M.gguf",
        metadata: { llamaCppDraftModel: "/models/hf_unsloth_Qwen3.5-0.8B.Q4_K_M.gguf" },
      }).temperature,
    ).toBe(0);
  });

  it("sends the MLX server a call's reply limits, and keeps them from everyone else", () => {
    expect(
      withLocalDefaults({
        provider: "mlx",
        replyLimits: { hedgeLimit: 30, repeatLimit: 0, limitAnswers: true },
      }),
    ).toEqual({
      provider: "mlx",
      temperature: 0.7,
      rawAttributes: {
        temperature: 0.7,
        top_p: 0.95,
        hedge_limit: 30,
        repeat_limit: 0,
        limit_answers: true,
      },
    });
    expect(
      withLocalDefaults({ provider: "mlx", replyLimits: { repeatLimit: 0 } }).rawAttributes,
    ).toEqual({ temperature: 0.7, top_p: 0.95, repeat_limit: 0 });
    expect(withLocalDefaults({ provider: "llama-cpp", replyLimits: { repeatLimit: 0 } })).toEqual({
      provider: "llama-cpp",
      temperature: 0.7,
      metadata: undefined,
    });
    expect(withLocalDefaults({ provider: "anthropic", replyLimits: { repeatLimit: 0 } })).toEqual({
      provider: "anthropic",
    });
    // An Agency call's absent option arrives as null, which means the same
    // as leaving it out.
    expect(withLocalDefaults({ provider: "mlx", replyLimits: null }).rawAttributes).toEqual({
      temperature: 0.7,
      top_p: 0.95,
    });
    expect(withLocalDefaults({ provider: "anthropic", replyLimits: null })).toEqual({
      provider: "anthropic",
    });
  });

  it("drops a chat wrapper, like a draft, from a call that names another model than the run's", () => {
    const metadata = { llamaCppChatWrapper: "qwen", llamaCppContextSize: 8192 };
    expect(
      withLocalDefaults({ provider: "llama-cpp", model: "/m/big.gguf", metadata }, "/m/big.gguf")
        .metadata,
    ).toEqual(metadata);
    expect(
      withLocalDefaults({ provider: "llama-cpp", model: "/m/other.gguf", metadata }, "/m/big.gguf")
        .metadata,
    ).toEqual({ llamaCppContextSize: 8192 });
  });

  it("drops a draft model from a call that names another model than the run's", () => {
    const metadata = { llamaCppDraftModel: "/m/small.gguf", llamaCppContextSize: 8192 };
    const forTheRunsModel = withLocalDefaults(
      { provider: "llama-cpp", model: "/m/big.gguf", metadata },
      "/m/big.gguf",
    );
    expect(forTheRunsModel.metadata).toEqual(metadata);
    const forAnother = withLocalDefaults(
      { provider: "llama-cpp", model: "/m/other.gguf", metadata },
      "/m/big.gguf",
    );
    expect(forAnother.metadata).toEqual({ llamaCppContextSize: 8192 });
  });
});

describe("mergeFields", () => {
  it("combines a branch default and a call field by field, the call winning", () => {
    expect(mergeFields({ hedgeLimit: 30 }, { repeatLimit: 0 })).toEqual({
      hedgeLimit: 30,
      repeatLimit: 0,
    });
    expect(mergeFields({ hedgeLimit: 30, limitAnswers: true }, { hedgeLimit: 5 })).toEqual({
      hedgeLimit: 5,
      limitAnswers: true,
    });
    expect(mergeFields({ hedgeLimit: 30 }, { hedgeLimit: undefined })).toEqual({
      hedgeLimit: 30,
    });
  });

  it("treats a null field as not set, since an Agency record's optional fields arrive as null", () => {
    expect(mergeFields({ hedgeLimit: 30, repeatLimit: 2 }, { hedgeLimit: null as any })).toEqual({
      hedgeLimit: 30,
      repeatLimit: 2,
    });
  });

  it("is whichever side exists when only one does, with null counting as absent", () => {
    expect(mergeFields(undefined, { repeatLimit: 0 })).toEqual({ repeatLimit: 0 });
    expect(mergeFields({ repeatLimit: 0 }, undefined)).toEqual({ repeatLimit: 0 });
    expect(mergeFields({ repeatLimit: 0 }, null)).toEqual({ repeatLimit: 0 });
    expect(mergeFields(null, { repeatLimit: 0 })).toEqual({ repeatLimit: 0 });
    expect(mergeFields(undefined, undefined)).toBeUndefined();
    expect(mergeFields(null, null)).toBeUndefined();
  });
});

describe("mlxThinkingAttributes", () => {
  it("keeps other raw attributes and template arguments", () => {
    expect(
      mlxThinkingAttributes({ enabled: false }, undefined, {
        top_k: 5,
        chat_template_kwargs: { add_generation_prompt: true },
      }),
    ).toEqual({
      top_k: 5,
      chat_template_kwargs: { add_generation_prompt: true, enable_thinking: false },
    });
  });
});
