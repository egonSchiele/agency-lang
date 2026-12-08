import { describe, expect, it } from "vitest";
import {
  hashKey,
  heldKeyHash,
  misusesListKey,
  namesHeldTwice,
  namesWithoutAHash,
  provesName,
  type HeldKeys,
} from "./provesName.js";

describe("provesName", () => {
  const keys: HeldKeys = { keys: { perry: "perry-key" }, keyHashes: {} };

  it("accepts the key held for the name", () => {
    expect(provesName(keys, "perry", "perry-key")?.by).toBe("name");
  });

  it("refuses a wrong key, no key, and an unknown name", () => {
    expect(provesName(keys, "perry", "wrong")).toBeNull();
    expect(provesName(keys, "perry", undefined)).toBeNull();
    expect(provesName(keys, "mallory", "perry-key")).toBeNull();
  });

  it("refuses an empty key, even when the held key is empty", () => {
    expect(provesName({ keys: { perry: "" }, keyHashes: {} }, "perry", "")).toBeNull();
  });

  it("does not look a name up on the prototype", () => {
    const inherited = Object.create({ perry: "perry-key" }) as Record<string, string>;
    expect(provesName({ keys: inherited, keyHashes: {} }, "perry", "perry-key")).toBeNull();
    expect(provesName({ keys: {}, keyHashes: inherited }, "perry", "perry-key")).toBeNull();
  });

  it("refuses a held value that is not a string", () => {
    const odd = { perry: 7 } as unknown as Record<string, string>;
    expect(provesName({ keys: odd, keyHashes: {} }, "perry", "7")).toBeNull();
  });
});

describe("provesName with a held hash", () => {
  const held: HeldKeys = { keys: {}, keyHashes: { perry: hashKey("perry-key") } };

  it("accepts the key whose hash is held", () => {
    expect(provesName(held, "perry", "perry-key")?.by).toBe("name");
  });

  it("refuses a wrong key, no key, and an unknown name", () => {
    expect(provesName(held, "perry", "wrong")).toBeNull();
    expect(provesName(held, "perry", undefined)).toBeNull();
    expect(provesName(held, "mallory", "perry-key")).toBeNull();
  });

  it("refuses the hash itself sent as the key", () => {
    expect(provesName(held, "perry", hashKey("perry-key"))).toBeNull();
  });

  it("does not find a name such as constructor", () => {
    expect(provesName(held, "constructor", "anything")).toBeNull();
  });

  it("refuses an empty held hash", () => {
    expect(provesName({ keys: {}, keyHashes: { perry: "" } }, "perry", "")).toBeNull();
  });
});

describe("provesName with a list key", () => {
  const held: HeldKeys = { keys: { perry: "perry-key" }, keyHashes: {}, listKey: "list-key" };

  it("matches the list key under a name that has no key of its own", () => {
    expect(provesName(held, "finn", "list-key")).toEqual({
      by: "list",
      keyHash: hashKey("list-key"),
    });
  });

  it("matches a name's own key before the list key", () => {
    expect(provesName(held, "perry", "perry-key")?.by).toBe("name");
  });

  it("never lets the list key prove a name that has a key of its own", () => {
    expect(provesName(held, "perry", "list-key")).toBeNull();
    expect(misusesListKey(held, "perry", "list-key")).toBe(true);
    expect(misusesListKey(held, "finn", "list-key")).toBe(false);
    expect(misusesListKey(held, "perry", "perry-key")).toBe(false);
  });

  it("refuses a wrong key, and matches nothing when there is no list key", () => {
    expect(provesName(held, "finn", "wrong")).toBeNull();
    expect(provesName({ keys: {}, keyHashes: {} }, "finn", "list-key")).toBeNull();
    expect(provesName({ keys: {}, keyHashes: {}, listKey: "" }, "finn", "")).toBeNull();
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
