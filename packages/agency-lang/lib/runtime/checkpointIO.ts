import { z } from "zod";
import { defaultHost } from "#default-host";
import type { HostSettings } from "../host/host.js";
import { decodeBase64Strict, encodeBase64 } from "../stdlib/base64.js";
import type { Interrupt } from "./interrupts.js";
import type { SignableCheckpoint } from "./checkpointChecksum.js";
import { Checkpoint } from "./state/checkpointStore.js";

const KEY = "AGENCY_CHECKPOINT_ENCRYPTION_KEY";
const FORMAT = "agency.checkpoint.aes-256-gcm.v1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const encoder = new TextEncoder();
const additionalData = encoder.encode(FORMAT);

const envelope = z.strictObject({
  encryptedCheckpoint: z.literal(FORMAT),
  nonce: z.string(),
  ciphertext: z.string(),
});
type Envelope = z.infer<typeof envelope>;

function encryptionKey(settings: HostSettings): string | null {
  const key = settings.read(KEY);
  if (key !== null && !/^[a-fA-F0-9]{64}$/.test(key)) {
    throw new Error(`${KEY} must contain exactly 64 hexadecimal characters.`);
  }
  return key;
}

function keyFor(hex: string, usage: KeyUsage) {
  const bytes = Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

async function seal(value: unknown, key: string | null): Promise<Envelope> {
  if (key === null) {
    throw new Error(`Set ${KEY} to encrypt checkpoints.`);
  }
  // Validate without rewriting any signed fields in the caller's JSON.
  checked(value);
  const bytes = encoder.encode(JSON.stringify(value));
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    await keyFor(key, "encrypt"),
    bytes,
  );
  return {
    encryptedCheckpoint: FORMAT,
    nonce: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(ciphertext)),
  };
}

function decode(text: string) {
  const bytes = new Uint8Array(decodeBase64Strict(text));
  if (encodeBase64(bytes) !== text) {
    throw new Error("Invalid checkpoint encoding.");
  }
  return bytes;
}

function hasEnvelopeMarker(value: unknown): boolean {
  return typeof value === "object" && value !== null && "encryptedCheckpoint" in value;
}

async function open(value: unknown, key: string | null): Promise<Checkpoint> {
  if (!hasEnvelopeMarker(value)) {
    throw new Error("Expected an encrypted checkpoint. Plaintext checkpoints are not accepted.");
  }
  if (key === null) {
    throw new Error(`This checkpoint is encrypted. Set ${KEY} to decrypt it.`);
  }
  const parsed = envelope.safeParse(value);
  if (!parsed.success) {
    throw new Error("Invalid or unsupported encrypted checkpoint.");
  }
  const iv = decode(parsed.data.nonce);
  const ciphertext = decode(parsed.data.ciphertext);
  if (iv.length !== NONCE_BYTES || ciphertext.length <= TAG_BYTES) {
    throw new Error("Invalid encrypted checkpoint.");
  }
  try {
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData },
      await keyFor(key, "decrypt"),
      ciphertext,
    );
    return checked(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw new Error(
      "Unable to decrypt checkpoint. The key is incorrect or the checkpoint was modified.",
    );
  }
}

function checked(value: unknown): Checkpoint {
  const checkpoint = Checkpoint.fromJSON(value);
  if (!checkpoint) {
    throw new Error("Expected a valid Agency checkpoint.");
  }
  return checkpoint;
}

/** Explicit public API: never silently export plaintext. */
export async function exportCheckpoint(
  checkpoint: SignableCheckpoint,
  settings = defaultHost().settings,
): Promise<Envelope> {
  return seal(checkpoint, encryptionKey(settings));
}

/** Authentication is separate from the optional signature check at resume. */
export async function importCheckpoint(
  value: unknown,
  settings = defaultHost().settings,
): Promise<Checkpoint> {
  return open(value, encryptionKey(settings));
}

/** Agency-owned boundaries keep their existing plaintext formats only on
 * hosts without a key. Capture the setting once for the whole operation. */
export function checkpointIO(settings = defaultHost().settings) {
  const key = encryptionKey(settings);
  async function exportCheckpoint(value: unknown) {
    return key === null ? value : seal(value, key);
  }
  async function importCheckpoint(value: unknown): Promise<unknown> {
    return key === null && !hasEnvelopeMarker(value) ? value : open(value, key);
  }
  async function read(value: unknown) {
    return checked(await importCheckpoint(value));
  }
  async function readText(text: string) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error("Expected a valid Agency checkpoint file.");
    }
    return read(value);
  }
  async function exportBatch(batch: Interrupt[]) {
    if (key === null) {
      return batch;
    }
    const checkpoint = await exportCheckpoint(batch[0].checkpoint);
    return batch.map((item) => ({ ...item, checkpoint }));
  }
  async function importBatch(batch: Interrupt[]) {
    if (key === null && !batch.some((item) => hasEnvelopeMarker(item.checkpoint))) {
      return batch;
    }
    const first = envelope.safeParse(batch[0]?.checkpoint);
    if (!first.success || !batch.every((item) => sameEnvelope(first.data, item.checkpoint))) {
      throw new Error("Every interrupt must carry the same encrypted checkpoint.");
    }
    const checkpoint = await read(first.data);
    return batch.map((item) => ({ ...item, checkpoint }));
  }
  return { exportCheckpoint, importCheckpoint, read, readText, exportBatch, importBatch };
}

function sameEnvelope(first: Envelope, other: unknown) {
  const parsed = envelope.safeParse(other);
  return (
    parsed.success &&
    first.nonce === parsed.data.nonce &&
    first.ciphertext === parsed.data.ciphertext
  );
}

export function assertFileTracingAllowed(settings: HostSettings) {
  if (encryptionKey(settings) !== null) {
    throw new Error(
      "Checkpoint encryption is enabled, but encrypted traces are not supported. Disable file tracing to continue.",
    );
  }
}
