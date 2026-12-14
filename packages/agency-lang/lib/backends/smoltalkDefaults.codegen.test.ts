import { describe, it, expect } from "vitest";
import { parseAgency } from "../parser.js";
import { TypeScriptBuilder } from "./typescriptBuilder.js";
import { TypescriptPreprocessor } from "@/preprocessors/typescriptPreprocessor.js";
import { buildCompilationUnit } from "@/compilationUnit.js";
import { printTs } from "../ir/prettyPrint.js";
import type { AgencyConfig } from "@/config/config.js";
import { PROVIDER_KEY_VARIABLES } from "@/runtime/llmClient.js";

// Codegen wiring: API keys are emitted into smoltalkDefaults under a nested
// `apiKey` map (and base URLs under `baseUrl`), each falling back to its
// conventional env var when not set in agency.json. These tests guard the
// shape of that generated block for the built-in and hosted providers.
function generate(source: string, config?: Partial<AgencyConfig>): string {
  const parseResult = parseAgency(source, {}, false);
  if (!parseResult.success) {
    throw new Error(`Failed to parse: ${parseResult.message}`);
  }
  const info = buildCompilationUnit(parseResult.result);
  const preprocessor = new TypescriptPreprocessor(parseResult.result, {}, info);
  const pre = preprocessor.preprocess();
  const builder = new TypeScriptBuilder(config as AgencyConfig, info, "test.agency");
  return printTs(builder.build(pre));
}

const PROGRAM = "node main() {\n  const x = 1\n}\n";

describe("smoltalkDefaults codegen", () => {
  it("bakes a llama.cpp draft model inside a metadata object, where the plugin reads it", () => {
    const out = generate("node main() { return null }", {
      client: { llamaCpp: { draftModel: "/m/small.gguf" } },
    });
    expect(out).toMatch(/metadata:\s*\{\s*llamaCppDraftModel:\s*"\/m\/small\.gguf"/);
  });

  it("bakes a llama.cpp chat wrapper next to the draft, and no metadata without either", () => {
    const out = generate("node main() { return null }", {
      client: { llamaCpp: { chatWrapper: "qwen" } },
    });
    expect(out).toMatch(/metadata:\s*\{\s*llamaCppChatWrapper:\s*"qwen"/);
    expect(generate("node main() { return null }", { client: {} })).not.toMatch(
      /metadata:\s*\{\s*llamaCpp/,
    );
  });

  it("bakes client.openRouter when set", () => {
    const out = generate(PROGRAM, {
      client: { openRouter: { provider: { ignore: ["open-inference"] } } },
    });
    expect(out).toMatch(
      /openRouter:\s*\{\s*"?provider"?:\s*\{\s*"?ignore"?:\s*\["open-inference"\]/,
    );
  });

  it("omits openRouter when unset", () => {
    expect(generate(PROGRAM, {})).not.toMatch(/openRouter:\s*\{\s*"?provider/);
  });

  it("emits a nested apiKey map with env fallbacks by default", () => {
    const out = generate(PROGRAM);
    expect(out).toContain("apiKey");
    expect(out).toContain("OPENAI_API_KEY");
    expect(out).toContain("GEMINI_API_KEY");
    expect(out).toContain("ANTHROPIC_API_KEY");
    // the old flat field names must be gone
    expect(out).not.toContain("openAiApiKey");
    expect(out).not.toContain("anthropicApiKey");
  });

  it("bakes a literal client.apiKey.anthropic when configured", () => {
    const out = generate(PROGRAM, { client: { apiKey: { anthropic: "sk-ant-test" } } });
    expect(out).toContain("sk-ant-test");
  });

  it("emits a slot for every provider in PROVIDER_KEY_VARIABLES, and no other", () => {
    // The header and the runtime's withHostKeys read the same table, so a
    // provider added to one is read by the other.
    const out = generate(PROGRAM);
    for (const [slot, variable] of Object.entries(PROVIDER_KEY_VARIABLES)) {
      expect(out).toMatch(new RegExp(`${slot}: __host\\.settings\\.read\\("${variable}"\\)`));
    }
    expect(out).not.toMatch(/ollama: __host/);
  });

  it("emits a baseUrl map with litellm/openai-compat env fallbacks", () => {
    const out = generate(PROGRAM);
    expect(out).toContain("baseUrl");
    expect(out).toContain("LITELLM_BASE_URL");
    expect(out).toContain("OPENAI_COMPAT_BASE_URL");
  });

  it("bakes a configured openRouter base URL override", () => {
    const out = generate(PROGRAM, { client: { baseUrl: { openRouter: "https://proxy.test/v1" } } });
    expect(out).toContain("https://proxy.test/v1");
  });

  it("bakes a configured mlx base URL, and omits it otherwise", () => {
    const out = generate(PROGRAM, { client: { baseUrl: { mlx: "http://127.0.0.1:9090/v1" } } });
    expect(out).toContain("http://127.0.0.1:9090/v1");
    expect(generate(PROGRAM)).not.toMatch(/\bmlx:/);
  });

  it("bakes the built-in provider with the built-in model when nothing is configured", () => {
    const out = generate(PROGRAM);
    expect(out).toMatch(/model:\s*"gpt-6\.1-terra"/);
    expect(out).toMatch(/provider:\s*"openai-responses"/);
  });

  it("omits provider when the user names a model but no provider: smoltalk infers it", () => {
    const out = generate(PROGRAM, { client: { defaultModel: "claude-opus-4-8" } });
    // anchor to a baked `provider: "<literal>"` pair, not the bare token —
    // `provider` appears elsewhere in generated output (metadata, embed calls).
    expect(out).not.toMatch(/provider:\s*"/);
  });

  it("bakes provider when defaultProvider is set", () => {
    const out = generate(PROGRAM, { client: { defaultProvider: "openrouter" } });
    expect(out).toMatch(/provider:\s*"openrouter"/);
  });

  it("bakes client.defaultModel into the generated client config", () => {
    const out = generate(PROGRAM, { client: { defaultModel: "claude-opus-4-8" } });
    expect(out).toMatch(/model:\s*"claude-opus-4-8"/);
  });
});
