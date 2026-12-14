import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseServeConfig, readServeConfig, checkLoadEntry } from "./serveConfig.js";

/** The spec's example file, part 1. */
const EXAMPLE = {
  port: 8080,
  maxTokens: 16384,
  models: [
    "qwen3.5-2b",
    { model: "qwen3-coder-30b-a3b-mlx", reasoningBudget: 8000 },
    { model: "unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M", backend: "llama-cpp", lazy: true },
    { model: "some-vision-chat-mlx", vlm: true },
    { model: "mlx:org/embedder", kind: "embedding" },
    { model: "big-model-mlx", draft: "small-model-mlx", draftTokens: 3 },
  ],
};

describe("parseServeConfig", () => {
  it("parses a full file", () => {
    const config = parseServeConfig(EXAMPLE, "/cfg");
    expect(config.port).toBe(8080);
    expect(config.models).toHaveLength(6);
    expect(config.models[0]).toEqual({ model: "qwen3.5-2b" });
    expect(config.models[2]).toEqual({
      model: "unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M",
      backend: "llama-cpp",
      lazy: true,
    });
  });

  it("takes a context ceiling for the server and for one model", () => {
    const config = parseServeConfig(
      { maxContext: 65536, models: [{ model: "a.gguf", maxContext: 8192 }] },
      "/cfg",
    );
    expect(config.maxContext).toBe(65536);
    expect(config.models[0].maxContext).toBe(8192);
    expect(() => parseServeConfig({ maxContext: 0, models: ["a"] }, "/cfg")).toThrow(/maxContext/);
  });

  it("refuses a context ceiling at the load route, which takes only some fields", () => {
    expect(() => checkLoadEntry({ model: "a", maxContext: 8192 })).toThrow(/maxContext/);
  });

  it("refuses a misspelt key", () => {
    expect(() => parseServeConfig({ models: [{ model: "a", lazzy: true }] }, "/cfg")).toThrow(
      /models\[0\]/,
    );
  });

  it("refuses an unknown backend", () => {
    expect(() => parseServeConfig({ models: [{ model: "a", backend: "ollama" }] }, "/cfg")).toThrow(
      /models\[0\]\.backend/,
    );
  });

  it("refuses python in the file", () => {
    expect(() => parseServeConfig({ python: "/x", models: ["a"] }, "/cfg")).toThrow(/python/);
  });

  it("refuses draftTokens without draft", () => {
    expect(() => parseServeConfig({ models: [{ model: "a", draftTokens: 3 }] }, "/cfg")).toThrow(
      /draftTokens/,
    );
  });

  it("refuses an empty models list", () => {
    expect(() => parseServeConfig({ models: [] }, "/cfg")).toThrow(/models/);
  });

  it("takes relative paths from the file's folder", () => {
    const config = parseServeConfig(
      { models: ["./models/x", "../y", "org/repo", "qwen3.5-2b", "~/z", "/abs/w"] },
      "/cfg",
    );
    expect(config.models.map((entry) => entry.model)).toEqual([
      "/cfg/models/x",
      "/y",
      "org/repo",
      "qwen3.5-2b",
      path.join(os.homedir(), "z"),
      "/abs/w",
    ]);
  });
});

describe("readServeConfig", () => {
  it("names a missing file", () => {
    const missing = path.join(os.tmpdir(), "agency-no-such-serve.json");
    expect(() => readServeConfig(missing)).toThrow(missing);
  });

  it("names a file that isn't JSON", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-config-"));
    const file = path.join(dir, "serve.json");
    fs.writeFileSync(file, "{ not json");
    expect(() => readServeConfig(file)).toThrow(file);
  });

  it("reads a file and takes paths from its folder", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-config-"));
    const file = path.join(dir, "serve.json");
    fs.writeFileSync(file, JSON.stringify({ models: ["./m"] }));
    expect(readServeConfig(file).models[0].model).toBe(path.join(dir, "m"));
  });
});

describe("checkLoadEntry", () => {
  it("takes the fields a load may set", () => {
    expect(checkLoadEntry({ model: "a", vlm: true, reasoningBudget: 10 })).toEqual({
      model: "a",
      vlm: true,
      reasoningBudget: 10,
    });
  });

  it("refuses lazy and draft", () => {
    expect(() => checkLoadEntry({ model: "a", lazy: true })).toThrow(/lazy/);
    expect(() => checkLoadEntry({ model: "a", draft: "b" })).toThrow(/draft/);
  });
});
