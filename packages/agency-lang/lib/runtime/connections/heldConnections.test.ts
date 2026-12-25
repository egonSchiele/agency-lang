import { describe, expect, it } from "vitest";
import {
  hasScope,
  heldConnectionSchema,
  mergeHeldConnections,
  sourceOfConnection,
  type HeldConnection,
} from "./heldConnections.js";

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

  it("keeps a connection's scopes, groups and name", () => {
    const hawk: HeldConnection = {
      ...two,
      scopes: ["parent"],
      groups: ["daytona"],
      name: "Hawk",
    };
    const merged = mergeHeldConnections([], [hawk]);
    expect(merged).toEqual([hawk]);
    expect(merged[0].groups).not.toBe(hawk.groups);
  });
});

describe("a held connection from a checkpoint made before scopes", () => {
  it("reads as no scope, no group and no name", () => {
    const old = heldConnectionSchema.parse({ id: one.id, address: one.address, secret: "s1" });
    expect(hasScope(old, "parent")).toBe(false);
    expect(sourceOfConnection(old)).toEqual({
      address: one.address,
      groups: [],
      connection: one.id,
      name: one.address,
      via: [],
    });
  });
});

describe("hasScope", () => {
  it("is true only for a scope the connection was granted", () => {
    expect(hasScope({ ...one, scopes: ["parent"] }, "parent")).toBe(true);
    expect(hasScope({ ...one, scopes: [] }, "parent")).toBe(false);
  });
});

describe("sourceOfConnection", () => {
  it("names the agent, where it is, and the caller's own groups for it", () => {
    const hawk: HeldConnection = { ...two, groups: ["daytona"], name: "Hawk" };
    expect(sourceOfConnection(hawk)).toEqual({
      address: two.address,
      groups: ["daytona"],
      connection: two.id,
      name: "Hawk",
      via: [],
    });
  });
});

describe("heldConnectionSchema", () => {
  it("reads the three fields a newer checkpoint has", () => {
    const saved = { ...one, scopes: ["parent"], groups: ["daytona"], name: "Hawk" };
    expect(heldConnectionSchema.parse(saved)).toEqual(saved);
  });
});

describe("the functions a connection lends", () => {
  // In a checkpoint each is a function reference, which the reviver
  // checks. The schema only lets the list through.
  const lent = [{ name: "lookup" }] as unknown as HeldConnection["callerTools"];

  it("are kept by the schema, a copy, and a merge", () => {
    const held = { ...one, callerTools: lent };
    expect(heldConnectionSchema.parse(held).callerTools).toEqual(lent);
    const [merged] = mergeHeldConnections([], [held]);
    expect(merged.callerTools).toEqual(lent);
    expect(merged.callerTools).not.toBe(lent);
  });

  it("are left out of a connection that lends none", () => {
    expect("callerTools" in mergeHeldConnections([], [one])[0]).toBe(false);
  });
});
