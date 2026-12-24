import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadLockfile, vadFile, whisperFile } from "../src/modelManager.js";
import { plantFile, plantModel } from "./installedModel.js";

// Runs tests/agency/ask.agency, whose handler rejects every interrupt.
// Needs `make` first: the program imports the compiled package.
const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const AGENCY_CLI = path.join(
  PACKAGE_ROOT,
  "node_modules",
  "agency-lang",
  "dist",
  "scripts",
  "agency.js",
);
const PROGRAM = path.join(PACKAGE_ROOT, "tests", "agency", "ask.agency");
const RUN_TIMEOUT_MS = 120_000;

describe("asking before a download", { timeout: RUN_TIMEOUT_MS }, () => {
  const { models, vad } = loadLockfile();
  let workDir: string;
  let modelsDir: string;
  let audioFile: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-ask-"));
    modelsDir = path.join(workDir, "models");
    audioFile = path.join(workDir, "empty.wav");
    fs.writeFileSync(audioFile, "");
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function run(call: string, file: string = audioFile): string {
    const result = spawnSync(
      process.execPath,
      [AGENCY_CLI, "run", PROGRAM, "--call", call, "--models-dir", modelsDir, "--file", file],
      { cwd: workDir, encoding: "utf8", timeout: RUN_TIMEOUT_MS },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  it("asks for the model and the voice-detection file, and fetches nothing when refused", () => {
    for (const call of ["download", "transcribe"]) {
      const output = run(call);
      const bytes = models["base.en"].sizeBytes + vad.sizeBytes;
      expect(output).toContain(
        `asked whisper::download for base.en, ${bytes} bytes into ${modelsDir}`,
      );
      expect(output).toContain("source https://huggingface.co/ggerganov/whisper.cpp/tree/");
      expect(output).toMatch(/failed: .*reject/);
      expect(fs.existsSync(modelsDir)).toBe(false);
    }
  });

  it("names only what is missing", () => {
    plantFile(whisperFile("base.en", modelsDir));
    const output = run("transcribe");
    expect(output).toContain(`for base.en, ${vad.sizeBytes} bytes`);
    expect(output).toContain("source https://huggingface.co/ggml-org/whisper-vad/tree/");
  });

  it("does not ask for the voice-detection file when vad is off", () => {
    plantFile(whisperFile("base.en", modelsDir));
    expect(run("transcribe-without-vad")).not.toContain("asked");
    fs.rmSync(whisperFile("base.en", modelsDir).path);
    plantFile(vadFile(modelsDir));
    expect(run("transcribe-without-vad")).toContain(
      `for base.en, ${models["base.en"].sizeBytes} bytes`,
    );
  });

  it("does not ask when the model is there", () => {
    plantModel("base.en", modelsDir);
    expect(run("download")).toContain(`returned ${modelsDir}`);
    expect(run("transcribe")).not.toContain("asked");
  });

  it("does not ask for a call that has no file, or names one that is not there", () => {
    for (const [file, message] of [
      ["", /failed: .*filepath is required/],
      [path.join(workDir, "typo.wav"), /failed: .*input file not found/],
    ] as const) {
      const output = run("transcribe", file);
      expect(output).toMatch(message);
      expect(output).not.toContain("asked");
    }
  });
});
