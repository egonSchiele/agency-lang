import { defaultHost } from "#default-host";
import { canonicalize } from "@/utils/canonicalize.js";
import type { HostSettings } from "../host/host.js";
import { nativeTypeReplacer } from "./revivers/index.js";
import { resolveKey, resolveOldKeys, signatureMatches, signText } from "./signing.js";
import type { Checkpoint, CheckpointJSON } from "./state/checkpointStore.js";

/** Both shapes a checkpoint travels as: the live class instance, and the
 *  plain parsed JSON the external resume path carries. */
export type SignableCheckpoint = Checkpoint | CheckpointJSON;

const DOMAIN = "agency.checkpoint.v1";

/** The plain-object form, whichever shape it arrived in. Duck-typed on
 *  `toJSON` so this module never imports the class value (checkpointStore
 *  imports this module). */
function checkpointJson(cp: SignableCheckpoint): Record<string, unknown> {
  const maybeInstance = cp as { toJSON?: () => CheckpointJSON };
  const json = typeof maybeInstance.toJSON === "function" ? maybeInstance.toJSON() : cp;
  return { ...(json as Record<string, unknown>) };
}

/** The exact bytes the MAC is computed over: the whole checkpoint minus its
 *  own signature field, canonicalized (`canonicalize` key-sorts at every
 *  depth, so a parsed-and-reserialized checkpoint hashes identically
 *  regardless of key order), and signed under a domain tag. */
function canonicalString(cp: SignableCheckpoint): string {
  const json = checkpointJson(cp);
  delete json.signature;
  // A checkpoint is signed while it holds live values (a Date, a Set) and
  // verified after a trip through a file, where they are written in the
  // tagged form of `nativeTypeReplacer`. Both are hashed in the tagged
  // form. Hashed as they are, a live Set would hash as `{}`, whatever it
  // holds.
  const encoded: unknown = JSON.parse(JSON.stringify(json, nativeTypeReplacer));
  return canonicalize(encoded);
}

/** Embed a checksum in `cp.signature` when `settings`, the settings of the
 *  run's host, hold a key; no-op otherwise. The caller passes the host's
 *  settings because signing happens after awaits, where the current run
 *  cannot be read. */
export function signCheckpoint(cp: SignableCheckpoint, settings: HostSettings): void {
  const key = resolveKey(settings);
  if (key === null) {
    return;
  }
  cp.signature = signText(DOMAIN, canonicalString(cp), key);
}

/** True iff `cp` carries a signature valid under the configured key or one of
 *  the retired keys in AGENCY_CHECKPOINT_KEY_OLD, compared in constant time.
 *  False if the signature is absent, matches no key, or no key is configured —
 *  a stripped signature therefore reads as NOT verified (downgrade guard).
 *  The keys come from `settings`: the run's host inside the runtime, and the
 *  platform's default host (the environment, on Node) for a host that
 *  verifies a checkpoint outside any run. */
export function verifyCheckpointChecksum(
  cp: SignableCheckpoint,
  settings: HostSettings = defaultHost().settings,
): boolean {
  const key = resolveKey(settings);
  const signature = cp.signature;
  if (key === null || signature === undefined) {
    return false;
  }
  const text = canonicalString(cp);
  const matches = (keys: string[]): boolean => signatureMatches(DOMAIN, text, signature, keys);
  // The retired keys are read only when they are needed: a bad one there
  // does not stop a checkpoint signed with the current key.
  return matches([key]) || matches(resolveOldKeys(settings));
}
