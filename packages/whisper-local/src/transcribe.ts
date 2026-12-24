import { throwAbortReason } from "agency-lang/stdlib-lib/speech.js";
import * as path from "node:path";
import { assertAudioFile, decodeToPcm } from "./ffmpeg.js";
import { missingFiles, resolveModelPath, resolveModelsDir, vadFile } from "./modelManager.js";
import { loadAddon, type AddonOptions, type WhisperModelInstance } from "./addon.js";
import { acquireHandle, isCached } from "./handleCache.js";
import type { ModelName } from "./types.js";

export type { DownloadEvent } from "agency-lang/stdlib-lib/hubDownload.js";
export { downloadModel, modelStatus } from "./modelManager.js";
export type { DownloadModelOptions, ModelStatus } from "./modelManager.js";
export { ModelDownloadError, type DownloadProblem } from "./pinnedDownload.js";
export type { ModelName } from "./types.js";

export type TranscribeOptions = {
  // Cut out silence with Silero voice detection before Whisper sees the
  // audio. Whisper tends to make up text, often one phrase repeated, for
  // silent stretches.
  vad?: boolean;
  // 1 for greedy decoding, 2 to 8 for beam search with that many beams.
  // Beam search is slower and repeats itself less.
  beamSize?: number;
  // A few made-up sentences written the way the transcript should look.
  // Whisper copies their punctuation and capitals. Off when empty.
  //
  // Whisper can put this text in the transcript when the audio has little
  // speech in it, or with `vad` off. It is most likely in clips under a
  // second, and has happened in clips of 8 seconds.
  example?: string;
  // The folder the models are in. Leave it out for the default.
  modelsDir?: string | null;
  // Stops the transcription. The promise then rejects with the signal's
  // reason, and the model can be used again at once.
  signal?: AbortSignal;
};

/** Transcribes an audio file. Never downloads: it rejects when the model is
 *  not on disk. */
export async function transcribe(
  filepath: string,
  language: string = "",
  model: ModelName = "base.en",
  { vad = true, beamSize = 5, example = "", modelsDir = null, signal }: TranscribeOptions = {},
): Promise<string> {
  if (!filepath) {
    throw new Error("transcribe: filepath is required");
  }
  if (signal?.aborted) {
    throwAbortReason(signal);
  }
  // First, so that nobody downloads or loads a model for a mistyped path.
  await assertAudioFile(filepath);
  const dir = resolveModelsDir(modelsDir);
  const missing = missingFiles(model, vad, dir);
  if (missing.length > 0) {
    const names = missing.map((file) => path.basename(file.path)).join(" and ");
    throw new Error(
      `whisper-local: the ${model} model is not installed. ${dir} has no complete copy of ${names}. ` +
        `Call downloadModel("${model}") first, or run: ` +
        `npx -p @agency-lang/whisper-local agency-whisper pull ${model}`,
    );
  }
  const modelPath = resolveModelPath(model, dir);
  const instance = acquireHandle(modelPath, () => {
    const { WhisperModel } = loadAddon();
    return new WhisperModel(modelPath);
  });
  // If caching is disabled (AGENCY_WHISPER_HANDLE_CACHE_MAX=0), the instance
  // is not in the cache; we must free it ourselves once the transcribe
  // resolves so the underlying whisper_context isn't leaked.
  const owned = !isCached(modelPath);
  try {
    const pcm = await decodeToPcm(filepath, { signal });
    const options = {
      language,
      translate: false,
      vadModelPath: vad ? vadFile(dir).path : undefined,
      beamSize,
      initialPrompt: example,
    };
    const segments = await transcribeUntilStopped(instance, pcm, options, signal);
    return segments.join("").trim();
  } catch (err) {
    if (signal?.aborted) {
      throwAbortReason(signal);
    }
    throw err;
  } finally {
    if (owned) {
      try {
        instance.free();
      } catch {
        // Best-effort; if the instance is still busy somehow, leave it for GC.
      }
    }
  }
}

/** Runs Whisper, and tells it to stop when `signal` aborts. This settles only
 *  after Whisper has stopped, so the caller can safely free the model then. */
async function transcribeUntilStopped(
  instance: WhisperModelInstance,
  pcm: Float32Array,
  options: AddonOptions,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  signal?.throwIfAborted();
  let stop = (): void => {};
  const onAbort = (): void => stop();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const segments = await instance.transcribe(pcm, {
      ...options,
      onStart: (stopWhisper) => {
        stop = stopWhisper;
      },
    });
    signal?.throwIfAborted();
    return segments;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
