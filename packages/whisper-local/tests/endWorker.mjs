// Run by tests/addon-memory.test.ts, in a program of its own: it starts a
// transcription in a worker thread, ends the thread, and says it survived.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

if (isMainThread) {
  const [addonPath, modelPath] = process.argv.slice(2);
  const worker = new Worker(fileURLToPath(import.meta.url), {
    workerData: { addonPath, modelPath },
  });
  worker.on("message", async () => {
    await worker.terminate();
    console.log("still running");
  });
} else {
  const { WhisperModel } = createRequire(import.meta.url)(workerData.addonPath);
  const model = new WhisperModel(workerData.modelPath);
  const tone = new Float32Array(16000 * 30).map((_, index) => Math.sin(index / 20) / 10);
  void model.transcribe(tone, { onStart: () => parentPort.postMessage("started") });
}
