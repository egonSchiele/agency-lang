import { afterEach, describe, expect, it } from "vitest";

import {
  applyRuntimeConfigOverridesToContextArgs,
  getRuntimeConfigOverrides,
  setRuntimeConfigOverrides,
  withRuntimeConfigOverrides,
  type RuntimeContextConstructorArgs,
} from "./configOverrides.js";
import { fieldsOutsideHostConfig, HOST_CONFIG_PATHS } from "./hostConfigPaths.js";
import {
  CONFIG_OVERRIDES_ENV,
  serializeConfigOverrides,
  type AgencyConfig,
} from "../config/config.js";
import { RuntimeContext } from "./state/context.js";
import { resolveAgentLaunchArgs } from "../cli/runBundledAgent.js";

describe("runtime config overrides", () => {
  it("applies eval run statelog overrides without replacing existing fields", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(
      {
        statelogConfig: {
          host: "https://statelog.example",
          apiKey: "key",
          projectId: "project",
          debugMode: true,
          observability: false,
        },
        smoltalkDefaults: { model: "gpt-4o-mini" },
        dirname: "/project",
      },
      { observability: true, log: { logFile: "/tmp/task.statelog.jsonl" } },
    );

    expect(result.statelogConfig).toEqual({
      host: "https://statelog.example",
      apiKey: "key",
      projectId: "project",
      debugMode: true,
      observability: true,
      logFile: "/tmp/task.statelog.jsonl",
    });
    expect(result.smoltalkDefaults).toEqual({ model: "gpt-4o-mini" });
  });

  it("merges client.providerModules into the context args (subprocess forwarding)", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(
      {
        statelogConfig: {
          host: "",
          apiKey: "",
          projectId: "",
          debugMode: false,
          observability: false,
        },
        smoltalkDefaults: {},
        providerModules: ["/baked/a.mjs"],
        dirname: "/project",
      },
      { client: { providerModules: ["/abs/parent.mjs"] } },
    );

    expect(result.providerModules).toEqual(["/baked/a.mjs", "/abs/parent.mjs"]);
  });

  it("leaves providerModules untouched when overrides carry none", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(
      {
        statelogConfig: {
          host: "",
          apiKey: "",
          projectId: "",
          debugMode: false,
          observability: false,
        },
        smoltalkDefaults: {},
        providerModules: ["/baked/a.mjs"],
        dirname: "/project",
      },
      { observability: true },
    );

    expect(result.providerModules).toEqual(["/baked/a.mjs"]);
  });
});

describe("applyRuntimeConfigOverridesToContextArgs — trace overrides", () => {
  const baseArgs = () => ({
    statelogConfig: {
      host: "https://kept",
      apiKey: "",
      projectId: "",
      debugMode: true,
      observability: false,
    },
    smoltalkDefaults: {},
    dirname: "/project",
    traceConfig: { program: "agent" },
  });

  it("folds an override traceFile and preserves traceConfig.program", () => {
    const r = applyRuntimeConfigOverridesToContextArgs(baseArgs(), {
      trace: true,
      traceFile: "/t.agencytrace",
    });
    expect(r.traceConfig?.traceFile).toBe("/t.agencytrace");
    expect(r.traceConfig?.program).toBe("agent");
  });

  it("folds an override traceDir", () => {
    const r = applyRuntimeConfigOverridesToContextArgs(baseArgs(), {
      trace: true,
      traceDir: "/traces",
    });
    expect(r.traceConfig?.traceDir).toBe("/traces");
  });

  it("an override traceDir clears a baked traceFile so the dir takes effect", () => {
    const baked = { ...baseArgs(), traceConfig: { program: "agent", traceFile: "baked.trace" } };
    const r = applyRuntimeConfigOverridesToContextArgs(baked, {
      trace: true,
      traceDir: "/x",
    });
    expect(r.traceConfig?.traceFile).toBeUndefined();
    expect(r.traceConfig?.traceDir).toBe("/x");
  });

  it("applies trace + statelog overrides together, keeping statelog siblings", () => {
    const r = applyRuntimeConfigOverridesToContextArgs(baseArgs(), {
      trace: true,
      traceFile: "/t",
      observability: true,
      log: { logFile: "/l" },
    });
    expect(r.traceConfig?.traceFile).toBe("/t");
    expect(r.statelogConfig.logFile).toBe("/l");
    expect(r.statelogConfig.observability).toBe(true);
    expect(r.statelogConfig.host).toBe("https://kept");
  });

  it("is a no-op when overrides are empty/undefined", () => {
    expect(
      applyRuntimeConfigOverridesToContextArgs(baseArgs(), {}).traceConfig?.traceFile,
    ).toBeUndefined();
    expect(
      applyRuntimeConfigOverridesToContextArgs(baseArgs(), undefined).traceConfig?.program,
    ).toBe("agent");
  });
});

/** A context's arguments as a program compiled in the sandbox bakes them. */
const bakedSandbox = () => ({
  statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
  smoltalkDefaults: {
    model: "gpt-5-mini",
    provider: "openai-responses",
    apiKey: { openAi: "env-openai", anthropic: "" },
    baseUrl: { liteLlm: "", openAiCompat: "" },
    logLevel: "warn" as const,
  },
  dirname: "/project",
});

describe("applyRuntimeConfigOverridesToContextArgs — client settings", () => {
  it("clears the baked provider when the override names a model alone", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(bakedSandbox(), {
      client: { defaultModel: "gemini-3.8-flash" },
    });
    expect(result.smoltalkDefaults.model).toBe("gemini-3.8-flash");
    expect("provider" in result.smoltalkDefaults).toBe(false);
  });

  it("sets the model and the provider together", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(bakedSandbox(), {
      client: { defaultModel: "gemini-3.8-flash", defaultProvider: "google" },
    });
    expect(result.smoltalkDefaults).toMatchObject({
      model: "gemini-3.8-flash",
      provider: "google",
    });
  });

  it("merges keys and base URLs per provider, keeping the baked rest", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(bakedSandbox(), {
      client: { apiKey: { anthropic: "sk-a" }, baseUrl: { openAiCompat: "http://local/v1" } },
    });
    expect(result.smoltalkDefaults.apiKey).toEqual({ openAi: "env-openai", anthropic: "sk-a" });
    expect(result.smoltalkDefaults.baseUrl).toEqual({
      liteLlm: "",
      openAiCompat: "http://local/v1",
    });
    expect(result.smoltalkDefaults).toMatchObject({
      model: "gpt-5-mini",
      provider: "openai-responses",
    });
  });

  it("inherits logLevel, openRouter, the tool caps, and maxRestores", () => {
    const result = applyRuntimeConfigOverridesToContextArgs(bakedSandbox(), {
      client: {
        logLevel: "debug",
        openRouter: { provider: { order: ["anthropic"] } },
        maxToolResultChars: 500,
        maxToolSchemaChars: 0,
      },
      checkpoints: { maxRestores: 3 },
    });
    expect(result.smoltalkDefaults.logLevel).toBe("debug");
    expect(result.smoltalkDefaults.openRouter).toEqual({ provider: { order: ["anthropic"] } });
    expect(result.maxToolResultChars).toBe(500);
    expect(result.maxToolSchemaChars).toBe(0);
    expect(result.maxRestores).toBe(3);
  });

  it("leaves smoltalkDefaults alone when the override has no client", () => {
    const baked = bakedSandbox();
    const result = applyRuntimeConfigOverridesToContextArgs(baked, { maxCallDepth: 9 });
    expect(result.smoltalkDefaults).toEqual(baked.smoltalkDefaults);
  });

  it("applies sandbox.unansweredChildInterrupts and leaves it alone when unset", () => {
    const baked = bakedSandbox();
    const set = applyRuntimeConfigOverridesToContextArgs(baked, {
      sandbox: { unansweredChildInterrupts: "propagate" },
    });
    expect(set.unansweredChildInterrupts).toBe("propagate");
    const unset = applyRuntimeConfigOverridesToContextArgs(set, { maxCallDepth: 9 });
    expect(unset.unansweredChildInterrupts).toBe("propagate");
  });

  it("does not apply sandbox.trustedModules", () => {
    const baked = bakedSandbox();
    const result = applyRuntimeConfigOverridesToContextArgs(baked, {
      sandbox: { trustedModules: [{ source: "src", compiled: "dist" }] },
    });
    expect("trustedModules" in result).toBe(false);
  });
});

describe("RuntimeContext honors AGENCY_CONFIG_OVERRIDES at construction", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("reads the env override into statelogConfig", () => {
    process.env[CONFIG_OVERRIDES_ENV] = serializeConfigOverrides({
      observability: true,
      log: { logFile: "/tmp/wired.jsonl" },
    });
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/project",
    });
    const sc = (
      ctx as unknown as {
        statelogConfig: { logFile?: string; observability?: boolean };
      }
    ).statelogConfig;
    expect(sc.logFile).toBe("/tmp/wired.jsonl");
    expect(sc.observability).toBe(true);
  });

  it("still applies the env override when an IPC override is also present (both transports layer)", () => {
    process.env[CONFIG_OVERRIDES_ENV] = serializeConfigOverrides({
      observability: true,
      log: { logFile: "/tmp/tree.jsonl" },
    });
    // A subprocess launched with explicit IPC overrides (e.g. an eval run) must
    // NOT drop out of the env-based statelog tree.
    setRuntimeConfigOverrides({ maxCallDepth: 7 });
    try {
      const ctx = new RuntimeContext({
        statelogConfig: {
          host: "",
          apiKey: "",
          projectId: "",
          debugMode: false,
          observability: false,
        },
        smoltalkDefaults: {},
        dirname: "/project",
      });
      const sc = (
        ctx as unknown as {
          statelogConfig: { logFile?: string; observability?: boolean };
        }
      ).statelogConfig;
      expect(sc.logFile).toBe("/tmp/tree.jsonl");
      expect(sc.observability).toBe(true);
    } finally {
      setRuntimeConfigOverrides(undefined);
    }
  });

  it("the env override sets the model too", () => {
    process.env[CONFIG_OVERRIDES_ENV] = serializeConfigOverrides({
      client: { defaultModel: "gemini-3.8-flash" },
    });
    const ctx = new RuntimeContext({ ...bakedSandbox() });
    expect(ctx.smoltalkDefaults.model).toBe("gemini-3.8-flash");
    expect("provider" in ctx.smoltalkDefaults).toBe(false);
  });
});

describe("writer→reader override contract", () => {
  it("resolveAgentLaunchArgs configOverrides apply cleanly through the runtime merge", () => {
    const base = {
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/p",
      traceConfig: { program: "agent" },
    };
    // The exact object runBundledAgent serializes into AGENCY_CONFIG_OVERRIDES.
    const overrides = resolveAgentLaunchArgs([
      "--trace",
      "t.trace",
      "--log",
      "l.jsonl",
    ]).configOverrides;
    const r = applyRuntimeConfigOverridesToContextArgs(base, overrides);
    expect(r.traceConfig?.traceFile).toBe("t.trace");
    expect(r.statelogConfig.logFile).toBe("l.jsonl");
  });
});

describe("withRuntimeConfigOverrides", () => {
  afterEach(() => setRuntimeConfigOverrides(undefined));

  it("installs the overrides while fn runs and restores after", async () => {
    let seen: unknown;
    await withRuntimeConfigOverrides(
      { observability: true, log: { projectId: "p1" } },
      async () => {
        seen = getRuntimeConfigOverrides();
      },
    );
    expect(seen).toEqual({ observability: true, log: { projectId: "p1" } });
    expect(getRuntimeConfigOverrides()).toBeUndefined();
  });

  it("restores the PREVIOUS value, not just undefined", async () => {
    setRuntimeConfigOverrides({ maxCallDepth: 3 });
    await withRuntimeConfigOverrides({ observability: true }, async () => {
      expect(getRuntimeConfigOverrides()).toEqual({ observability: true });
    });
    expect(getRuntimeConfigOverrides()).toEqual({ maxCallDepth: 3 });
  });

  it("restores even when fn throws", async () => {
    setRuntimeConfigOverrides({ maxCallDepth: 3 });
    await expect(
      withRuntimeConfigOverrides({ observability: true }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(getRuntimeConfigOverrides()).toEqual({ maxCallDepth: 3 });
  });
});

describe("failurePropagation override", () => {
  it("inherits failurePropagation from overrides through the runtime merge", () => {
    const base = {
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/p",
    };
    const merged = applyRuntimeConfigOverridesToContextArgs(base, {
      failurePropagation: "warn",
    });
    expect(merged.failurePropagation).toBe("warn");
  });

  it("leaves failurePropagation unset when the override omits it", () => {
    const base = {
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/p",
    };
    const merged = applyRuntimeConfigOverridesToContextArgs(base, {
      maxCallDepth: 7,
    });
    expect(merged.failurePropagation).toBeUndefined();
  });
});

describe("budget override (how statelog sets a served agent's spend limit)", () => {
  const base = () => ({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: "/p",
  });

  it("resolves the config shape (maxTime string) into { maxCost, maxTimeMs }", () => {
    const merged = applyRuntimeConfigOverridesToContextArgs(base(), {
      budget: { maxCost: 1.5, maxTime: "10m" },
    });
    expect(merged.budget).toEqual({ maxCost: 1.5, maxTimeMs: 600_000 });
  });

  it("carries maxCost alone (no maxTimeMs) when maxTime is omitted", () => {
    const merged = applyRuntimeConfigOverridesToContextArgs(base(), {
      budget: { maxCost: 0 },
    });
    expect(merged.budget).toEqual({ maxCost: 0 });
  });

  it("fails closed on a malformed maxTime", () => {
    expect(() =>
      applyRuntimeConfigOverridesToContextArgs(base(), { budget: { maxTime: "soon" } }),
    ).toThrow(/budget\.maxTime/);
  });

  it("leaves budget unset when the override omits it", () => {
    const merged = applyRuntimeConfigOverridesToContextArgs(base(), { maxCallDepth: 7 });
    expect(merged.budget).toBeUndefined();
  });
});

describe("HOST_CONFIG_PATHS", () => {
  const baseArgs: RuntimeContextConstructorArgs = {
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: { model: "base-model" },
    dirname: "/project",
  };

  // One config per path, each with a value that differs from `baseArgs`.
  const examples: Record<string, Partial<AgencyConfig>> = {
    log: { log: { logFile: "/l.jsonl" } },
    observability: { observability: true },
    maxCallDepth: { maxCallDepth: 7 },
    failurePropagation: { failurePropagation: "off" },
    budget: { budget: { maxCost: 1 } },
    "checkpoints.maxRestores": { checkpoints: { maxRestores: 3 } },
    "client.providerModules": { client: { providerModules: ["./p.js"] } },
    "client.defaultModel": { client: { defaultModel: "other-model" } },
    "client.defaultProvider": { client: { defaultProvider: "anthropic" } },
    "client.apiKey": { client: { apiKey: { openRouter: "k" } } },
    "client.baseUrl": { client: { baseUrl: { openRouter: "http://localhost:1" } } },
    "client.logLevel": { client: { logLevel: "debug" } },
    "client.openRouter": { client: { openRouter: { provider: { only: ["alibaba"] } } } },
    "client.maxToolResultChars": { client: { maxToolResultChars: 5 } },
    "client.maxToolSchemaChars": { client: { maxToolSchemaChars: 6 } },
    "sandbox.unansweredChildInterrupts": { sandbox: { unansweredChildInterrupts: "propagate" } },
    "sandbox.restrictChildModelCalls": { sandbox: { restrictChildModelCalls: true } },
    "sandbox.containChildren": { sandbox: { containChildren: true } },
  };

  // `createExecutionContext` reads it from `hostConfig` alone.
  const trusted = { sandbox: { trustedModules: [{ source: "/s", compiled: "/c" }] } };

  it("has an example here for every path, so a new path cannot skip the check below", () => {
    expect([...Object.keys(examples), "sandbox.trustedModules"]).toEqual(HOST_CONFIG_PATHS);
  });

  it("accepts sandbox.trustedModules, which the runtime merge ignores", () => {
    expect(fieldsOutsideHostConfig(trusted)).toEqual([]);
    expect(applyRuntimeConfigOverridesToContextArgs(baseArgs, trusted)).toEqual(baseArgs);
  });

  it.each(Object.keys(examples))("the runtime merge applies %s", (pathName) => {
    expect(applyRuntimeConfigOverridesToContextArgs(baseArgs, examples[pathName])).not.toEqual(
      baseArgs,
    );
  });

  it.each(Object.keys(examples))("fieldsOutsideHostConfig accepts %s", (pathName) => {
    expect(fieldsOutsideHostConfig(examples[pathName])).toEqual([]);
  });

  it("names the fields a hostConfig does not apply, in the config's key order", () => {
    const mixed = {
      typechecker: { enabled: true },
      client: { statelog: {}, modelAliases: {}, logLevel: "warn" },
      memory: {},
      checkpoints: { maxRestores: 3, other: 1 },
      traceFile: "/t",
    } as unknown as Partial<AgencyConfig>;
    expect(fieldsOutsideHostConfig(mixed)).toEqual([
      "typechecker",
      "client.statelog",
      "client.modelAliases",
      "memory",
      "checkpoints.other",
      "traceFile",
    ]);
  });
});
