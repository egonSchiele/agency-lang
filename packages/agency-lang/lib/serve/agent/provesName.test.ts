import { describe, expect, it } from "vitest";
import {
  hashKey,
  heldKeyHash,
  namesHeldTwice,
  namesWithoutAHash,
  provesName,
  type HeldKeys,
} from "./provesName.js";

describe("provesName", () => {
  const keys: HeldKeys = { keys: { perry: "perry-key" }, keyHashes: {} };

  it("accepts the key held for the name", () => {
    expect(provesName(keys, "perry", "perry-key")).toBe(true);
  });

  it("refuses a wrong key, no key, and an unknown name", () => {
    expect(provesName(keys, "perry", "wrong")).toBe(false);
    expect(provesName(keys, "perry", undefined)).toBe(false);
    expect(provesName(keys, "mallory", "perry-key")).toBe(false);
  });

  it("refuses an empty key, even when the held key is empty", () => {
    expect(provesName({ keys: { perry: "" }, keyHashes: {} }, "perry", "")).toBe(false);
  });

  it("does not look a name up on the prototype", () => {
    const inherited = Object.create({ perry: "perry-key" }) as Record<string, string>;
    expect(provesName({ keys: inherited, keyHashes: {} }, "perry", "perry-key")).toBe(false);
    expect(provesName({ keys: {}, keyHashes: inherited }, "perry", "perry-key")).toBe(false);
  });

  it("refuses a held value that is not a string", () => {
    const odd = { perry: 7 } as unknown as Record<string, string>;
    expect(provesName({ keys: odd, keyHashes: {} }, "perry", "7")).toBe(false);
  });
});

describe("provesName with a held hash", () => {
  const held: HeldKeys = { keys: {}, keyHashes: { perry: hashKey("perry-key") } };

  it("accepts the key whose hash is held", () => {
    expect(provesName(held, "perry", "perry-key")).toBe(true);
  });

  it("refuses a wrong key, no key, and an unknown name", () => {
    expect(provesName(held, "perry", "wrong")).toBe(false);
    expect(provesName(held, "perry", undefined)).toBe(false);
    expect(provesName(held, "mallory", "perry-key")).toBe(false);
  });

  it("refuses the hash itself sent as the key", () => {
    expect(provesName(held, "perry", hashKey("perry-key"))).toBe(false);
  });

  it("does not find a name such as constructor", () => {
    expect(provesName(held, "constructor", "anything")).toBe(false);
  });

  it("refuses an empty held hash", () => {
    expect(provesName({ keys: {}, keyHashes: { perry: "" } }, "perry", "")).toBe(false);
  });
});

describe("heldKeyHash", () => {
  it("is the same for a key and for that key's hash", () => {
    const byKey = heldKeyHash({ keys: { perry: "perry-key" }, keyHashes: {} }, "perry");
    const byHash = heldKeyHash({ keys: {}, keyHashes: { perry: hashKey("perry-key") } }, "perry");
    expect(byKey).toBe(byHash);
    expect(byKey).not.toBeNull();
  });
});

describe("namesHeldTwice", () => {
  it("names a caller with both a key and a hash", () => {
    const held = { keys: { perry: "k", bmo: "k2" }, keyHashes: { perry: hashKey("k") } };
    expect(namesHeldTwice(held)).toEqual(["perry"]);
  });
});

describe("namesWithoutAHash", () => {
  it("names a caller whose value is a key, and not one whose value is a hash", () => {
    const keyHashes = { perry: "perry-key", bmo: hashKey("bmo-key"), empty: "" };
    expect(namesWithoutAHash(keyHashes)).toEqual(["perry", "empty"]);
  });

  it("refuses a hash written in capitals, which would never match", () => {
    expect(namesWithoutAHash({ perry: hashKey("k").toUpperCase() })).toEqual(["perry"]);
  });
});
