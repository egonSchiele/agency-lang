import { hmacSha256, toHex } from "@/utils/hash.js";
import type { HostSettings } from "../host/host.js";
import { utf8ByteLength } from "../stdlib/base64.js";

// The keys and the comparison behind both signatures Agency makes: a
// checkpoint's (checkpointChecksum.ts) and a compiled program's
// (compiledProgram.ts). No Node module here: the browser bundle has it.

const KEY_ENV_VAR = "AGENCY_CHECKPOINT_KEY";
const OLD_KEYS_ENV_VAR = "AGENCY_CHECKPOINT_KEY_OLD";
const MIN_KEY_BYTES = 32;

/** Thrown only when a key is PRESENT but shorter than 32 bytes. An unset key
 *  is not an error — it means signing is off. */
export class CheckpointKeyTooShortError extends Error {
  constructor(bytes: number) {
    super(`Checkpoint key is ${bytes} bytes; at least ${MIN_KEY_BYTES} are required.`);
    this.name = "CheckpointKeyTooShortError";
  }
}

/** Read the signing key from the host's settings. null = not configured
 *  (signing off). */
export function resolveKey(settings: HostSettings): string | null {
  const raw = settings.read(KEY_ENV_VAR);
  if (raw === null || raw === "") {
    return null;
  }
  if (utf8ByteLength(raw) < MIN_KEY_BYTES) {
    throw new CheckpointKeyTooShortError(utf8ByteLength(raw));
  }
  return raw;
}

/** Retired keys accepted at verify time only: comma-separated, each subject to
 *  the same minimum length. Rotation = move the old key here, sign with a new
 *  one; outstanding checkpoints keep verifying. Nothing ever signs with these. */
export function resolveOldKeys(settings: HostSettings): string[] {
  const raw = settings.read(OLD_KEYS_ENV_VAR);
  if (raw === null || raw === "") {
    return [];
  }
  return raw.split(",").map((candidate) => {
    if (utf8ByteLength(candidate) < MIN_KEY_BYTES) {
      throw new CheckpointKeyTooShortError(utf8ByteLength(candidate));
    }
    return candidate;
  });
}

/** Whether two strings are equal, taking the same time for every pair of
 *  the same length, so the time taken says nothing about where the first
 *  difference is. The lengths are compared first; a signature is always
 *  64 hex characters, so a length mismatch gives nothing away. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

/** The signature of `text` under `key`, in hex. `domain` is a fixed label for
 *  the kind of thing signed, so a signature of one kind never passes as a
 *  signature of another. */
export function signText(domain: string, text: string, key: string): string {
  return toHex(hmacSha256(key, `${domain}\n${text}`));
}

/** Whether `signature` is the one `signText` makes under any of `keys`. */
export function signatureMatches(
  domain: string,
  text: string,
  signature: string,
  keys: string[],
): boolean {
  // Hex is hex in either case.
  const given = signature.toLowerCase();
  return keys.some((key) => constantTimeEqual(signText(domain, text, key), given));
}
