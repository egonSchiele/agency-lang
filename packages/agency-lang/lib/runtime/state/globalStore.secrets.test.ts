import { describe, expect, it } from "vitest";
import { GlobalStore, ResumeGlobalStore } from "./globalStore.js";
import { reviveNative } from "../revivers/index.js";
import { withSecretReferences, type HeldSecret } from "./secretReferences.js";

const KEY: HeldSecret = { module: "m", name: "KEY", value: "sk-1" };
const CALL = { type: "positional" as const, args: ["API_KEY"] };

describe("GlobalStore: the record of each secret", () => {
  it("gives back what recordSecret saved, and undefined for a name it did not", () => {
    const store = new GlobalStore();
    const record = { present: true, descriptor: CALL };
    store.recordSecret("m", "KEY", record);
    expect(store.secretRecord("m", "KEY")).toEqual(record);
    expect(store.secretRecord("m", "OTHER")).toBeUndefined();
    expect(store.secretRecord("elsewhere", "KEY")).toBeUndefined();
  });

  it("keeps the records of two secrets in one module, and replaces a record saved again", () => {
    const store = new GlobalStore();
    store.recordSecret("m", "KEY", { present: false, descriptor: CALL });
    store.recordSecret("m", "SECOND", { present: true, descriptor: CALL });
    store.recordSecret("m", "KEY", { present: true, descriptor: CALL });
    expect(store.secretRecord("m", "KEY")).toEqual({ present: true, descriptor: CALL });
    expect(store.secretRecord("m", "SECOND")).toEqual({ present: true, descriptor: CALL });
  });

  it("lists only the modules that hold a secret with a value", () => {
    const store = new GlobalStore();
    expect(store.modulesWithSecrets()).toEqual([]);
    store.recordSecret("m", "KEY", { present: true, descriptor: CALL });
    store.recordSecret("m", "UNSET", { present: false, descriptor: CALL });
    store.recordSecret("empty", "UNSET", { present: false, descriptor: CALL });
    expect(store.modulesWithSecrets()).toEqual(["m"]);
  });

  it("lists the modules in the order their secrets were declared", () => {
    const store = new GlobalStore();
    store.recordSecret("second.agency", "B", { present: true, descriptor: CALL });
    store.recordSecret("first.agency", "A", { present: true, descriptor: CALL });
    expect(store.modulesWithSecrets()).toEqual(["second.agency", "first.agency"]);
    const restored = GlobalStore.fromJSON(reviveNative(store.toTaggedJSON()));
    expect(restored.modulesWithSecrets()).toEqual(["second.agency", "first.agency"]);
  });

  it("reads the secrets with a value out of a stored checkpoint", () => {
    const store = new GlobalStore();
    expect(GlobalStore.presentSecretsIn(store.toTaggedJSON())).toEqual([]);
    store.recordSecret("m", "KEY", { present: true, descriptor: CALL });
    store.recordSecret("m", "UNSET", { present: false, descriptor: CALL });
    store.recordSecret("other", "TOKEN", { present: true, descriptor: CALL });
    expect(GlobalStore.presentSecretsIn(store.toTaggedJSON())).toEqual([
      { module: "m", name: "KEY" },
      { module: "other", name: "TOKEN" },
    ]);
  });
});

describe("GlobalStore: the secrets it holds", () => {
  it("makes the value redacted, in whole and inside a longer string", () => {
    const store = new GlobalStore();
    expect(store.hasAnyRedaction()).toBe(false);
    store.holdSecret(KEY);
    expect(store.isRedacted("sk-1")).toBe(true);
    expect(store.hasAnyRedaction()).toBe(true);
    expect(store.redactContainedStrings("Bearer sk-1")).toBe("Bearer [REDACTED]");
  });

  it("is one list: a value held again for the same secret replaces the first", () => {
    const store = new GlobalStore();
    store.holdSecret(KEY);
    store.holdSecret({ ...KEY, value: "sk-2" });
    expect(store.heldSecrets()).toEqual([{ ...KEY, value: "sk-2" }]);
    expect(store.secretValues()).toEqual({ m: { KEY: "sk-2" } });
    expect(store.isRedacted("sk-1")).toBe(false);
  });

  it("does not hold an empty value", () => {
    const store = new GlobalStore();
    store.holdSecret({ ...KEY, value: "" });
    expect(store.heldSecrets()).toEqual([]);
  });

  it("does not write the list itself into what a checkpoint or a clone stores", () => {
    const store = new GlobalStore();
    store.holdSecret(KEY);
    expect(JSON.stringify(store.toTaggedJSON())).not.toContain("sk-1");
    expect(JSON.stringify(store.toJSON())).not.toContain("sk-1");
  });

  it("keeps the value out of the saved list when markRedacted is called on it afterwards", () => {
    const store = new GlobalStore();
    store.holdSecret(KEY);
    store.markRedacted("sk-1");
    expect(JSON.stringify(store.toTaggedJSON())).not.toContain("sk-1");
    expect(store.isRedacted("sk-1")).toBe(true);

    // An ordinary redacted string is saved, which is why a secret's is not.
    store.markRedacted("ordinary-text");
    expect(JSON.stringify(store.toTaggedJSON())).toContain("ordinary-text");
  });

  function declared(): GlobalStore {
    const store = new GlobalStore();
    store.set("m", "KEY", "sk-1");
    store.recordSecret("m", "KEY", { present: true, descriptor: CALL });
    store.holdSecret(KEY);
    return store;
  }

  it("is held again by a clone, which has the secret's own global", () => {
    const copy = declared().clone();
    expect(copy.heldSecrets()).toEqual([KEY]);
    expect(copy.redactContainedStrings("Bearer sk-1")).toBe("Bearer [REDACTED]");
  });

  it("is held again by a store restored from a checkpoint that has its values", () => {
    const restored = GlobalStore.fromJSON(reviveNative(declared().toTaggedJSON()));
    expect(restored.heldSecrets()).toEqual([KEY]);
  });

  it("is not held by a store read from a checkpoint that still has references", () => {
    const store = declared();
    const saved = withSecretReferences(store.toTaggedJSON(), store.heldSecrets());
    expect(JSON.stringify(saved)).not.toContain("sk-1");
    expect(GlobalStore.fromJSON(reviveNative(saved)).heldSecrets()).toEqual([]);
  });

  it("copies what a branch holds into the store the branch joins", () => {
    const parent = new GlobalStore();
    declared().copyPrimitiveRedactionsInto(parent);
    expect(parent.heldSecrets()).toEqual([KEY]);
  });
});

describe("ResumeGlobalStore: reading secrets again on a resume", () => {
  type Headers = { Authorization: unknown; Accept: string };

  /** The globals of a checkpoint in which KEY, and a record that held a
   *  copy of it, are saved as references. */
  function resumeStore(): ResumeGlobalStore {
    const store = new GlobalStore();
    store.set("m", "KEY", "sk-1");
    store.set("m", "HEADERS", { Authorization: "sk-1", Accept: "json" });
    store.set("m", "other", 5);
    store.recordSecret("m", "KEY", { present: true, descriptor: CALL });
    const saved = withSecretReferences(store.toTaggedJSON(), [KEY]);
    return ResumeGlobalStore.fromCheckpoint(reviveNative(saved));
  }

  it("refuses a read of a secret that has not been read again yet", () => {
    expect(() => resumeStore().get("m", "KEY")).toThrow(/KEY in m holds the secret KEY/);
  });

  it("refuses a read of a global that holds a copy of that secret", () => {
    expect(() => resumeStore().get("m", "HEADERS")).toThrow(/HEADERS in m holds the secret KEY/);
  });

  it("still reads an ordinary global, and the record of a secret's arguments", () => {
    const store = resumeStore();
    expect(store.get("m", "other")).toBe(5);
    expect(store.get("m", "missing")).toBeUndefined();
    expect(store.get("nowhere", "x")).toBeUndefined();
    expect(store.secretRecord("m", "KEY")).toEqual({ present: true, descriptor: CALL });
  });

  it("gives the new value to every location of a secret once it is read again", () => {
    const store = resumeStore();
    store.secretRead({ ...KEY, value: "sk-2" });
    expect(store.get("m", "KEY")).toBe("sk-2");
    const headers: Headers = store.get("m", "HEADERS");
    expect(headers).toEqual({ Authorization: "sk-2", Accept: "json" });
    expect(store.get("m", "HEADERS")).toBe(headers);
    expect(store.isRedacted("sk-2")).toBe(true);
    expect(store.valuesRead()).toEqual({ m: { KEY: "sk-2" } });
  });

  it("follows the same rule on a copy made for a fork branch", () => {
    const store = resumeStore();
    const before = store.clone();
    expect(before).toBeInstanceOf(ResumeGlobalStore);
    expect(() => before.get("m", "KEY")).toThrow(/has not\s+read again yet/);

    store.secretRead({ ...KEY, value: "sk-2" });
    // The copy shares the record of what has been read.
    expect(before.get("m", "KEY")).toBe("sk-2");
    const after = store.clone();
    expect(after.get("m", "HEADERS")).toEqual({ Authorization: "sk-2", Accept: "json" });
    expect(after.isRedacted("sk-2")).toBe(true);
  });
});
