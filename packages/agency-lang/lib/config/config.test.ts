import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AgencyConfig } from "./config.js";
import { loadConfigSafe } from "./target.js";
import {
  AgencyConfigSchema,
  applyCliFlags,
  CONFIG_OVERRIDES_ENV,
  defaultRoute,
  readConfigOverrides,
  redactConfigSecrets,
  SECRET_CONFIG_PATHS,
  serializeConfigOverrides,
  validateConfig,
} from "./config.js";
import { CONFIG_MERGE_RULES } from "./merge.js";
import { schemaAtConfigPath } from "./paths.js";

describe("AgencyConfigSchema", () => {
  it("should accept an empty config", () => {
    const result = AgencyConfigSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("should accept a config with existing fields", () => {
    const result = AgencyConfigSchema.safeParse({
      verbose: true,
      outDir: "dist",
      maxToolCallRounds: 5,
    });
    expect(result.success).toBe(true);
  });

  it("keeps the typesafe key and base URL, so a decision model can be configured", () => {
    const result = AgencyConfigSchema.safeParse({
      client: {
        apiKey: { typesafe: "k" },
        baseUrl: { typesafe: "http://localhost:8000" },
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.client?.apiKey?.typesafe).toBe("k");
    expect(result.data.client?.baseUrl?.typesafe).toBe("http://localhost:8000");
  });

  it("keeps the laya base URL, for a local Laya server", () => {
    const result = AgencyConfigSchema.safeParse({
      client: { baseUrl: { laya: "http://127.0.0.1:9000" } },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.client?.baseUrl?.laya).toBe("http://127.0.0.1:9000");
  });

  it("keeps client.openRouter, and rejects an unknown sort", () => {
    const good = AgencyConfigSchema.safeParse({
      client: { openRouter: { provider: { ignore: ["open-inference"], sort: "price" } } },
    });
    expect(good.success).toBe(true);
    if (good.success) {
      expect(good.data.client?.openRouter).toEqual({
        provider: { ignore: ["open-inference"], sort: "price" },
      });
    }
    const bad = AgencyConfigSchema.safeParse({
      client: { openRouter: { provider: { sort: "cheapest" } } },
    });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues[0].path).toEqual(["client", "openRouter", "provider", "sort"]);
    }
  });

  it("accepts a budget with a finite maxCost and a duration maxTime", () => {
    const result = AgencyConfigSchema.safeParse({
      budget: { maxCost: 0.5, maxTime: "30m" },
    });
    expect(result.success).toBe(true);
  });

  it("rejects a non-finite budget.maxCost (a 1e309 Infinity must not uncap spend)", () => {
    const result = AgencyConfigSchema.safeParse({ budget: { maxCost: 1e309 } });
    expect(result.success).toBe(false);
  });

  it("accepts eval runsDir config", () => {
    const result = AgencyConfigSchema.safeParse({
      eval: { runsDir: "custom-runs" },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.eval?.runsDir).toBe("custom-runs");
    }
  });

  it("accepts eval.limits.memoryMb", () => {
    const result = AgencyConfigSchema.safeParse({
      eval: { limits: { memoryMb: 4096 } },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.eval?.limits?.memoryMb).toBe(4096);
    }
  });

  it("rejects an eval.limits.memoryMb that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5]) {
      const result = AgencyConfigSchema.safeParse({ eval: { limits: { memoryMb: bad } } });
      expect(result.success).toBe(false);
    }
  });

  describe("memory block", () => {
    it("accepts a minimal memory block (only `dir`)", () => {
      const result = AgencyConfigSchema.safeParse({
        memory: { dir: ".agency/memory" },
      });
      expect(result.success).toBe(true);
    });

    it("accepts a fully populated memory block", () => {
      const result = AgencyConfigSchema.safeParse({
        memory: {
          dir: ".agency/memory",
          model: "gpt-4o-mini",
          autoExtract: { interval: 5 },
          compaction: { trigger: "token", threshold: 50000 },
          embeddings: { model: "text-embedding-3-small" },
        },
      });
      expect(result.success).toBe(true);
    });

    it("keeps embeddings.provider", () => {
      const result = AgencyConfigSchema.safeParse({
        memory: {
          dir: ".agency/memory",
          embeddings: { model: "mlx-community/Qwen3-Embedding-4B-4bit-DWQ", provider: "mlx" },
        },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.memory?.embeddings?.provider).toBe("mlx");
      }
    });

    it("rejects a memory block missing the required `dir`", () => {
      const result = AgencyConfigSchema.safeParse({
        memory: { model: "gpt-4o-mini" },
      });
      expect(result.success).toBe(false);
    });

    it("rejects an invalid compaction.trigger value", () => {
      const result = AgencyConfigSchema.safeParse({
        memory: {
          dir: ".agency/memory",
          compaction: { trigger: "bogus" },
        },
      });
      expect(result.success).toBe(false);
    });

    it("rejects a non-numeric autoExtract.interval", () => {
      const result = AgencyConfigSchema.safeParse({
        memory: {
          dir: ".agency/memory",
          autoExtract: { interval: "five" },
        },
      });
      expect(result.success).toBe(false);
    });
  });
});

describe("AgencyConfig maxCallDepth key", () => {
  it("accepts a positive integer", () => {
    expect(AgencyConfigSchema.safeParse({ maxCallDepth: 4096 }).success).toBe(true);
  });

  it("rejects 0 (would make every call throw at depth 1)", () => {
    expect(AgencyConfigSchema.safeParse({ maxCallDepth: 0 }).success).toBe(false);
  });

  it("rejects negative and non-integer values", () => {
    expect(AgencyConfigSchema.safeParse({ maxCallDepth: -10 }).success).toBe(false);
    expect(AgencyConfigSchema.safeParse({ maxCallDepth: 12.5 }).success).toBe(false);
  });
});

describe("AgencyConfig sandbox key", () => {
  it("accepts a trusted modules entry", () => {
    const config = {
      sandbox: { trustedModules: [{ source: "src/agent", compiled: "dist/agent" }] },
    };
    expect(AgencyConfigSchema.safeParse(config).success).toBe(true);
  });

  it("rejects an entry missing compiled", () => {
    const config = { sandbox: { trustedModules: [{ source: "src/agent" }] } };
    expect(AgencyConfigSchema.safeParse(config).success).toBe(false);
  });

  it.each(["pass", "propagate"])("accepts unansweredChildInterrupts %s", (value) => {
    const config = { sandbox: { unansweredChildInterrupts: value } };
    expect(AgencyConfigSchema.safeParse(config).success).toBe(true);
  });

  it("rejects any other unansweredChildInterrupts", () => {
    const config = { sandbox: { unansweredChildInterrupts: "approve" } };
    expect(AgencyConfigSchema.safeParse(config).success).toBe(false);
  });
});

describe("AgencyConfig maxToolCallRounds key", () => {
  it("accepts a positive integer", () => {
    expect(AgencyConfigSchema.safeParse({ maxToolCallRounds: 20 }).success).toBe(true);
  });

  it("rejects 0, negative, and non-integer (0 would silently mean 10 via `|| 10`)", () => {
    expect(AgencyConfigSchema.safeParse({ maxToolCallRounds: 0 }).success).toBe(false);
    expect(AgencyConfigSchema.safeParse({ maxToolCallRounds: -1 }).success).toBe(false);
    expect(AgencyConfigSchema.safeParse({ maxToolCallRounds: 1.5 }).success).toBe(false);
  });
});

describe("AgencyConfig typechecker key", () => {
  it("accepts the new typechecker object", () => {
    const result = AgencyConfigSchema.safeParse({
      typechecker: {
        enabled: true,
        strict: true,
        strictTypes: true,
        undefinedFunctions: "warn",
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid undefinedFunctions value", () => {
    const result = AgencyConfigSchema.safeParse({
      typechecker: { undefinedFunctions: "banana" },
    });
    expect(result.success).toBe(false);
  });

  it("accepts an empty typechecker object", () => {
    const result = AgencyConfigSchema.safeParse({ typechecker: {} });
    expect(result.success).toBe(true);
  });
});

describe("loadConfigSafe — removed options are ignored, not rejected", () => {
  it("loads an agency.json with the removed keys, and a stale wrong-typed key, without error", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-removed-"));
    const cfgPath = path.join(dir, "agency.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        excludeNodeTypes: "oops-was-string-array", // stale + wrong type: Zod error before removal, ignored after
        excludeBuiltinFunctions: ["write"],
        allowedFetchDomains: ["api.example.com"],
        disallowedFetchDomains: ["blocked.com"],
        outDir: "./dist",
      }),
    );
    const { config, error } = loadConfigSafe(cfgPath);
    expect(error).toBeUndefined();
    expect(config.outDir).toBe("./dist");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("applyCliFlags", () => {
  it("sets the platform from --platform and leaves it alone otherwise", () => {
    expect(applyCliFlags({}, { platform: "browser" }).platform).toBe("browser");
    expect(applyCliFlags({ platform: "browser" }, {}).platform).toBe("browser");
    expect(applyCliFlags({}, {}).platform).toBeUndefined();
  });

  it("sets the llama.cpp draft model from --draft, and drops a stale one when the model changes without it", () => {
    const withDraft = applyCliFlags(
      {},
      {
        model: { model: "/m/big.gguf", explicitProvider: "llama-cpp", draftModel: "/m/small.gguf" },
      },
    );
    expect(withDraft.client?.llamaCpp?.draftModel).toBe("/m/small.gguf");
    expect(withDraft.client?.defaultModel).toBe("/m/big.gguf");

    const replaced = applyCliFlags(
      { client: { llamaCpp: { draftModel: "/m/small.gguf" } } } as any,
      { model: { model: "/m/other.gguf", explicitProvider: "llama-cpp" } },
    );
    expect(replaced.client?.llamaCpp?.draftModel).toBeUndefined();
    expect(replaced.client?.defaultModel).toBe("/m/other.gguf");
  });

  it("drops a chat wrapper meant for the model agency.json named when the flag replaces it", () => {
    const replaced = applyCliFlags(
      { client: { llamaCpp: { chatWrapper: "qwen", draftModel: "/m/small.gguf" } } } as any,
      {
        model: {
          model: "/m/other.gguf",
          explicitProvider: "llama-cpp",
          draftModel: "/m/tiny.gguf",
        },
      },
    );
    expect(replaced.client?.llamaCpp).toEqual({ draftModel: "/m/tiny.gguf" });
    const untouched = applyCliFlags({ client: { llamaCpp: { chatWrapper: "qwen" } } } as any, {
      trace: "out.trace",
    });
    expect(untouched.client?.llamaCpp?.chatWrapper).toBe("qwen");
  });

  it("keeps the draft and the chat wrapper when the flag repeats the model agency.json named", () => {
    const configured = {
      client: {
        defaultModel: "/m/big.gguf",
        llamaCpp: { chatWrapper: "qwen", draftModel: "/m/small.gguf" },
      },
    } as any;
    const same = applyCliFlags(configured, {
      model: { model: "/m/big.gguf", explicitProvider: "llama-cpp" },
    });
    expect(same.client?.llamaCpp).toEqual({ chatWrapper: "qwen", draftModel: "/m/small.gguf" });
    const newDraft = applyCliFlags(configured, {
      model: { model: "/m/big.gguf", explicitProvider: "llama-cpp", draftModel: "/m/tiny.gguf" },
    });
    expect(newDraft.client?.llamaCpp).toEqual({ chatWrapper: "qwen", draftModel: "/m/tiny.gguf" });
  });

  it("--trace <file> sets trace + traceFile", () => {
    const out = applyCliFlags({}, { trace: "out.trace" });
    expect(out.trace).toBe(true);
    expect(out.traceFile).toBe("out.trace");
    expect(out.traceDir).toBeUndefined();
  });

  it("bare --trace with an input derives <input>.trace (agency run)", () => {
    const out = applyCliFlags({}, { trace: true }, "prog.agency");
    expect(out.traceFile).toBe("prog.trace");
  });

  it("bare or empty --trace with no input uses traceDir='.' (bundled agent)", () => {
    expect(applyCliFlags({}, { trace: true }).traceDir).toBe(".");
    // Empty attached (--trace=) must behave like bare, not set traceFile="".
    expect(applyCliFlags({}, { trace: "" }).traceDir).toBe(".");
    expect(applyCliFlags({}, { trace: "" }).traceFile).toBeUndefined();
  });

  it("--log <path> sets log.logFile and enables observability, preserving log.host", () => {
    const out = applyCliFlags({ log: { host: "https://h" } }, { logFile: "x" });
    expect(out.log).toEqual({ host: "https://h", logFile: "x" });
    expect(out.observability).toBe(true);
  });

  it("--log stdout sets log.host=stdout, blanks any file sink, and enables observability", () => {
    const out = applyCliFlags({ log: { host: "https://h", logFile: "x" } }, { logStdout: true });
    // logFile blanked to "" so it overrides an agency.json logFile at merge time.
    expect(out.log).toEqual({ host: "stdout", logFile: "" });
    expect(out.observability).toBe(true);
  });

  it("--strict sets strict AND strictTypes", () => {
    expect(applyCliFlags({}, { strict: true }).typechecker).toEqual({
      strict: true,
      strictTypes: true,
    });
  });

  // `agency typecheck --strict` is a NARROWER meaning of the same flag name.
  // `typechecker.strict` has one reader — the compile-path gate in
  // compiler/compile.ts — and typecheck never reaches it, so setting `strict`
  // there would be inert, not harmful. The narrow field exists so an inert
  // setting never looks meaningful, and so it cannot start mattering silently
  // if this command ever grows a compile path.
  //
  // These pin applyCliFlags, not the wiring in scripts/agency.ts: tidying that
  // call site to `{ strict: opts.strict }` leaves them green. Nothing observes
  // the difference today (that is what inert means), so the only test that
  // could bite would assert resolved config through an injectable seam that
  // does not exist yet — production surface added for one test, which is not
  // worth it while the failure mode is invisible.
  it("--strict on typecheck sets strictTypes ONLY, never strict", () => {
    expect(applyCliFlags({}, { strictTypes: true }).typechecker).toEqual({
      strictTypes: true,
    });
  });

  it("an absent typecheck --strict changes nothing", () => {
    expect(applyCliFlags({}, { strictTypes: undefined }).typechecker).toBeUndefined();
  });

  it("the narrow meaning preserves other typechecker settings", () => {
    const out = applyCliFlags({ typechecker: { enabled: true } }, { strictTypes: true });
    expect(out.typechecker).toEqual({ enabled: true, strictTypes: true });
  });

  it("--refuse-splices sets refuseSplices", () => {
    expect(applyCliFlags({}, { refuseSplices: true }).refuseSplices).toBe(true);
  });

  it("absent --refuse-splices leaves it unset, so splices still expand", () => {
    expect(applyCliFlags({}, {}).refuseSplices).toBeUndefined();
  });

  it("--max-tool-call-rounds sets the top-level maxToolCallRounds", () => {
    expect(applyCliFlags({}, { maxToolCallRounds: 20 }).maxToolCallRounds).toBe(20);
  });

  it("--max-tool-result-chars sets client.maxToolResultChars, preserving other client fields", () => {
    const out = applyCliFlags({ client: { defaultModel: "gpt" } }, { maxToolResultChars: 50000 });
    expect(out.client).toEqual({ defaultModel: "gpt", maxToolResultChars: 50000 });
  });

  it("keeps maxToolResultChars=0 (0 disables the cap, not falsy-skipped)", () => {
    expect(applyCliFlags({}, { maxToolResultChars: 0 }).client?.maxToolResultChars).toBe(0);
  });

  it("does not mutate the input config", () => {
    const input = {};
    applyCliFlags(input, { strict: true, logFile: "x", trace: "t", maxToolCallRounds: 5 });
    expect(input).toEqual({});
  });

  describe("--model", () => {
    /** A config with a provider already set, as agency.json might. */
    function configWithProvider(): AgencyConfig {
      return {
        client: {
          defaultModel: "gpt-4o-mini",
          defaultProvider: "openrouter",
          providerModules: ["./my-provider.mjs"],
        },
      };
    }

    it("does nothing when the flag is absent", () => {
      const after = applyCliFlags(configWithProvider(), {});
      expect(after.client?.defaultModel).toBe("gpt-4o-mini");
      expect(after.client?.defaultProvider).toBe("openrouter");
    });

    it("a bare model sets the model and clears an inherited provider", () => {
      const after = applyCliFlags(configWithProvider(), {
        model: { model: "claude-opus-4-8" },
      });
      expect(after.client?.defaultModel).toBe("claude-opus-4-8");
      expect(after.client?.defaultProvider).toBeUndefined();
      // Stronger than toBeUndefined, and deliberate: the mapping removes the
      // key rather than setting it to undefined, so the resulting config
      // carries no dangling field. (The code generator tests truthiness, so an
      // explicit undefined would also omit the provider — this pins the
      // contract, not a codegen requirement.)
      expect(after.client).not.toHaveProperty("defaultProvider");
    });

    it("a bare --model keeps client.openRouter", () => {
      const configured = {
        ...configWithProvider(),
        client: {
          ...configWithProvider().client,
          openRouter: { provider: { ignore: ["open-inference"] } },
        },
      };
      const after = applyCliFlags(configured, { model: { model: "z-ai/glm-5.3-flash" } });
      expect(after.client?.openRouter).toEqual({ provider: { ignore: ["open-inference"] } });
    });

    it("a prefixed model sets both fields", () => {
      const after = applyCliFlags(configWithProvider(), {
        model: { model: "my-tune", explicitProvider: "my-company" },
      });
      expect(after.client?.defaultModel).toBe("my-tune");
      expect(after.client?.defaultProvider).toBe("my-company");
    });

    it("leaves neighbouring client fields alone", () => {
      const after = applyCliFlags(configWithProvider(), {
        model: { model: "claude-opus-4-8" },
      });
      expect(after.client?.providerModules).toEqual(["./my-provider.mjs"]);
    });

    it("does not mutate the config it was given", () => {
      const before = configWithProvider();
      const snapshot = structuredClone(before);
      applyCliFlags(before, { model: { model: "claude-opus-4-8" } });
      expect(before).toEqual(snapshot);
    });

    it("works when the config has no client block at all", () => {
      const after = applyCliFlags({}, { model: { model: "claude-opus-4-8" } });
      expect(after.client?.defaultModel).toBe("claude-opus-4-8");
      expect(after.client?.defaultProvider).toBeUndefined();
    });
  });
});

describe("config overrides env round-trip", () => {
  it("serialize → read yields the same Partial<AgencyConfig>", () => {
    const overrides = {
      trace: true,
      traceDir: ".",
      observability: true,
      log: { logFile: "l.jsonl" },
    };
    const env = { [CONFIG_OVERRIDES_ENV]: serializeConfigOverrides(overrides) };
    expect(readConfigOverrides(env)).toEqual(overrides);
  });

  it("returns {} for an absent value without warning", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readConfigOverrides({})).toEqual({});
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("returns {} and warns (never throws) for unparseable JSON", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readConfigOverrides({ [CONFIG_OVERRIDES_ENV]: "not json" })).toEqual({});
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("unparseable"));
    spy.mockRestore();
  });

  it("returns {} and warns for a schema-violating field", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readConfigOverrides({ [CONFIG_OVERRIDES_ENV]: '{"maxCallDepth":-1}' })).toEqual({});
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("invalid"));
    spy.mockRestore();
  });
});

describe("redactConfigSecrets", () => {
  it("masks log.apiKey and client.apiKey.* while keeping other fields", () => {
    const redacted = redactConfigSecrets({
      outDir: "./dist",
      log: { host: "https://h", apiKey: "sk-secret-1234" },
      client: { defaultModel: "gpt", apiKey: { openAi: "sk-openai-abcd", anthropic: "x" } },
    });
    expect(redacted.outDir).toBe("./dist");
    expect(redacted.log?.host).toBe("https://h");
    expect(redacted.log?.apiKey).toBe("•••1234");
    expect(redacted.client?.apiKey?.openAi).toBe("•••abcd");
    expect(redacted.client?.apiKey?.anthropic).toBe("•••"); // <=4 chars fully masked
    expect(redacted.client?.defaultModel).toBe("gpt");
  });

  it("does not mutate the input", () => {
    const input = { log: { apiKey: "sk-secret-1234" } };
    redactConfigSecrets(input);
    expect(input.log.apiKey).toBe("sk-secret-1234");
  });
});

describe("mcpServers in AgencyConfigSchema", () => {
  it("accepts valid servers and rejects invalid ones", () => {
    const valid = { mcpServers: { fs: { command: "npx" } } };
    const invalid = { mcpServers: { fs: { url: "x" } } };
    expect(AgencyConfigSchema.safeParse(valid).success).toBe(true);
    expect(AgencyConfigSchema.safeParse(invalid).success).toBe(false);
  });
});

describe("redactConfigSecrets and MCP servers", () => {
  it("masks clientSecret, header values, and env values", () => {
    const config: AgencyConfig = {
      mcpServers: {
        web: {
          type: "http",
          url: "https://x/mcp",
          auth: "oauth",
          clientId: "public-id",
          clientSecret: "secret-5678",
        },
        api: { type: "http", url: "https://y/mcp", headers: { Authorization: "Bearer tok-9999" } },
        fs: { command: "npx", args: ["--flag"], env: { API_KEY: "env-4321" } },
      },
    };
    const shown = JSON.stringify(redactConfigSecrets(config));
    expect(shown).not.toContain("secret-5678");
    expect(shown).not.toContain("tok-9999");
    expect(shown).not.toContain("env-4321");
    expect(shown).toContain("•••5678");
    expect(shown).toContain("public-id");
    expect(shown).toContain("https://x/mcp");
    expect(shown).toContain("--flag");
    expect(JSON.stringify(config)).toContain("secret-5678");
  });
});

describe("config path tables", () => {
  const paths = [...CONFIG_MERGE_RULES.map((rule) => rule.path), ...SECRET_CONFIG_PATHS];

  it.each(paths)("%s exists in AgencyConfigSchema", (configPath) => {
    expect(schemaAtConfigPath(AgencyConfigSchema, configPath)).toBeDefined();
  });
});

describe("validateConfig", () => {
  it("names the source in the error", () => {
    const { error } = validateConfig({ maxToolCallRounds: "many" }, "a.json merged with b.json");
    expect(error).toContain("Invalid config in a.json merged with b.json");
    expect(error).toContain("maxToolCallRounds");
  });
});

describe("defaultRoute", () => {
  const fallback = { model: "fallback-model", provider: "fallback-provider" };

  it("uses the fallback when the client names nothing", () => {
    expect(defaultRoute(undefined, fallback)).toEqual(fallback);
    expect(defaultRoute({}, fallback)).toEqual(fallback);
  });

  it("drops the provider when the client names a model alone", () => {
    expect(defaultRoute({ defaultModel: "m" }, fallback)).toEqual({ model: "m" });
  });

  it("keeps a configured provider", () => {
    expect(defaultRoute({ defaultModel: "m", defaultProvider: "p" }, fallback)).toEqual({
      model: "m",
      provider: "p",
    });
    expect(defaultRoute({ defaultProvider: "p" }, fallback)).toEqual({
      model: "fallback-model",
      provider: "p",
    });
  });

  it("keeps a fallback with no provider as it is", () => {
    expect(defaultRoute(undefined, { model: "m" })).toEqual({ model: "m" });
  });
});
