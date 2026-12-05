import { describe, expect, it } from "vitest";
import { provesName } from "./provesName.js";

describe("provesName", () => {
  const keys = { perry: "perry-key" };

  it("accepts the key held for the name", () => {
    expect(provesName(keys, "perry", "perry-key")).toBe(true);
  });

  it("refuses a wrong key, no key, and an unknown name", () => {
    expect(provesName(keys, "perry", "wrong")).toBe(false);
    expect(provesName(keys, "perry", undefined)).toBe(false);
    expect(provesName(keys, "mallory", "perry-key")).toBe(false);
  });

  it("refuses an empty key, even when the held key is empty", () => {
    expect(provesName({ perry: "" }, "perry", "")).toBe(false);
  });

  it("does not look a name up on the prototype", () => {
    const inherited = Object.create({ perry: "perry-key" }) as Record<string, string>;
    expect(provesName(inherited, "perry", "perry-key")).toBe(false);
  });

  it("refuses a held value that is not a string", () => {
    const odd = { perry: 7 } as unknown as Record<string, string>;
    expect(provesName(odd, "perry", "7")).toBe(false);
  });
});
