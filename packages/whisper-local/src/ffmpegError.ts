const PCM_BYTES_PER_SECOND = 16000 * Float32Array.BYTES_PER_ELEMENT;

export class FfmpegError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FfmpegError";
  }
}

/** Both ways of decoding a file use this message, so the caller gets the
 *  same error whichever one read it. */
export function overCapMessage(maxPcmBytes: number): string {
  const seconds = Math.round(maxPcmBytes / PCM_BYTES_PER_SECOND);
  return (
    `decoded output exceeded cap of ${maxPcmBytes} bytes ` +
    `(~${seconds} seconds of audio at 16 kHz mono f32)`
  );
}
