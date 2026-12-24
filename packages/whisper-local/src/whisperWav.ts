import * as fs from "node:fs/promises";
import { FfmpegError, overCapMessage } from "./ffmpegError.js";

// A WAV file is a short RIFF header followed by chunks. Each chunk starts
// with a four-letter name and a length. "fmt " says how the sound is stored,
// "data" is the sound, and any other chunk holds something else, such as a
// title.
const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const FORMAT_BYTES = 16;

const PCM_ENCODING = 1;
const WHISPER_SAMPLE_RATE = 16000;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SAMPLE = 2;

// Turns a 16-bit sample into a float from -1 to 1. ffmpeg uses the same scale.
const SAMPLE_SCALE = 32768;

// A program that is stopped while recording leaves one of these as the
// length of the sound. The sound then runs to the end of the file.
const UNKNOWN_LENGTHS = [0, 0xffffffff];

// A real file has a handful of chunks. The limit keeps a file made of
// millions of empty ones from holding up the caller.
const MAX_CHUNKS = 100;

const SAMPLES_PER_READ = 512 * 1024;

type Chunk = {
  id: string;
  offset: number;
  declaredBytes: number;
};

type Sound = {
  offset: number;
  sampleCount: number;
};

/** The samples of a WAV file that is already in Whisper's format: 16 kHz,
 *  mono, 16-bit. A recording that was cut off still reads. Returns null for
 *  any other file, or when the header makes no sense, so that ffmpeg can
 *  decode the file or say what is wrong with it. */
export async function readWhisperWav(
  filepath: string,
  maxPcmBytes: number,
): Promise<Float32Array | null> {
  const file = await fs.open(filepath);
  try {
    const sound = await findSound(file);
    if (sound === null) {
      return null;
    }
    if (sound.sampleCount * Float32Array.BYTES_PER_ELEMENT > maxPcmBytes) {
      throw new FfmpegError(overCapMessage(maxPcmBytes));
    }
    return await readSamples(file, sound);
  } finally {
    await file.close();
  }
}

/** Where the sound is, or null if the file is not in Whisper's format. */
async function findSound(file: fs.FileHandle): Promise<Sound | null> {
  if (!(await isWavFile(file))) {
    return null;
  }
  const chunks = await readChunkHeaders(file);
  const format = chunks.find((chunk) => chunk.id === "fmt ");
  const data = chunks.find((chunk) => chunk.id === "data");
  if (!format || !data || !(await isWhisperFormat(file, format))) {
    return null;
  }
  const { size } = await file.stat();
  const bytesToEnd = size - data.offset;
  const soundBytes = UNKNOWN_LENGTHS.includes(data.declaredBytes)
    ? bytesToEnd
    : Math.min(data.declaredBytes, bytesToEnd);
  return {
    offset: data.offset,
    sampleCount: Math.floor(soundBytes / BYTES_PER_SAMPLE),
  };
}

async function isWavFile(file: fs.FileHandle): Promise<boolean> {
  const header = await readBytes(file, 0, RIFF_HEADER_BYTES);
  return (
    header.toString("latin1", 0, 4) === "RIFF" &&
    header.toString("latin1", 8, 12) === "WAVE"
  );
}

/** The chunks up to and including the sound. */
async function readChunkHeaders(file: fs.FileHandle): Promise<Chunk[]> {
  const chunks: Chunk[] = [];
  let position = RIFF_HEADER_BYTES;
  while (chunks.length < MAX_CHUNKS) {
    const header = await readBytes(file, position, CHUNK_HEADER_BYTES);
    if (header.length < CHUNK_HEADER_BYTES) {
      break;
    }
    const chunk = {
      id: header.toString("latin1", 0, 4),
      offset: position + CHUNK_HEADER_BYTES,
      declaredBytes: header.readUInt32LE(4),
    };
    chunks.push(chunk);
    if (chunk.id === "data") {
      break;
    }
    // A chunk with an odd length is followed by one byte of padding.
    const padding = chunk.declaredBytes % 2;
    position = chunk.offset + chunk.declaredBytes + padding;
  }
  return chunks;
}

async function isWhisperFormat(
  file: fs.FileHandle,
  chunk: Chunk,
): Promise<boolean> {
  const format = await readBytes(file, chunk.offset, FORMAT_BYTES);
  if (format.length < FORMAT_BYTES) {
    return false;
  }
  const encoding = format.readUInt16LE(0);
  const channels = format.readUInt16LE(2);
  const sampleRate = format.readUInt32LE(4);
  const bitsPerSample = format.readUInt16LE(14);
  return (
    encoding === PCM_ENCODING &&
    channels === 1 &&
    sampleRate === WHISPER_SAMPLE_RATE &&
    bitsPerSample === BITS_PER_SAMPLE
  );
}

/** Up to `length` bytes. There are fewer when the file ends first. */
async function readBytes(
  file: fs.FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(
    Buffer.alloc(length),
    0,
    length,
    position,
  );
  return buffer.subarray(0, bytesRead);
}

/** Reads the sound a piece at a time, so a long recording is not in memory
 *  twice. The samples are little-endian, as is every machine Node runs on. */
async function readSamples(
  file: fs.FileHandle,
  sound: Sound,
): Promise<Float32Array> {
  const samples = new Float32Array(sound.sampleCount);
  const piece = new Int16Array(SAMPLES_PER_READ);
  let filled = 0;
  while (filled < samples.length) {
    const wanted = Math.min(piece.length, samples.length - filled);
    const position = sound.offset + filled * BYTES_PER_SAMPLE;
    const { bytesRead } = await file.read(
      piece,
      0,
      wanted * BYTES_PER_SAMPLE,
      position,
    );
    const received = Math.floor(bytesRead / BYTES_PER_SAMPLE);
    if (received === 0) {
      // Something cut the file short after we looked at its size.
      break;
    }
    for (let index = 0; index < received; index++) {
      samples[filled + index] = piece[index] / SAMPLE_SCALE;
    }
    filled += received;
  }
  return samples.subarray(0, filled);
}
