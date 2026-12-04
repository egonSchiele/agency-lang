import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { transcribe } from "../src/transcribe.js";
import { _clearHandleCache } from "../src/handleCache.js";

const SLOW = process.env.AGENCY_RUN_SLOW === "1";

describe.skipIf(!SLOW)("integration: real transcription", () => {
  it(
    "transcribes hello.wav with tiny.en",
    async () => {
      _clearHandleCache();
      const text = await transcribe(
        "tests/fixtures/hello.wav",
        "en",
        "tiny.en",
      );
      // The fixture says "hello" (and likely a brief greeting). Adjust the
      // regex to match the actual content of hello.wav once the implementer
      // has run the test once and observed the output. Keep it a substring
      // match, not exact equality, since whisper output is non-deterministic.
      expect(text.toLowerCase()).toMatch(/hello/);
    },
    60_000,
  );

  describe("with a long silence after the speech", () => {
    // Whisper tends to make up text for silent stretches, often one phrase
    // over and over. With VAD on (the default) the silence is cut out first.
    // tiny.en does not make text up on this file even with VAD off; large-v3
    // does on longer recordings. So this checks that VAD keeps the speech
    // and adds nothing, not that it fixes large-v3.
    let tmp: string;
    let padded: string;

    beforeAll(async () => {
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), "whisper-silence-"));
      padded = path.join(tmp, "hello-then-silence.wav");
      execFileSync("ffmpeg", [
        "-v", "error",
        "-i", "tests/fixtures/hello.wav",
        "-af", "apad=pad_dur=20",
        "-ar", "16000",
        "-ac", "1",
        padded,
      ]);
    });

    afterAll(async () => {
      await fs.rm(tmp, { recursive: true, force: true });
    });

    it(
      "transcribes the speech once and nothing after it",
      async () => {
        // Not an exact match: Whisper's punctuation can differ across
        // platforms. What matters is that nothing was added after the speech.
        const text = (await transcribe(padded, "en", "tiny.en")).toLowerCase();
        expect(text).toMatch(/hello/);
        expect(text.match(/hello/g)).toHaveLength(1);
        expect(text.length).toBeLessThan(60);
      },
      60_000,
    );
  });
});
