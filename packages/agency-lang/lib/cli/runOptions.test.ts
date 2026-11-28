import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { safeDeleteDirectoryWithin } from "../utils.js";
import { applyRuntimeConfigOverridesToContextArgs } from "../runtime/configOverrides.js";
import { runOptionsFromFlags } from "./runOptions.js";

const pin = { provider: { only: ["alibaba"], allowFallbacks: false } };

describe("runOptionsFromFlags", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-options-"));
  });
  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), dir);
  });

  function configFile(contents: string): string {
    const file = path.join(dir, "agent-config.json");
    fs.writeFileSync(file, contents);
    return file;
  }

  it("turns the budget flags into the config option's budget", () => {
    expect(runOptionsFromFlags({ maxCost: "2.75", maxTime: "60m" })).toEqual({
      success: true,
      value: { config: { budget: { maxCost: 2.75, maxTime: "60m" } } },
    });
  });

  it("leaves out a dimension no flag sets, and the whole option when neither is given", () => {
    expect(runOptionsFromFlags({ maxCost: "2.75" })).toEqual({
      success: true,
      value: { config: { budget: { maxCost: 2.75 } } },
    });
    expect(runOptionsFromFlags({})).toEqual({ success: true, value: {} });
  });

  it.each([
    { maxTime: "60m" },
    { maxTime: "0s" },
    { maxCost: "0" },
    { maxCost: "-1" },
    { maxCost: "2.75", maxTime: "1h" },
  ])("the budget it returns for %o is one the runtime merge accepts", (flags) => {
    const result = runOptionsFromFlags(flags);
    if (!result.success) {
      throw new Error(result.error);
    }
    const base = {
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/project",
    };
    expect(() => applyRuntimeConfigOverridesToContextArgs(base, result.value.config)).not.toThrow();
  });

  it("fails on a bad budget value with resolveBudget's message", () => {
    expect(runOptionsFromFlags({ maxCost: "lots" })).toEqual({
      success: false,
      error: '--max-cost: expected a number of dollars (got "lots")',
    });
    expect(runOptionsFromFlags({ maxTime: "60" }).success).toBe(false);
  });

  it("turns a file into hostConfig", () => {
    const configPath = configFile(JSON.stringify({ client: { openRouter: pin } }));
    expect(runOptionsFromFlags({ configPath })).toEqual({
      success: true,
      value: { hostConfig: { client: { openRouter: pin } } },
    });
  });

  // That the flag wins per dimension is the runtime merge's rule, pinned in
  // context.perInvocationOverride.test.ts.
  it("keeps the file's budget in hostConfig and the flag's in config", () => {
    const configPath = configFile(JSON.stringify({ budget: { maxCost: 9, maxTime: "2h" } }));
    expect(runOptionsFromFlags({ maxCost: "2.75", configPath })).toEqual({
      success: true,
      value: {
        config: { budget: { maxCost: 2.75 } },
        hostConfig: { budget: { maxCost: 9, maxTime: "2h" } },
      },
    });
  });

  it("refuses a field a hostConfig does not apply, naming each one", () => {
    const configPath = configFile(JSON.stringify({ outDir: "out", traceFile: "t.trace" }));
    const result = runOptionsFromFlags({ configPath });
    expect(result.success).toBe(false);
    const error = result.success ? "" : result.error;
    expect(error).toContain(`--config: ${configPath} sets fields that a run cannot take`);
    expect(error).toContain("from the program that starts it: outDir, traceFile.");
    expect(error).toContain("can set only: log, observability,");
  });

  it("refuses a missing file", () => {
    const configPath = path.join(dir, "missing.json");
    expect(runOptionsFromFlags({ configPath })).toEqual({
      success: false,
      error: `--config: Config file not found: ${configPath}`,
    });
  });

  it("refuses a file that isn't JSON, and one the schema rejects", () => {
    const notJson = runOptionsFromFlags({ configPath: configFile("{ nope") });
    expect(notJson.success ? "" : notJson.error).toContain("--config: Error loading config from");

    const badSchema = runOptionsFromFlags({
      configPath: configFile(JSON.stringify({ maxCallDepth: "deep" })),
    });
    expect(badSchema.success ? "" : badSchema.error).toContain("--config: ");
    expect(badSchema.success).toBe(false);
  });
});
