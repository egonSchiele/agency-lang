import { describe, expect, it } from "vitest";
import { GlobalStore } from "./globalStore.js";
import { secretTags, setTagsAt, type SecretMark } from "./shadowMetadata.js";

const MARK: SecretMark = { module: "m", name: "KEY" };

describe("GlobalStore: the record of each secret", () => {
  it("gives back what recordSecret saved, and undefined for a name it did not", () => {
    const store = new GlobalStore();
    const record = { present: true, inputs: { name: "API_KEY" } };
    store.recordSecret("m", "KEY", record);
    expect(store.secretRecord("m", "KEY")).toEqual(record);
    expect(store.secretRecord("m", "OTHER")).toBeUndefined();
    expect(store.secretRecord("elsewhere", "KEY")).toBeUndefined();
  });

  it("keeps the records of two secrets in one module, and replaces a record saved again", () => {
    const store = new GlobalStore();
    store.recordSecret("m", "KEY", { present: false, inputs: { name: "A" } });
    store.recordSecret("m", "SECOND", { present: true, inputs: { name: "B" } });
    store.recordSecret("m", "KEY", { present: true, inputs: { name: "A" } });
    expect(store.secretRecord("m", "KEY")).toEqual({ present: true, inputs: { name: "A" } });
    expect(store.secretRecord("m", "SECOND")).toEqual({ present: true, inputs: { name: "B" } });
  });

  it("lists only the modules that hold a secret with a value", () => {
    const store = new GlobalStore();
    expect(store.modulesWithSecrets()).toEqual([]);
    store.recordSecret("m", "KEY", { present: true, inputs: {} });
    store.recordSecret("m", "UNSET", { present: false, inputs: {} });
    store.recordSecret("empty", "UNSET", { present: false, inputs: {} });
    expect(store.modulesWithSecrets()).toEqual(["m"]);
  });

  it("reads the secrets with a value out of a stored checkpoint", () => {
    const store = new GlobalStore();
    expect(GlobalStore.presentSecretsIn(store.toTaggedJSON())).toEqual([]);
    store.recordSecret("m", "KEY", { present: true, inputs: { name: "API_KEY" } });
    store.recordSecret("m", "UNSET", { present: false, inputs: { name: "NOPE" } });
    store.recordSecret("other", "TOKEN", { present: true, inputs: {} });
    expect(GlobalStore.presentSecretsIn(store.toTaggedJSON())).toEqual([
      { module: "m", name: "KEY" },
      { module: "other", name: "TOKEN" },
    ]);
  });
});

describe("GlobalStore: hideSecretInLogs", () => {
  it("makes the text redacted, in whole and inside a longer string", () => {
    const store = new GlobalStore();
    expect(store.hasAnyTags()).toBe(false);
    store.hideSecretInLogs("sk-1");
    expect(store.isRedacted("sk-1")).toBe(true);
    expect(store.hasAnyTags()).toBe(true);
    const scrubbed = store.redactContainedStrings("Bearer sk-1");
    expect(scrubbed).toBe("Bearer [REDACTED]");
  });

  it("does not write the text into what a checkpoint or a clone stores", () => {
    const store = new GlobalStore();
    store.hideSecretInLogs("sk-1");
    expect(JSON.stringify(store.toTaggedJSON())).not.toContain("sk-1");
    expect(JSON.stringify(store.toJSON())).not.toContain("sk-1");
  });

  it("is still in force on a clone", () => {
    const store = new GlobalStore();
    store.hideSecretInLogs("sk-1");
    const copy = store.clone();
    expect(copy.isRedacted("sk-1")).toBe(true);
    expect(copy.redactContainedStrings("Bearer sk-1")).toBe("Bearer [REDACTED]");
  });

  it("keeps the text out of the saved list when markRedacted is called on it afterwards", () => {
    const store = new GlobalStore();
    store.hideSecretInLogs("sk-1");
    store.markRedacted("sk-1");
    expect(JSON.stringify(store.toTaggedJSON())).not.toContain("sk-1");
    expect(store.isRedacted("sk-1")).toBe(true);

    // An ordinary redacted string is saved, which is why a secret's is not.
    store.markRedacted("ordinary-text");
    expect(JSON.stringify(store.toTaggedJSON())).toContain("ordinary-text");
  });
});

describe("GlobalStore: secretValuesFor", () => {
  it("returns the value the run holds for each named secret", () => {
    const store = new GlobalStore();
    store.set("m", "KEY", "sk-1");
    store.set("other", "TOKEN", "sk-2");
    expect(
      store.secretValuesFor([
        { module: "m", name: "KEY" },
        { module: "other", name: "TOKEN" },
      ]),
    ).toEqual({ m: { KEY: "sk-1" }, other: { TOKEN: "sk-2" } });
    expect(store.secretValuesFor([])).toEqual({});
  });

  it("throws when a named secret has no string value", () => {
    const store = new GlobalStore();
    store.set("m", "KEY", null);
    expect(() => store.secretValuesFor([MARK])).toThrow(/secret KEY from m/);
    expect(() => store.secretValuesFor([{ module: "missing", name: "TOKEN" }])).toThrow(
      /secret TOKEN from missing/,
    );
  });
});

describe("GlobalStore: reading secrets again on a resume", () => {
  type Headers = { Authorization: string | null; Accept: string };

  function restoredStore(): { store: GlobalStore; headers: Headers } {
    const store = new GlobalStore();
    store.set("m", "KEY", null);
    setTagsAt(store.moduleRecord("m"), "KEY", secretTags(MARK));
    const headers: Headers = { Authorization: null, Accept: "json" };
    setTagsAt(headers, "Authorization", secretTags(MARK));
    store.set("m", "HEADERS", headers);
    store.set("m", "other", 5);
    return { store, headers };
  }

  it("refuses a read of a secret that has not been read again yet", () => {
    const { store } = restoredStore();
    store.beginRepeatPass();
    expect(() => store.get("m", "KEY")).toThrow(/KEY in m holds the secret KEY/);
  });

  it("refuses a read of a global that holds a copy of that secret", () => {
    const { store } = restoredStore();
    store.beginRepeatPass();
    expect(() => store.get("m", "HEADERS")).toThrow(/HEADERS in m holds the secret KEY/);
  });

  it("still reads an ordinary global", () => {
    const { store } = restoredStore();
    store.beginRepeatPass();
    expect(store.get("m", "other")).toBe(5);
    expect(store.get("m", "missing")).toBeUndefined();
    expect(store.get("nowhere", "x")).toBeUndefined();
  });

  it("gives the value to every location of a secret once it is read again", () => {
    const { store, headers } = restoredStore();
    store.beginRepeatPass();
    store.resolveSecret(MARK, "sk-2");
    expect(store.get("m", "KEY")).toBe("sk-2");
    expect(store.get("m", "HEADERS").Authorization).toBe("sk-2");
    expect(store.get("m", "HEADERS")).toBe(headers);
    expect(headers.Accept).toBe("json");
    expect(store.isRedacted("sk-2")).toBe(true);
  });

  it("hands the values read again to the restore when the pass ends", () => {
    const { store } = restoredStore();
    store.beginRepeatPass();
    store.resolveSecret(MARK, "sk-2");
    expect(store.endRepeatPass()).toEqual({ m: { KEY: "sk-2" } });
    // The pass is over: a second end has nothing to hand over.
    expect(store.endRepeatPass()).toEqual({});
  });

  it("refuses resolveSecret outside a pass", () => {
    const { store } = restoredStore();
    expect(() => store.resolveSecret(MARK, "sk-2")).toThrow(/outside a resume/);
    store.beginRepeatPass();
    store.endRepeatPass();
    expect(() => store.resolveSecret(MARK, "sk-2")).toThrow(/outside a resume/);
  });
});
