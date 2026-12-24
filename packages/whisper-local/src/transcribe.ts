import { decodeToPcm } from "./ffmpeg.js";
import { ensureModel, ensureVadModel } from "./modelManager.js";
import { loadAddon } from "./addon.js";
import { acquireHandle, isCached } from "./handleCache.js";
import type { ModelName } from "./types.js";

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
};

export async function transcribe(
  filepath: string,
  language: string = "",
  model: ModelName = "base.en",
  { vad = true, beamSize = 5, example = "" }: TranscribeOptions = {},
): Promise<string> {
  if (!filepath) {
    throw new Error("transcribe: filepath is required");
  }
  const modelPath = await ensureModel(model);
  const vadModelPath = vad ? await ensureVadModel() : undefined;
  const instance = acquireHandle(modelPath, () => {
    const { WhisperModel } = loadAddon();
    return new WhisperModel(modelPath);
  });
  // If caching is disabled (AGENCY_WHISPER_HANDLE_CACHE_MAX=0), the instance
  // is not in the cache; we must free it ourselves once the transcribe
  // resolves so the underlying whisper_context isn't leaked.
  const owned = !isCached(modelPath);
  try {
    const pcm = await decodeToPcm(filepath);
    const segments = await instance.transcribe(pcm, {
      language,
      translate: false,
      vadModelPath,
      beamSize,
      initialPrompt: example,
    });
    return segments.join("").trim();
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
