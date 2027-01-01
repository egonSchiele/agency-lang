import { describe, it, expect } from "vitest";
import { reviveNative } from "../revivers/index.js";
import { GlobalStore } from "./globalStore.js";
import { State } from "./stateStack.js";
import {
  copyFieldTags,
  fieldTagsOf,
  hasShadowEntry,
  literalTags,
  objectRedaction,
  restoreFieldTags,
  returnTags,
  setObjectRedaction,
  setTagsAt,
  shadow,
  storedFieldTags,
  tagsAt,
  tagsAtForWrite,
  takeArgTags,
  type TagPass,
} from "./shadowMetadata.js";

/** What a checkpoint file holds for a stored value. */
const throughText = <T>(stored: T): T => JSON.parse(JSON.stringify(stored));

describe("the tags at a location", () => {
  it("are set, read, replaced and cleared", () => {
    const locals = { first: "Paris" };
    expect(tagsAt(locals, "first")).toBeUndefined();
    setTagsAt(locals, "first", { source: "guide" });
    expect(tagsAt(locals, "first")).toEqual({ source: "guide" });
    setTagsAt(locals, "first", { checked: true });
    expect(tagsAt(locals, "first")).toEqual({ checked: true });
    setTagsAt(locals, "first", undefined);
    expect(tagsAt(locals, "first")).toBeUndefined();
  });

  it("turn the process-wide flag on", () => {
    setTagsAt({}, "name", { source: "guide" });
    expect(shadow.on).toBe(true);
  });

  it("are cleared by an empty record", () => {
    const locals = { first: "Paris" };
    setTagsAt(locals, "first", { source: "guide" });
    setTagsAt(locals, "first", {});
    expect(tagsAt(locals, "first")).toBeUndefined();
    expect(fieldTagsOf(locals)).toBeUndefined();
    expect(hasShadowEntry(locals)).toBe(false);
  });

  it("clearing a location that has none does nothing", () => {
    const locals = { first: "Paris" };
    setTagsAt(locals, "first", undefined);
    expect(tagsAt(locals, "first")).toBeUndefined();
    expect(hasShadowEntry(locals)).toBe(false);
  });

  it("are a copy of the record they were set from", () => {
    const locals = { first: "Paris" };
    const source: Record<string, unknown> = { source: "guide" };
    setTagsAt(locals, "first", source);
    source.source = "map";
    source.extra = 1;
    expect(tagsAt(locals, "first")).toEqual({ source: "guide" });
    tagsAt(locals, "first")!.checked = true;
    expect(source).toEqual({ source: "map", extra: 1 });
  });

  it("copied from one location to another do not stay linked", () => {
    const locals = { first: "Paris", copy: "Paris" };
    setTagsAt(locals, "first", { source: "guide" });
    setTagsAt(locals, "copy", tagsAt(locals, "first"));
    tagsAtForWrite(locals, "copy").checked = true;
    expect(tagsAt(locals, "first")).toEqual({ source: "guide" });
    expect(tagsAt(locals, "copy")).toEqual({ source: "guide", checked: true });
  });

  it("belong to one key only", () => {
    const locals = { first: "Paris", second: "Paris" };
    setTagsAt(locals, "first", { source: "guide" });
    expect(tagsAt(locals, "second")).toBeUndefined();
  });

  it("have no prototype, so a tag named __proto__ is a tag", () => {
    const locals = { first: "Paris" };
    const record = tagsAtForWrite(locals, "first");
    record["__proto__"] = "a tag";
    expect(Object.getPrototypeOf(tagsAt(locals, "first")!)).toBeNull();
    expect(Object.keys(tagsAt(locals, "first")!)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("tagsAtForWrite makes the record once and returns the stored one", () => {
    const locals = { first: "Paris" };
    const record = tagsAtForWrite(locals, "first");
    record.source = "guide";
    expect(tagsAtForWrite(locals, "first")).toBe(record);
    expect(tagsAt(locals, "first")).toBe(record);
  });
});

describe("the key of a location", () => {
  it("can be __proto__", () => {
    const record = { name: "Ada" };
    setTagsAt(record, "__proto__", { source: "guide" });
    expect(tagsAt(record, "__proto__")).toEqual({ source: "guide" });
    expect(tagsAt(record, "name")).toBeUndefined();
    expect(tagsAt(record, "toString")).toBeUndefined();
    expect(Object.keys(fieldTagsOf(record)!)).toEqual(["__proto__"]);
    expect(Object.keys(storedFieldTags(record)!)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).source).toBeUndefined();
  });

  it("can be the empty string", () => {
    const record = { "": "blank" };
    setTagsAt(record, "", { source: "guide" });
    expect(tagsAt(record, "")).toEqual({ source: "guide" });
  });

  it("can be a list index, and 0 is the same key as the text 0", () => {
    const list = ["Paris", "Rome"];
    setTagsAt(list, 0, { source: "guide" });
    expect(tagsAt(list, 0)).toEqual({ source: "guide" });
    expect(tagsAt(list, "0")).toEqual({ source: "guide" });
    expect(tagsAt(list, 1)).toBeUndefined();
  });

  it("names of inherited properties have no tags", () => {
    const record = { name: "Ada" };
    setTagsAt(record, "name", { source: "guide" });
    expect(tagsAt(record, "constructor")).toBeUndefined();
    expect(tagsAt(record, "hasOwnProperty")).toBeUndefined();
  });
});

describe("the object that holds a location", () => {
  it("shares its fields' tags with every other name for it", () => {
    const order = { city: "Paris" };
    const alias = order;
    setTagsAt(order, "city", { source: "guide" });
    expect(tagsAt(alias, "city")).toEqual({ source: "guide" });
    tagsAtForWrite(alias, "city").checked = true;
    expect(tagsAt(order, "city")).toEqual({ source: "guide", checked: true });
  });

  it("shares nothing with another object that looks the same", () => {
    const order = { city: "Paris" };
    const other = { city: "Paris" };
    setTagsAt(order, "city", { source: "guide" });
    expect(tagsAt(other, "city")).toBeUndefined();
    expect(hasShadowEntry(other)).toBe(false);
  });

  it("can be frozen", () => {
    const order = Object.freeze({ city: "Paris" });
    setTagsAt(order, "city", { source: "guide" });
    tagsAtForWrite(order, "city").checked = true;
    setObjectRedaction(order, true);
    expect(tagsAt(order, "city")).toEqual({ source: "guide", checked: true });
    expect(objectRedaction(order)).toBe(true);
    expect(Object.getOwnPropertySymbols(order)).toEqual([]);
    expect(Object.keys(order)).toEqual(["city"]);
  });

  it("gets no property of its own", () => {
    const order = { city: "Paris" };
    setTagsAt(order, "city", { source: "guide" });
    expect(Reflect.ownKeys(order)).toEqual(["city"]);
    expect(JSON.stringify(order)).toBe('{"city":"Paris"}');
  });

  it("cannot be null or a primitive", () => {
    setTagsAt({}, "name", { source: "guide" });
    for (const container of [null, undefined, "Paris", 5, true]) {
      setTagsAt(container, "name", { source: "guide" });
      expect(tagsAt(container, "name")).toBeUndefined();
      expect(fieldTagsOf(container)).toBeUndefined();
      expect(storedFieldTags(container)).toBeUndefined();
      expect(objectRedaction(container)).toBeUndefined();
      expect(hasShadowEntry(container)).toBe(false);
    }
  });
});

describe("the log marker of an object", () => {
  it("is kept apart from the tags of its fields", () => {
    const creds = { pass: "hunter2" };
    expect(objectRedaction(creds)).toBeUndefined();
    setObjectRedaction(creds, true);
    expect(objectRedaction(creds)).toBe(true);
    expect(fieldTagsOf(creds)).toBeUndefined();
    expect(hasShadowEntry(creds)).toBe(true);
    setObjectRedaction(creds, "[creds]");
    expect(objectRedaction(creds)).toBe("[creds]");
  });

  it("stays when the object's field tags are cleared", () => {
    const creds = { pass: "hunter2" };
    setObjectRedaction(creds, true);
    setTagsAt(creds, "pass", { source: "env" });
    setTagsAt(creds, "pass", undefined);
    expect(objectRedaction(creds)).toBe(true);
  });
});

describe("copyFieldTags", () => {
  it("copies each field's tags to the same field of a record", () => {
    const source = { city: "Paris", country: "France", year: 2026 };
    setTagsAt(source, "city", { source: "guide" });
    setTagsAt(source, "year", { checked: true });
    const target = { ...source };
    copyFieldTags(target, source);
    expect(tagsAt(target, "city")).toEqual({ source: "guide" });
    expect(tagsAt(target, "year")).toEqual({ checked: true });
    expect(tagsAt(target, "country")).toBeUndefined();
  });

  it("gives the target its own copies", () => {
    const source = { city: "Paris" };
    setTagsAt(source, "city", { source: "guide" });
    const target = { ...source };
    copyFieldTags(target, source);
    tagsAtForWrite(target, "city").checked = true;
    expect(tagsAt(source, "city")).toEqual({ source: "guide" });
  });

  it("leaves the target's other fields as they were", () => {
    const source = { city: "Paris" };
    setTagsAt(source, "city", { source: "guide" });
    const target = { name: "Ada", ...source };
    setTagsAt(target, "name", { checked: true });
    copyFieldTags(target, source);
    expect(tagsAt(target, "name")).toEqual({ checked: true });
  });

  it("does not copy the source's log marker", () => {
    const source = { city: "Paris" };
    setObjectRedaction(source, true);
    setTagsAt(source, "city", { source: "guide" });
    const target = { ...source };
    copyFieldTags(target, source);
    expect(objectRedaction(target)).toBeUndefined();
  });

  it("copies a list's tags item by item", () => {
    const source = ["Paris", "Rome"];
    setTagsAt(source, 1, { source: "guide" });
    const target = [...source];
    copyFieldTags(target, source);
    expect(tagsAt(target, 1)).toEqual({ source: "guide" });
    expect(tagsAt(target, 0)).toBeUndefined();
  });

  it("moves a spread list's tags by where the list starts", () => {
    const source = ["Paris", "Rome"];
    setTagsAt(source, 0, { source: "guide" });
    setTagsAt(source, 1, { source: "map" });
    const target = ["Oslo", "Lima", ...source];
    copyFieldTags(target, source, 2);
    expect(tagsAt(target, 0)).toBeUndefined();
    expect(tagsAt(target, 1)).toBeUndefined();
    expect(tagsAt(target, 2)).toEqual({ source: "guide" });
    expect(tagsAt(target, 3)).toEqual({ source: "map" });
  });

  it("ignores the offset for a record", () => {
    const source = { "0": "zero" };
    setTagsAt(source, "0", { source: "guide" });
    const target = { ...source };
    copyFieldTags(target, source, 5);
    expect(tagsAt(target, "0")).toEqual({ source: "guide" });
    expect(tagsAt(target, "5")).toBeUndefined();
  });

  it("does nothing when the source has no tags", () => {
    const target = { city: "Paris" };
    copyFieldTags(target, { city: "Paris" });
    copyFieldTags(target, null);
    copyFieldTags(target, "Paris");
    expect(hasShadowEntry(target)).toBe(false);
  });
});

describe("storedFieldTags and restoreFieldTags", () => {
  it("is undefined when there is nothing to store", () => {
    expect(storedFieldTags({ city: "Paris" })).toBeUndefined();
  });

  it("round-trips through the text of a checkpoint", () => {
    const source = { city: "Paris", country: "France" };
    setTagsAt(source, "city", { source: "guide", checked: true });
    setTagsAt(source, "country", { level: 2 });
    const stored = throughText(storedFieldTags(source));
    expect(stored).toEqual({
      city: { source: "guide", checked: true },
      country: { level: 2 },
    });
    const target = { city: "Paris", country: "France" };
    restoreFieldTags(target, stored);
    expect(tagsAt(target, "city")).toEqual({ source: "guide", checked: true });
    expect(tagsAt(target, "country")).toEqual({ level: 2 });
    expect(Object.getPrototypeOf(tagsAt(target, "city")!)).toBeNull();
  });

  it("stores a copy, not the live records", () => {
    const source = { city: "Paris" };
    setTagsAt(source, "city", { source: "guide" });
    const stored = storedFieldTags(source)!;
    stored.city.source = "map";
    expect(tagsAt(source, "city")).toEqual({ source: "guide" });
    const target = { city: "Paris" };
    restoreFieldTags(target, stored);
    stored.city.source = "again";
    expect(tagsAt(target, "city")).toEqual({ source: "map" });
  });

  it("keeps a field named __proto__", () => {
    const source = { name: "Ada" };
    setTagsAt(source, "__proto__", { source: "guide" });
    const stored = throughText(storedFieldTags(source));
    const target = { name: "Ada" };
    restoreFieldTags(target, stored);
    expect(tagsAt(target, "__proto__")).toEqual({ source: "guide" });
    expect((target as Record<string, unknown>).source).toBeUndefined();
  });

  it("ignores stored data that is not a record of records", () => {
    const target = { city: "Paris" };
    restoreFieldTags(target, undefined);
    restoreFieldTags(target, null);
    restoreFieldTags(target, "tags");
    restoreFieldTags(target, { city: "not a record", country: null, year: 5 });
    expect(hasShadowEntry(target)).toBe(false);
    restoreFieldTags(null, { city: { source: "guide" } });
  });
});

describe("takeArgTags", () => {
  const frameWith = (args: Record<string, unknown>, resumed = false) => ({ args, resumed });

  it("puts each argument's tags on the new frame's argument", () => {
    const frame = frameWith({ city: "Paris", year: 2026 });
    const tagPass: TagPass = { args: { city: { source: "guide" } } };
    takeArgTags(tagPass, frame);
    expect(tagsAt(frame.args, "city")).toEqual({ source: "guide" });
    expect(tagsAt(frame.args, "year")).toBeUndefined();
  });

  it("gives the frame its own copy", () => {
    const record = { source: "guide" };
    const frame = frameWith({ city: "Paris" });
    takeArgTags({ args: { city: record } }, frame);
    tagsAtForWrite(frame.args, "city").checked = true;
    expect(record).toEqual({ source: "guide" });
  });

  it("applies once: a second frame under the same call gets nothing", () => {
    const tagPass: TagPass = { args: { city: { source: "guide" } } };
    takeArgTags(tagPass, frameWith({ city: "Paris" }));
    expect(tagPass.args).toBeUndefined();
    const second = frameWith({ city: "Rome" });
    takeArgTags(tagPass, second);
    expect(tagsAt(second.args, "city")).toBeUndefined();
  });

  it("skips a frame restored from a checkpoint, and still takes the tags", () => {
    const frame = frameWith({ city: "Paris" }, true);
    setTagsAt(frame.args, "city", { source: "saved" });
    const tagPass: TagPass = { args: { city: { source: "caller" }, year: { checked: true } } };
    takeArgTags(tagPass, frame);
    expect(tagsAt(frame.args, "city")).toEqual({ source: "saved" });
    expect(tagsAt(frame.args, "year")).toBeUndefined();
    expect(tagPass.args).toBeUndefined();
  });

  it("leaves the rest of what the call carries alone", () => {
    const holder = { first: "Paris" };
    const tagPass: TagPass = {
      args: { city: { source: "guide" } },
      subject: [holder, "first"],
      result: { kept: true },
    };
    takeArgTags(tagPass, frameWith({ city: "Paris" }));
    expect(tagPass.subject).toEqual([holder, "first"]);
    expect(tagPass.result).toEqual({ kept: true });
  });

  it("does nothing with no call tags", () => {
    const frame = frameWith({ city: "Paris" });
    takeArgTags(undefined, frame);
    takeArgTags({}, frame);
    expect(hasShadowEntry(frame.args)).toBe(false);
  });
});

describe("returnTags", () => {
  it("records a copy of the returned value's tags", () => {
    const locals = { city: "Paris" };
    setTagsAt(locals, "city", { source: "guide" });
    const tagPass: TagPass = {};
    returnTags(tagPass, tagsAt(locals, "city"));
    expect(tagPass.result).toEqual({ source: "guide" });
    expect(tagPass.result).not.toBe(tagsAt(locals, "city"));
    tagsAtForWrite(locals, "city").checked = true;
    expect(tagPass.result).toEqual({ source: "guide" });
  });

  it("clears an earlier result when the value has no tags", () => {
    const tagPass: TagPass = { result: { source: "guide" } };
    returnTags(tagPass, undefined);
    expect(tagPass.result).toBeUndefined();
  });

  it("does nothing with no call to write to", () => {
    expect(() => returnTags(undefined, { source: "guide" })).not.toThrow();
  });
});

describe("literalTags", () => {
  it("returns the literal itself after tagging its fields", () => {
    const made = { city: "Paris" };
    const result = literalTags(made, (record) => setTagsAt(record, "city", { source: "guide" }));
    expect(result).toBe(made);
    expect(tagsAt(result, "city")).toEqual({ source: "guide" });
  });

  it("returns the literal untouched when there is nothing to apply", () => {
    const made = ["Paris"];
    expect(literalTags(made, undefined)).toBe(made);
    expect(hasShadowEntry(made)).toBe(false);
  });
});

describe("a frame's tags in a checkpoint", () => {
  it("are kept for arguments and locals through toJSON and fromJSON", () => {
    const state = new State({
      args: { city: "Paris", year: 2026 },
      locals: { copy: "Paris", order: { items: ["bread"] } },
    });
    setTagsAt(state.args, "city", { source: "guide" });
    setTagsAt(state.locals, "copy", { source: "guide", checked: true });
    setTagsAt(state.locals.order, "items", { source: "user" });

    const saved = throughText(state.toJSON());
    expect(saved.argTags).toEqual({ city: { source: "guide" } });
    expect(saved.localTags).toEqual({ copy: { source: "guide", checked: true } });

    const restored = State.fromJSON(reviveNative(saved));
    expect(restored.args).toEqual({ city: "Paris", year: 2026 });
    expect(restored.locals).toEqual({ copy: "Paris", order: { items: ["bread"] } });
    expect(tagsAt(restored.args, "city")).toEqual({ source: "guide" });
    expect(tagsAt(restored.args, "year")).toBeUndefined();
    expect(tagsAt(restored.locals, "copy")).toEqual({ source: "guide", checked: true });
    expect(tagsAt(restored.locals.order, "items")).toEqual({ source: "user" });
  });

  it("are left out of the JSON when the frame has none", () => {
    const saved = new State({ args: { city: "Paris" }, locals: { copy: "Paris" } }).toJSON();
    expect("argTags" in saved).toBe(false);
    expect("localTags" in saved).toBe(false);
  });

  it("do not tie the restored frame to the saved one", () => {
    const state = new State({ locals: { copy: "Paris" } });
    setTagsAt(state.locals, "copy", { source: "guide" });
    const restored = State.fromJSON(reviveNative(throughText(state.toJSON())));
    tagsAtForWrite(restored.locals, "copy").checked = true;
    expect(tagsAt(state.locals, "copy")).toEqual({ source: "guide" });
  });
});

describe("a global variable's tags", () => {
  function storeWithTags(): GlobalStore {
    const store = new GlobalStore();
    store.set("m", "name", "Ada");
    store.set("m", "order", { items: ["bread"] });
    store.set("other", "name", "Ada");
    setTagsAt(store.moduleRecord("m"), "name", { source: "guide" });
    setTagsAt(store.get("m", "order"), "items", { source: "user" });
    return store;
  }

  function expectTags(copy: GlobalStore): void {
    expect(copy.get("m", "name")).toBe("Ada");
    expect(tagsAt(copy.moduleRecord("m"), "name")).toEqual({ source: "guide" });
    expect(tagsAt(copy.moduleRecord("m"), "order")).toBeUndefined();
    expect(tagsAt(copy.moduleRecord("other"), "name")).toBeUndefined();
    expect(tagsAt(copy.get("m", "order"), "items")).toEqual({ source: "user" });
  }

  it("are on the module's record, which is the one the store reads", () => {
    const store = new GlobalStore();
    const record = store.moduleRecord("m");
    expect(store.moduleRecord("m")).toBe(record);
    store.set("m", "name", "Ada");
    expect(record.name).toBe("Ada");
  });

  it("are kept through clone, and the clone's are its own", () => {
    const store = storeWithTags();
    const copy = store.clone();
    expect(copy.moduleRecord("m")).not.toBe(store.moduleRecord("m"));
    expectTags(copy);
    tagsAtForWrite(copy.moduleRecord("m"), "name").checked = true;
    expect(tagsAt(store.moduleRecord("m"), "name")).toEqual({ source: "guide" });
  });

  it("are kept through a checkpoint", () => {
    const store = storeWithTags();
    const saved = throughText(store.toTaggedJSON());
    expect(saved.tags).toEqual({ m: { name: { source: "guide" } } });
    expectTags(GlobalStore.fromJSON(reviveNative(saved)));
  });

  it("are left out of the JSON when no variable has one", () => {
    const store = new GlobalStore();
    store.set("m", "name", "Ada");
    expect("tags" in store.toTaggedJSON()).toBe(false);
    expect("tags" in store.toJSON()).toBe(false);
  });
});
