import { describe, expect, it } from "vitest";
import { memoryHost } from "../host/memoryHost.js";
import { _mayReadEnv, _checkMaySetEnv } from "../stdlib/system.js";
import { makeCheckpoint } from "./checkpointTestHelpers.js";
import { signCheckpoint, verifyCheckpointChecksum } from "./checkpointChecksum.js";
import { checkpointIO, exportCheckpoint, importCheckpoint } from "./checkpointIO.js";

const name = "AGENCY_CHECKPOINT_ENCRYPTION_KEY";
const key = "ab".repeat(32);
const settings = (raw: string) => memoryHost({ variables: { [name]: raw } }).settings;
const secret = "fake-api-token";
const checkpoint = makeCheckpoint({
  headers: { Authorization: `Bearer ${secret}` },
  messages: [{ text: `token=${secret}` }],
});

describe("checkpoint boundaries", () => {
  it.each([true, false])("preserves signed=%s with and without encryption", async (signed) => {
    for (const encrypted of [true, false]) {
      const variables: Record<string, string> = {};
      if (signed) {
        variables.AGENCY_CHECKPOINT_KEY = "s".repeat(48);
      }
      if (encrypted) {
        variables[name] = key;
      }
      const host = memoryHost({ variables });
      const copy = makeCheckpoint({ secret });
      signCheckpoint(copy, host.settings);
      const io = checkpointIO(host.settings);
      const text = JSON.stringify(await io.exportCheckpoint(copy));
      expect(text.includes(secret)).toBe(!encrypted);
      const restored = await io.readText(text);
      expect(verifyCheckpointChecksum(restored, host.settings)).toBe(signed);
      expect(restored.toJSON()).toEqual(copy.toJSON());
    }
  });

  it("uses fresh nonces and never changes the live checkpoint", async () => {
    const host = settings(key);
    const first = await exportCheckpoint(checkpoint, host);
    const second = await exportCheckpoint(checkpoint.toJSON(), host);
    expect(first.nonce).not.toBe(second.nonce);
    expect(JSON.stringify(first)).not.toContain(secret);
    expect(JSON.stringify(checkpoint)).toContain(secret);
    const restored = await importCheckpoint(JSON.parse(JSON.stringify(first)), host);
    expect(restored.toJSON()).toEqual(checkpoint.toJSON());
  });

  it("rejects missing, invalid and incorrect keys, plaintext and malformed envelopes", async () => {
    const host = settings(key);
    const missing = memoryHost().settings;
    const saved = await exportCheckpoint(checkpoint, host);
    await expect(exportCheckpoint(checkpoint, missing)).rejects.toThrow(name);
    await expect(importCheckpoint(checkpoint, missing)).rejects.toThrow("encrypted");
    await expect(checkpointIO(missing).read(saved)).rejects.toThrow(name);
    await expect(checkpointIO(host).read(checkpoint)).rejects.toThrow("Plaintext");
    await expect(importCheckpoint(saved, settings("cd".repeat(32)))).rejects.toThrow("decrypt");
    for (const raw of ["", "00", "g".repeat(64)]) {
      await expect(exportCheckpoint(checkpoint, settings(raw))).rejects.toThrow(name);
    }
    const changed = saved.ciphertext.startsWith("A") ? "B" : "A";
    for (const patch of [
      { nonce: "!" },
      { nonce: "AA==" },
      { ciphertext: "" },
      { encryptedCheckpoint: "future" },
      { ciphertext: changed + saved.ciphertext.slice(1) },
      { stack: {} },
    ]) {
      await expect(importCheckpoint({ ...saved, ...patch }, host)).rejects.toThrow();
    }
  });

  it("keeps the key out of program env reads and writes", () => {
    expect(_mayReadEnv(name.toLowerCase())).toBe(false);
    expect(() => _checkMaySetEnv(name)).toThrow(/can't change/);
  });
});
