import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { decodeToPcm, decodeWithFfmpeg } from "../src/ffmpeg.js";

const FFMPEG_LIMITS = { timeoutMs: 30_000, maxPcmBytes: 64 * 1024 * 1024 };
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

type FormatFields = {
  encoding: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
};

const WHISPER_FORMAT: FormatFields = {
  encoding: 1,
  channels: 1,
  sampleRate: 16000,
  bitsPerSample: 16,
};

/** One part of a WAV file. `declaredBytes` is the length its header claims. */
function chunk(
  id: string,
  body: Buffer,
  declaredBytes: number = body.length,
): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, "ascii");
  header.writeUInt32LE(declaredBytes, 4);
  const padding = Buffer.alloc(body.length % 2);
  return Buffer.concat([header, body, padding]);
}

function formatChunk(changes: Partial<FormatFields> = {}): Buffer {
  const format = { ...WHISPER_FORMAT, ...changes };
  const bytesPerFrame = (format.channels * format.bitsPerSample) / 8;
  const body = Buffer.alloc(16);
  body.writeUInt16LE(format.encoding, 0);
  body.writeUInt16LE(format.channels, 2);
  body.writeUInt32LE(format.sampleRate, 4);
  body.writeUInt32LE(format.sampleRate * bytesPerFrame, 8);
  body.writeUInt16LE(bytesPerFrame, 12);
  body.writeUInt16LE(format.bitsPerSample, 14);
  return chunk("fmt ", body);
}

function wavFile(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WAVE"), ...chunks]);
  return chunk("RIFF", body);
}

/** A tone that touches both ends of the 16-bit range. */
function tone(sampleCount: number): Buffer {
  const samples = Int16Array.from({ length: sampleCount }, (_, index) =>
    Math.round(Math.sin(index / 7) * 32767),
  );
  samples[0] = 32767;
  samples[1] = -32768;
  return Buffer.from(samples.buffer);
}

function withText(bytes: Buffer, offset: number, text: string): Buffer {
  const changed = Buffer.from(bytes);
  changed.write(text, offset, "ascii");
  return changed;
}

const SOUND = tone(4000);
const UNKNOWN_LENGTH = 0xffffffff;
const NOTE = chunk("LIST", Buffer.from("INFOsome text"));

// Files in Whisper's own format, some of them cut off or with a wrong length.
const READ_DIRECTLY: Record<string, Buffer> = {
  "a plain file": wavFile(formatChunk(), chunk("data", SOUND)),
  "forty seconds of sound": wavFile(
    formatChunk(),
    chunk("data", tone(640_000)),
  ),
  "other chunks before the sound": wavFile(
    formatChunk(),
    NOTE,
    chunk("junk", Buffer.from("odd")),
    chunk("data", SOUND),
  ),
  "a chunk after the sound": wavFile(formatChunk(), chunk("data", SOUND), NOTE),
  "no sound": wavFile(formatChunk(), chunk("data", Buffer.alloc(0))),
  "a length nobody filled in": wavFile(formatChunk(), chunk("data", SOUND, 0)),
  "a length marked as unknown": wavFile(
    formatChunk(),
    chunk("data", SOUND, UNKNOWN_LENGTH),
  ),
  "a length past the end of the file": wavFile(
    formatChunk(),
    chunk("data", SOUND, 999_999),
  ),
  "a cut in the middle of a sample": wavFile(
    formatChunk(),
    chunk("data", SOUND, UNKNOWN_LENGTH),
  ).subarray(0, -1),
};

// Files only ffmpeg can turn into 16 kHz mono sound, or reject.
const LEFT_TO_FFMPEG: Record<string, Buffer> = {
  "another sample rate": wavFile(
    formatChunk({ sampleRate: 48000 }),
    chunk("data", SOUND),
  ),
  "two channels": wavFile(formatChunk({ channels: 2 }), chunk("data", SOUND)),
  "8-bit samples": wavFile(
    formatChunk({ bitsPerSample: 8 }),
    chunk("data", SOUND),
  ),
  "another encoding": wavFile(
    formatChunk({ encoding: 7 }),
    chunk("data", SOUND),
  ),
  "no format": wavFile(chunk("data", SOUND)),
  "a format cut short": wavFile(
    chunk("fmt ", Buffer.alloc(0)),
    chunk("data", Buffer.alloc(0)),
  ),
  "sound that looks like a format": wavFile(
    chunk("data", Buffer.concat([formatChunk(), chunk("data", SOUND)]), 0),
  ),
  "no sound chunk": wavFile(formatChunk(), NOTE),
  "nothing after the first few bytes": wavFile(formatChunk()).subarray(0, 10),
  "more chunks than a real file has": wavFile(
    formatChunk(),
    ...Array.from({ length: 1000 }, () => chunk("junk", Buffer.alloc(0))),
    chunk("data", SOUND),
  ),
  "a big-endian WAV file": withText(READ_DIRECTLY["a plain file"], 0, "RIFX"),
  "a RIFF file that is not WAV": withText(
    READ_DIRECTLY["a plain file"],
    8,
    "AVI ",
  ),
  "a file that is not RIFF": Buffer.from(
    "ID3 this is an mp3 file, or claims to be one",
  ),
  "an empty file": Buffer.alloc(0),
};

function bytesOf(samples: Float32Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

describe("decodeToPcm on WAV files", () => {
  let folder: string;

  beforeAll(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), "whisper-wav-"));
  });

  afterAll(async () => {
    await fs.rm(folder, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function save(bytes: Buffer): Promise<string> {
    const filepath = path.join(folder, "input.wav");
    await fs.writeFile(filepath, bytes);
    return filepath;
  }

  function hideFfmpeg(): void {
    vi.stubEnv("PATH", folder);
  }

  describe.skipIf(!hasFfmpeg)("gives the samples ffmpeg gives", () => {
    it.each(Object.keys(READ_DIRECTLY))("for %s", async (name) => {
      const filepath = await save(READ_DIRECTLY[name]);
      const fromFfmpeg = await decodeWithFfmpeg(filepath, FFMPEG_LIMITS);
      const direct = await decodeToPcm(filepath);
      expect(direct.length).toBe(fromFfmpeg.length);
      expect(bytesOf(direct).equals(bytesOf(fromFfmpeg))).toBe(true);
    });
  });

  describe("needs no ffmpeg", () => {
    it.each(Object.keys(READ_DIRECTLY))("for %s", async (name) => {
      const filepath = await save(READ_DIRECTLY[name]);
      hideFfmpeg();
      await expect(decodeToPcm(filepath)).resolves.toBeInstanceOf(Float32Array);
    });
  });

  it("scales the lowest and highest samples as ffmpeg does", async () => {
    const filepath = await save(READ_DIRECTLY["a plain file"]);
    hideFfmpeg();
    const samples = await decodeToPcm(filepath);
    expect(samples.length).toBe(4000);
    expect(samples[0]).toBe(32767 / 32768);
    expect(samples[1]).toBe(-1);
  });

  describe("leaves to ffmpeg", () => {
    it.each(Object.keys(LEFT_TO_FFMPEG))("%s", async (name) => {
      const filepath = await save(LEFT_TO_FFMPEG[name]);
      hideFfmpeg();
      await expect(decodeToPcm(filepath)).rejects.toThrow(/ffmpeg not found/);
    });
  });

  it("holds the sound that is there to the cap, whatever length the file claims", async () => {
    const filepath = await save(
      READ_DIRECTLY["a length past the end of the file"],
    );
    hideFfmpeg();
    const decodedBytes = 4000 * 4;
    await expect(
      decodeToPcm(filepath, { maxPcmBytes: decodedBytes - 1 }),
    ).rejects.toThrow(/exceeded cap of 15999 bytes/);
    await expect(
      decodeToPcm(filepath, { maxPcmBytes: decodedBytes }),
    ).resolves.toHaveLength(4000);
  });
});
