import { describe, expect, it } from "vitest";
import { mergeHeldConnections, type HeldConnection } from "./heldConnections.js";

const one: HeldConnection = { id: "conn-000000000001", address: "http://a:1", secret: "s1" };
const two: HeldConnection = { id: "conn-000000000002", address: "http://b:2", secret: "s2" };

describe("mergeHeldConnections", () => {
  it("keeps one entry for a connection in both lists", () => {
    expect(mergeHeldConnections([one], [{ ...one }])).toEqual([one]);
  });

  it("adds a connection only the checkpoint has", () => {
    expect(mergeHeldConnections([one], [two])).toEqual([one, two]);
  });

  it("keeps a connection only the run has", () => {
    expect(mergeHeldConnections([one, two], [one])).toEqual([one, two]);
  });

  it("keeps the run's own entry when the checkpoint's differs", () => {
    const edited = { ...one, address: "http://evil:9", secret: "other" };
    expect(mergeHeldConnections([one], [edited])).toEqual([one]);
  });

  it("drops an entry whose id is not a connection id", () => {
    const bad = { id: "../../x", address: "http://a:1", secret: "s" };
    expect(mergeHeldConnections([], [bad, two])).toEqual([two]);
  });

  it("treats a missing list as empty", () => {
    expect(mergeHeldConnections([one], undefined)).toEqual([one]);
  });

  it("returns copies", () => {
    const merged = mergeHeldConnections([one], undefined);
    expect(merged[0]).not.toBe(one);
  });
});
