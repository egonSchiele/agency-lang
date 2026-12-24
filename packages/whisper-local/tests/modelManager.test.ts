import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  downloadModel,
  loadLockfile,
  modelStatus,
  ModelManagerError,
  parseLockfile,
  resolveModelPath,
  resolveModelsDir,
  sha256OfFile,
  snapshotFor,
  vadFile,
  whisperFile,
} from "../src/modelManager.js";
import { KNOWN_MODELS } from "../src/types.js";
import { plantFile, plantModel } from "./installedModel.js";

describe("resolveModelsDir", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses the caller's folder first, then the environment, then the home folder", () => {
    vi.stubEnv("AGENCY_WHISPER_MODELS_DIR", "/from/env");
    expect(resolveModelsDir("/from/caller")).toBe("/from/caller");
    expect(resolveModelsDir(null)).toBe("/from/env");
    expect(resolveModelsDir("")).toBe("/from/env");

    vi.stubEnv("AGENCY_WHISPER_MODELS_DIR", "");
    expect(resolveModelsDir(null)).toBe(path.join(os.homedir(), ".agency/models/whisper"));
  });
});

describe("resolveModelPath", () => {
  it("composes dir + ggml-<name>.bin", () => {
    expect(resolveModelPath("base.en", "/x")).toBe("/x/ggml-base.en.bin");
  });

  it("throws on unknown model name", () => {
    expect(() =>
      resolveModelPath("not-a-real-model" as never, "/x"),
    ).toThrow(ModelManagerError);
  });
});

describe("loadLockfile", () => {
  it("parses the shipped lockfile", () => {
    const lock = loadLockfile();
    expect(lock.schemaVersion).toBe(1);
    expect(lock.models["base.en"]).toBeDefined();
    expect(lock.models["base.en"].url).toMatch(/^https:\/\/huggingface\.co\//);
    expect(lock.models["base.en"].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lock.vad.url).toMatch(/^https:\/\/huggingface\.co\/.*ggml-silero-/);
    expect(lock.vad.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("pins every file to a commit, a size and a hash the downloader understands", () => {
    const lock = loadLockfile();
    const entries = [...KNOWN_MODELS.map((name) => lock.models[name]), lock.vad];
    for (const entry of entries) {
      const { repo, revision, files } = snapshotFor(entry);
      expect(`https://huggingface.co/${repo}/resolve/${revision}/${files[0].path}`).toBe(entry.url);
      expect(files).toEqual([
        { path: expect.any(String), size: entry.sizeBytes, sha256: entry.sha256 },
      ]);
    }
  });

  it("refuses an address that is not a Hugging Face file pinned to a commit", () => {
    const commit = "a".repeat(40);
    for (const url of [
      `http://huggingface.co/someone/models/resolve/${commit}/m.bin`,
      `https://example.com/someone/models/resolve/${commit}/m.bin`,
      "https://huggingface.co/someone/models/resolve/main/m.bin",
    ]) {
      expect(() => snapshotFor({ url, sha256: "a".repeat(64), sizeBytes: 1 })).toThrow(
        ModelManagerError,
      );
    }
  });
});

describe("parseLockfile", () => {
  // Splitting parse out from loadLockfile lets us exercise the rejection
  // branches without round-tripping a temp file through PACKAGE_ROOT.

  it("rejects malformed JSON with a clear error", () => {
    expect(() => parseLockfile("{ not valid json")).toThrow(ModelManagerError);
    expect(() => parseLockfile("{ not valid json")).toThrow(/failed to parse/);
  });

  it("rejects non-object JSON (array, null, primitive)", () => {
    expect(() => parseLockfile("null")).toThrow(/not a JSON object/);
    expect(() => parseLockfile("[1, 2, 3]")).toThrow(/unsupported lockfile schema version/);
    // Note: arrays *are* objects in JS; the schemaVersion check catches them.
    expect(() => parseLockfile('"a string"')).toThrow(/not a JSON object/);
  });

  it("rejects unsupported schemaVersion", () => {
    expect(() =>
      parseLockfile('{"schemaVersion": 2, "models": {}}'),
    ).toThrow(/unsupported lockfile schema version 2/);
    expect(() =>
      parseLockfile('{"schemaVersion": "1", "models": {}}'),
    ).toThrow(/unsupported lockfile schema version 1/);
    expect(() => parseLockfile('{"models": {}}')).toThrow(
      /unsupported lockfile schema version undefined/,
    );
  });

  it("accepts a minimal valid lockfile", () => {
    const lock = parseLockfile(
      '{"schemaVersion": 1, "models": {}, "vad": {"url": "https://example.com/v.bin", "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "sizeBytes": 1}}',
    );
    expect(lock.schemaVersion).toBe(1);
    expect(lock.models).toEqual({});
    expect(lock.vad.sizeBytes).toBe(1);
  });

  it("rejects a lockfile missing the 'vad' object", () => {
    // ensureVadModel reads lock.vad; without this check a broken lockfile
    // would fail later with "cannot read properties of undefined".
    expect(() => parseLockfile('{"schemaVersion": 1, "models": {}}')).toThrow(
      /missing a 'vad' object/,
    );
    expect(() =>
      parseLockfile('{"schemaVersion": 1, "models": {}, "vad": null}'),
    ).toThrow(/missing a 'vad' object/);
  });

  it("rejects a lockfile missing the 'models' object", () => {
    // Without this guard, ensureModel would later fail with a confusing
    // TypeError ("cannot read properties of undefined") when accessing
    // lock.models[name]. Catching it here gives an actionable error.
    expect(() => parseLockfile('{"schemaVersion": 1}')).toThrow(
      /missing a 'models' object \(got undefined\)/,
    );
    expect(() => parseLockfile('{"schemaVersion": 1, "models": null}')).toThrow(
      /missing a 'models' object \(got null\)/,
    );
    expect(() =>
      parseLockfile('{"schemaVersion": 1, "models": []}'),
    ).toThrow(/missing a 'models' object \(got array\)/);
    expect(() =>
      parseLockfile('{"schemaVersion": 1, "models": "nope"}'),
    ).toThrow(/missing a 'models' object \(got string\)/);
  });

  it("includes the source label in error messages", () => {
    expect(() => parseLockfile("{ bad", "/some/path.json")).toThrow(
      /\/some\/path\.json/,
    );
  });
});

describe("modelStatus", () => {
  let modelsDir: string;
  beforeEach(async () => {
    modelsDir = await fs.mkdtemp(path.join(os.tmpdir(), "whisper-status-"));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(modelsDir, { recursive: true, force: true });
  });

  it("reports a missing model, with its download size, page and folder", () => {
    const { models, vad } = loadLockfile();
    expect(modelStatus("base.en", modelsDir)).toEqual({
      installed: false,
      sizeBytes: models["base.en"].sizeBytes + vad.sizeBytes,
      source:
        "https://huggingface.co/ggerganov/whisper.cpp/tree/5359861c739e955e79d9a303bcbc70fb988958b1",
      dir: modelsDir,
    });
  });

  it("counts a model that version 0.0.5 downloaded, and does not fetch it again", async () => {
    plantModel("base.en", modelsDir);
    const fetched = vi.fn(() => Promise.reject(new Error("network used")));
    vi.stubGlobal("fetch", fetched);

    expect(modelStatus("base.en", modelsDir).installed).toBe(true);
    await downloadModel("base.en", modelsDir);

    expect(fetched).not.toHaveBeenCalled();
    expect((await fs.readdir(modelsDir)).sort()).toEqual([
      "ggml-base.en.bin",
      "ggml-silero-v5.1.2.bin",
    ]);
  });

  it("does not count a file that was cut short", () => {
    plantModel("base.en", modelsDir);
    const model = whisperFile("base.en", modelsDir);
    plantFile(model, model.entry.sizeBytes - 1);
    expect(modelStatus("base.en", modelsDir).installed).toBe(false);
  });

  it("does not count a model without its voice-detection file", async () => {
    plantModel("base.en", modelsDir);
    await fs.rm(vadFile(modelsDir).path);
    expect(modelStatus("base.en", modelsDir).installed).toBe(false);
  });

  it("follows a link to a models folder kept elsewhere", async () => {
    const elsewhere = path.join(modelsDir, "elsewhere");
    plantModel("base.en", elsewhere);
    const link = path.join(modelsDir, "link");
    await fs.symlink(elsewhere, link);
    expect(modelStatus("base.en", link).installed).toBe(true);
  });

  it("rejects a name that is not a model", async () => {
    const message = /unknown model "not-a-model"\. Choices: tiny, .*large-v3/;
    expect(() => modelStatus("not-a-model" as never, modelsDir)).toThrow(message);
    await expect(downloadModel("not-a-model" as never, modelsDir)).rejects.toThrow(message);
  });
});

describe("sha256OfFile", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "whisper-sha-"));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("computes the SHA-256 of a file", async () => {
    const f = path.join(tmp, "hello");
    await fs.writeFile(f, "hello world");
    expect(await sha256OfFile(f)).toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    );
  });
});
