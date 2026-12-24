import { beforeEach, describe, expect, it, vi } from "vitest";
import { _download, _transcribe } from "../src/agency.js";
import * as modelManager from "../src/modelManager.js";
import * as transcribeModule from "../src/transcribe.js";

const cancel = new AbortController();

vi.mock("agency-lang/runtime", () => ({
  currentRun: () => ({ stack: "this run", ctx: { getAbortSignal: signalOf } }),
}));
vi.mock("../src/transcribe.js", () => ({ transcribe: vi.fn() }));
vi.mock("../src/modelManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof modelManager>()),
  downloadFiles: vi.fn(),
}));

function signalOf(stack: string): AbortSignal | undefined {
  return stack === "this run" ? cancel.signal : undefined;
}

// Cancelling an Agency run aborts its signal, so passing the signal on is
// what makes the cancel reach the download or Whisper.
describe("the functions index.agency calls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes the run's abort signal to Whisper", async () => {
    await _transcribe("a.wav", "en", "tiny.en", false, 1, "An example.", "/models");

    expect(transcribeModule.transcribe).toHaveBeenCalledWith("a.wav", "en", "tiny.en", {
      vad: false,
      beamSize: 1,
      example: "An example.",
      modelsDir: "/models",
      signal: cancel.signal,
    });
  });

  it("passes the run's abort signal to the download", async () => {
    await _download("tiny.en", true, "/no/such/folder");

    const files = modelManager.missingFiles("tiny.en", true, "/no/such/folder");
    expect(files).toHaveLength(2);
    expect(modelManager.downloadFiles).toHaveBeenCalledWith(files, { signal: cancel.signal });
  });
});
