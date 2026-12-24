import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { DownloadOptions, HubSnapshot } from "agency-lang/stdlib-lib/hubDownload.js";
import type { ModelName, Lockfile, LockfileEntry } from "./types.js";
import { KNOWN_MODELS } from "./types.js";
import { findPackageRoot } from "./packageRoot.js";
import { downloadPinned } from "./pinnedDownload.js";

export type ModelStatus = {
  installed: boolean;
  /** The size of everything the model needs, whether or not it is here. */
  sizeBytes: number;
  source: string;
  /** The folder models are kept in, whether or not this one is installed. */
  dir: string;
};

export type DownloadModelOptions = Pick<DownloadOptions, "onEvent" | "signal">;

/** One file a model needs. */
export type ModelFile = {
  entry: LockfileEntry;
  /** Where the file lives once it is installed. */
  path: string;
};

export class ModelManagerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelManagerError";
  }
}

/** The folder models are kept in: the caller's choice when given, then
 *  `AGENCY_WHISPER_MODELS_DIR`, then `~/.agency/models/whisper`. */
export function resolveModelsDir(override: string | null): string {
  if (override !== null && override !== "") {
    return override;
  }
  return (
    process.env.AGENCY_WHISPER_MODELS_DIR || path.join(os.homedir(), ".agency", "models", "whisper")
  );
}

export function resolveModelPath(name: ModelName, modelsDir: string): string {
  if (!KNOWN_MODELS.includes(name)) {
    throw new ModelManagerError(
      `unknown model "${name}". Choices: ${KNOWN_MODELS.join(", ")}`,
    );
  }
  return path.join(modelsDir, `ggml-${name}.bin`);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = findPackageRoot(__dirname);

// Parse + validate lockfile text. Pulled out from loadLockfile so the
// schema-rejection branch is testable without writing to PACKAGE_ROOT.
export function parseLockfile(text: string, source = "<inline>"): Lockfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ModelManagerError(
      `failed to parse ${source}: ${(err as Error).message}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ModelManagerError(`${source} is not a JSON object`);
  }
  const schemaVersion = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (schemaVersion !== 1) {
    throw new ModelManagerError(
      `unsupported lockfile schema version ${String(schemaVersion)} in ${source}`,
    );
  }
  const models = (parsed as { models?: unknown }).models;
  if (typeof models !== "object" || models === null || Array.isArray(models)) {
    throw new ModelManagerError(
      `${source} is missing a 'models' object (got ${
        models === null ? "null" : Array.isArray(models) ? "array" : typeof models
      })`,
    );
  }
  const vad = (parsed as { vad?: unknown }).vad;
  if (typeof vad !== "object" || vad === null || Array.isArray(vad)) {
    throw new ModelManagerError(`${source} is missing a 'vad' object`);
  }
  return parsed as Lockfile;
}

export function loadLockfile(): Lockfile {
  const lockPath = path.join(PACKAGE_ROOT, "models.lock.json");
  return parseLockfile(fs.readFileSync(lockPath, "utf8"), lockPath);
}

export async function sha256OfFile(filepath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filepath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

// The voice-detection model whisper.cpp 1.7.6 ships with. Newer Silero
// versions may need a newer whisper.cpp.
export const VAD_MODEL_FILE = "ggml-silero-v5.1.2.bin";

/** The Whisper model's own file. */
export function whisperFile(model: ModelName, modelsDir: string): ModelFile {
  return { path: resolveModelPath(model, modelsDir), entry: loadLockfile().models[model] };
}

/** The voice-detection file. It lives beside the Whisper models. */
export function vadFile(modelsDir: string): ModelFile {
  return { path: path.join(modelsDir, VAD_MODEL_FILE), entry: loadLockfile().vad };
}

/** Every file a transcription needs, with the small one first. */
function neededFiles(model: ModelName, vad: boolean, modelsDir: string): ModelFile[] {
  const whisper = whisperFile(model, modelsDir);
  return vad ? [vadFile(modelsDir), whisper] : [whisper];
}

/** Installed means a file is there and has its pinned size, so a file that
 *  was cut short does not count. It does not hash the file. `agency-whisper
 *  verify` does that. */
export function isInstalled(file: ModelFile): boolean {
  const info = fs.statSync(file.path, { throwIfNoEntry: false });
  return info !== undefined && info.isFile() && info.size === file.entry.sizeBytes;
}

export function missingFiles(model: ModelName, vad: boolean, modelsDir: string): ModelFile[] {
  return neededFiles(model, vad, modelsDir).filter((file) => !isInstalled(file));
}

export function totalSize(files: ModelFile[]): number {
  return files.reduce((total, file) => total + file.entry.sizeBytes, 0);
}

/** Whether `model` and the voice-detection file are on disk. This looks at
 *  two files and never uses the network, so it is cheap to call often. */
export function modelStatus(model: ModelName, modelsDir: string | null = null): ModelStatus {
  const dir = resolveModelsDir(modelsDir);
  const files = neededFiles(model, true, dir);
  return {
    installed: files.every(isInstalled),
    sizeBytes: totalSize(files),
    source: sourcePage(whisperFile(model, dir)),
    dir,
  };
}

/** Downloads `model` and the voice-detection file, and checks both against
 *  their pinned hashes. Does nothing for a file that is already installed.
 *  A cancelled or failed download carries on from where it stopped the next
 *  time.
 *
 *  Rejects with the signal's reason when cancelled, and with a
 *  ModelDownloadError for everything else. */
export async function downloadModel(
  model: ModelName,
  modelsDir: string | null = null,
  options: DownloadModelOptions = {},
): Promise<void> {
  await downloadFiles(missingFiles(model, true, resolveModelsDir(modelsDir)), options);
}

/** Downloads each file in turn. The `bytes` events count all of them
 *  together, so a progress bar fills once. */
export async function downloadFiles(files: ModelFile[], options: DownloadOptions): Promise<void> {
  const total = totalSize(files);
  let finished = 0;
  for (const file of files) {
    const before = finished;
    const onEvent: DownloadOptions["onEvent"] = (event) => {
      options.onEvent?.(event.kind === "bytes" ? { ...event, done: before + event.done, total } : event);
    };
    const snapshot = snapshotFor(file.entry);
    await downloadPinned(snapshot, file.path, { ...options, onEvent }, (folder) => {
      fs.renameSync(path.join(folder, snapshot.files[0].path), file.path);
    });
    finished += file.entry.sizeBytes;
  }
}

const HUB_FILE_URL = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/([0-9a-f]{40})\/([^/]+)$/;

/** The downloader's name for one file in the lockfile. */
export function snapshotFor(entry: LockfileEntry): HubSnapshot {
  const match = HUB_FILE_URL.exec(entry.url);
  if (match === null) {
    throw new ModelManagerError(
      `${entry.url} is not a Hugging Face file pinned to a commit. Fix it in models.lock.json.`,
    );
  }
  const [, repo, revision, name] = match;
  return { repo, revision, files: [{ path: name, size: entry.sizeBytes, sha256: entry.sha256 }] };
}

/** The web page for the repo and commit a file comes from. */
export function sourcePage(file: ModelFile): string {
  const { repo, revision } = snapshotFor(file.entry);
  return `https://huggingface.co/${repo}/tree/${revision}`;
}
