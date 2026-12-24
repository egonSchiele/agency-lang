import { currentRun } from "agency-lang/runtime";
import {
  downloadFiles,
  missingFiles,
  resolveModelsDir,
  sourcePage,
  totalSize,
} from "./modelManager.js";
import { assertAudioFile } from "./ffmpeg.js";
import { transcribe } from "./transcribe.js";
import type { ModelName } from "./types.js";

// The functions index.agency calls. `modelsDir` is null for the default.

/** What `whisper::download` says. `needed` is false when every file is here. */
export type DownloadQuestion = {
  needed: boolean;
  /** The size of the files that are missing, which is what would be fetched. */
  sizeBytes: number;
  source: string;
  dir: string;
};

export function _downloadQuestion(
  model: ModelName,
  vad: boolean,
  modelsDir: string | null,
): DownloadQuestion {
  const dir = resolveModelsDir(modelsDir);
  const missing = missingFiles(model, vad, dir);
  return {
    needed: missing.length > 0,
    sizeBytes: totalSize(missing),
    // The Whisper model comes last, so it is the one named when both are missing.
    source: missing.map(sourcePage).pop() ?? "",
    dir,
  };
}

/** Throws before anyone is asked to approve a download for a call that
 *  cannot work. */
export async function _checkFilepath(filepath: string): Promise<void> {
  if (filepath === "") {
    throw new Error("transcribe: filepath is required");
  }
  await assertAudioFile(filepath);
}

export async function _download(
  model: ModelName,
  vad: boolean,
  modelsDir: string | null,
): Promise<void> {
  const { ctx, stack } = currentRun();
  await downloadFiles(missingFiles(model, vad, resolveModelsDir(modelsDir)), {
    signal: ctx.getAbortSignal(stack),
  });
}

export async function _transcribe(
  filepath: string,
  language: string,
  model: ModelName,
  vad: boolean,
  beamSize: number,
  example: string,
  modelsDir: string | null,
): Promise<string> {
  const { ctx, stack } = currentRun();
  const signal = ctx.getAbortSignal(stack);
  return transcribe(filepath, language, model, { vad, beamSize, example, modelsDir, signal });
}
