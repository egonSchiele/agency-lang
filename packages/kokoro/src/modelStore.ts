import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { root, stat } from "agency-lang/host-lib/node/nodeFiles.js";
import type {
  DownloadOptions,
  HubFile,
  HubSnapshot,
} from "agency-lang/stdlib-lib/hubDownload.js";
import {
  readMlxModelRecord,
  writeMlxModelRecord,
} from "agency-lang/stdlib-lib/mlxModelRecord.js";
import { fileSha256 } from "agency-lang/stdlib-lib/modelVerify.js";
import { checkedModelName, LOCKFILE, snapshotFor, type ModelName } from "./lockfile.js";
import { downloadPinned } from "./pinnedDownload.js";

export type ModelStatus = {
  installed: boolean;
  /** The size of everything the model needs, whether or not it is here. */
  sizeBytes: number;
  source: string;
  /** The directory this model lives in, whether or not it is installed. */
  dir: string;
};

export type DownloadModelOptions = Pick<DownloadOptions, "onEvent" | "signal">;

/** The directory models are kept in: the caller's choice when given, then
 *  `AGENCY_KOKORO_MODELS_DIR`, then `~/.agency/models/kokoro`. */
export function resolveModelsDir(override: string | null): string {
  if (override !== null && override !== "") {
    return override;
  }
  return (
    process.env.AGENCY_KOKORO_MODELS_DIR || path.join(os.homedir(), ".agency", "models", "kokoro")
  );
}

/** Each model gets its own directory, because the downloader's record
 *  lists only the files of the last snapshot it fetched into a directory.
 *  transformers.js loads `<modelDir>/<repo>/<file>`. */
export function modelDir(model: ModelName, modelsDir: string): string {
  return path.join(modelsDir, model);
}

export function modelRepoDir(model: ModelName, modelsDir: string): string {
  return path.join(modelDir(model, modelsDir), LOCKFILE.repo);
}

/** Whether `model` is on disk. This reads one small file and looks at the
 *  size of each model file. It never uses the network, so it is cheap to
 *  call often. */
export function modelStatus(model: ModelName, modelsDir: string | null = null): ModelStatus {
  const dir = resolveModelsDir(modelsDir);
  const snapshot = snapshotFor(checkedModelName(model));
  return {
    installed: isComplete(snapshot, modelRepoDir(model, dir)),
    sizeBytes: snapshot.files.reduce((total, file) => total + file.size, 0),
    source: `https://huggingface.co/${snapshot.repo}/tree/${snapshot.revision}`,
    dir: modelDir(model, dir),
  };
}

/** Whether the downloader's record in `dir` lists every file as complete at
 *  the pinned revision, and every file is there at its pinned size. It does
 *  not hash the files. `agency-kokoro verify` does that. */
function isComplete(snapshot: HubSnapshot, dir: string): boolean {
  const record = readMlxModelRecord(dir);
  return (
    record !== null &&
    record.revision === snapshot.revision &&
    snapshot.files.every((file) => record.files[file.path]?.complete === true) &&
    filesOnDisk(dir, snapshot.files)
  );
}

function filesOnDisk(dir: string, files: HubFile[]): boolean {
  const repoRoot = root(dir);
  return files.every((file) => stat(repoRoot, file.path)?.size === file.size);
}

/** Downloads `model` and checks every file against its pinned hash. Does
 *  nothing when the model is already installed. A cancelled or failed
 *  download carries on from where it stopped the next time.
 *
 *  Rejects with the signal's reason when cancelled, and with a
 *  ModelDownloadError when the download fails. */
export async function downloadModel(
  model: ModelName,
  modelsDir: string | null = null,
  options: DownloadModelOptions = {},
): Promise<void> {
  const dir = resolveModelsDir(modelsDir);
  await downloadSnapshot(snapshotFor(checkedModelName(model)), modelRepoDir(model, dir), options);
}

/** Fetches the files that `dir` does not have, and moves each one into place.
 *  A file that is there already, such as one copied in by hand, is kept when
 *  its hash is right. Nothing else in `dir` is touched. The record is written
 *  last, so a download that stops on the way never counts as installed. */
export async function downloadSnapshot(
  snapshot: HubSnapshot,
  dir: string,
  options: DownloadOptions,
): Promise<void> {
  if (isComplete(snapshot, dir)) {
    return;
  }
  // A link to a folder on another disk. A file can only be moved on one disk,
  // so the working folder goes beside the real one.
  const home = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
  const missing = await filesToFetch(home, snapshot.files, options);
  await downloadPinned({ ...snapshot, files: missing }, home, options, (folder) => {
    if (isComplete(snapshot, home)) {
      return;
    }
    for (const file of missing) {
      const place = path.join(home, file.path);
      fs.mkdirSync(path.dirname(place), { recursive: true });
      fs.renameSync(path.join(folder, file.path), place);
    }
    recordComplete(snapshot, home);
  });
}

async function filesToFetch(
  dir: string,
  files: HubFile[],
  options: DownloadOptions,
): Promise<HubFile[]> {
  const missing: HubFile[] = [];
  for (const file of files) {
    if (await isPinnedFile(path.join(dir, file.path), file)) {
      options.onEvent?.({ kind: "adopt", path: file.path });
    } else {
      missing.push(file);
    }
  }
  return missing;
}

async function isPinnedFile(place: string, file: HubFile): Promise<boolean> {
  if (!fs.existsSync(place) || fs.statSync(place).size !== file.size) {
    return false;
  }
  try {
    return (await fileSha256(place)) === file.sha256;
  } catch (err) {
    console.warn(`Could not read ${place}, so it is downloaded again: ${(err as Error).message}`);
    return false;
  }
}

/** Writes the record that the downloader leaves beside a finished model. */
function recordComplete(snapshot: HubSnapshot, dir: string): void {
  const entries = snapshot.files.map((file) => [
    file.path,
    { size: file.size, sha256: file.sha256, complete: true },
  ]);
  writeMlxModelRecord(dir, {
    repo: snapshot.repo,
    revision: snapshot.revision,
    files: Object.fromEntries(entries),
  });
}
