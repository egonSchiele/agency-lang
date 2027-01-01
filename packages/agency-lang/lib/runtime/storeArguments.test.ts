import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { AgencyFunction } from "./agencyFunction.js";
import { State } from "./state/stateStack.js";
import { __storeArguments } from "./storeArguments.js";
import {
  hasShadowEntry,
  setTagsAt,
  shadow,
  tagsAt,
  tagsAtForWrite,
} from "./state/shadowMetadata.js";
import { functionRefReviver, reviveNative, toTaggedJSON } from "./revivers/index.js";
import { newObjectIds, newRestoreTable } from "./revivers/objectIds.js";

function savedFrame(args: Record<string, unknown>): State {
  const frame = new State({ args: args as Record<string, any> });
  frame.resumed = true;
  return frame;
}

class Connection {
  constructor(public url: string) {}
}

function agencyFunction(name: string): AgencyFunction {
  return new AgencyFunction({
    name,
    module: "app.agency",
    fn: () => null,
    params: [],
    toolDefinition: null,
  });
}

describe("the tags of a call's arguments", () => {
  beforeEach(() => {
    shadow.on = true;
  });

  it("are stored with each argument on a new frame", () => {
    const frame = new State();
    __storeArguments(frame, { city: "Paris", year: 2026 }, [], { city: { source: "guide" } });
    expect(tagsAt(frame.args, "city")).toEqual({ source: "guide" });
    expect(tagsAt(frame.args, "year")).toBeUndefined();
  });

  it("are copied, so a tag set in the function does not reach the caller's record", () => {
    const record = { source: "guide" };
    const frame = new State();
    __storeArguments(frame, { city: "Paris" }, [], { city: record });
    tagsAtForWrite(frame.args, "city").checked = true;
    expect(record).toEqual({ source: "guide" });
  });

  it("do not replace the tags saved with a resumed frame", () => {
    // The function tagged its parameter before it paused. The caller
    // passes the same value again on resume, with the tags it had there.
    const frame = savedFrame({ city: "Paris" });
    setTagsAt(frame.args, "city", { source: "saved" });
    __storeArguments(frame, { city: "Paris" }, [], { city: { source: "caller" } });
    expect(tagsAt(frame.args, "city")).toEqual({ source: "saved" });
  });

  it("are left out for a parameter the function fills itself after its first entry", () => {
    const frame = new State({ args: { city: "Rome" } });
    setTagsAt(frame.args, "city", { source: "checked" });
    __storeArguments(frame, { city: "Paris" }, ["city"], { city: { source: "caller" } });
    expect(frame.args.city).toBe("Rome");
    expect(tagsAt(frame.args, "city")).toEqual({ source: "checked" });
  });

  it("are none when the call has none", () => {
    const frame = new State();
    __storeArguments(frame, { city: "Paris" });
    expect(hasShadowEntry(frame.args)).toBe(false);
  });
});

describe("__storeArguments", () => {
  it("stores what was passed on a new frame", () => {
    const frame = new State();
    __storeArguments(frame, { a: 1, b: undefined });
    expect(frame.args).toEqual({ a: 1, b: undefined });
  });

  it("keeps the caller's own object when it equals the saved one", () => {
    const tasks = [{ id: 1 }];
    const frame = savedFrame({ tasks: [{ id: 1 }] });
    __storeArguments(frame, { tasks });
    expect(frame.args.tasks).toBe(tasks);
  });

  it("keeps the saved value when the two differ, argument by argument", () => {
    const when = new Date(0);
    const frame = savedFrame({ cwd: "/work/app", when: new Date(0), left: 3 });
    __storeArguments(frame, { cwd: "app", when, left: 5 });
    expect(frame.args).toEqual({ cwd: "/work/app", when, left: 3 });
    expect(frame.args.when).toBe(when);
  });

  it("keeps a live value that is passed again unchanged", () => {
    const onLine = () => "live";
    const connection = new Connection("a");
    const block = agencyFunction("__block_0");
    // What a checkpoint brings back: nothing for the function, the fields
    // of the class instance, and a stand-in for the block.
    const frame = savedFrame({
      connection: { url: "a" },
      block: agencyFunction("__block_0"),
    });
    __storeArguments(frame, { onLine, connection, block });
    expect(frame.args.onLine).toBe(onLine);
    expect(frame.args.connection).toBe(connection);
    expect(frame.args.block).toBe(block);
  });

  it("keeps the saved record when it differs, live values inside it or not", () => {
    const saved = { cmd: "safe", connection: { url: "a" }, parts: [{ url: "a" }, "safe"] };
    const frame = savedFrame({ job: saved });
    const connection = new Connection("a");
    __storeArguments(frame, {
      job: { cmd: "risky", connection, parts: [connection, "safe"] },
    });
    expect(frame.args.job).toBe(saved);
  });

  it("keeps the saved copy of a live value whose own fields changed", () => {
    const saved = { url: "a" };
    const frame = savedFrame({ connection: saved });
    __storeArguments(frame, { connection: new Connection("b") });
    expect(frame.args.connection).toBe(saved);
  });

  it("fills a first-entry-only slot once", () => {
    const frame = savedFrame({ when: "checked" });
    __storeArguments(frame, { when: "raw", other: 1 }, ["when", "other"]);
    expect(frame.args).toEqual({ when: "checked", other: 1 });
  });
});

/** `values` as a restore gives them back: one object for each object that
 *  two of the names held. */
function restored<T extends Record<string, unknown>>(values: T): T {
  const ids = newObjectIds();
  const stored: Record<string, unknown> = {};
  for (const name of Object.keys(values)) stored[name] = toTaggedJSON(values[name], ids);
  return reviveNative(JSON.parse(JSON.stringify(stored)), newRestoreTable()) as T;
}

describe("__storeArguments on a frame whose saved argument has another holder", () => {
  it("keeps the saved argument when the caller passes an equal copy", () => {
    const order = { items: ["bread"] };
    const saved = restored({ order, sameOrder: order });
    const frame = savedFrame({ order: saved.order });
    __storeArguments(frame, { order: { items: ["bread"] } });
    expect(frame.args.order).toBe(saved.sameOrder);
  });

  it("keeps the saved argument when a list inside it has another holder", () => {
    const items = ["bread"];
    const saved = restored({ order: { items }, sameItems: items });
    const frame = savedFrame({ order: saved.order });
    __storeArguments(frame, { order: { items: ["bread"] } });
    expect((frame.args.order as { items: string[] }).items).toBe(saved.sameItems);
  });

  it("keeps the passed argument when the saved one has no other holder", () => {
    const saved = restored({ order: { items: ["bread"] } });
    const frame = savedFrame({ order: saved.order });
    const passed = { items: ["bread"] };
    __storeArguments(frame, { order: passed });
    expect(frame.args.order).toBe(passed);
  });

  it("keeps the passed argument when it holds a block, shared list or not", () => {
    const items = ["bread"];
    const saved = restored({ order: { items }, sameItems: items });
    const frame = savedFrame({ order: { ...saved.order, onDone: agencyFunction("__block_0") } });
    const passed = { items: ["bread"], onDone: agencyFunction("__block_0") };
    __storeArguments(frame, { order: passed });
    expect(frame.args.order).toBe(passed);
  });

  describe("with a function inside the argument", () => {
    const registryBefore = functionRefReviver.registry;
    const registry: Record<string, AgencyFunction> = {};
    const options = { module: "app.agency", fn: () => "LIVE", params: [], toolDefinition: null };

    beforeEach(() => {
      functionRefReviver.registry = registry;
    });
    afterEach(() => {
      functionRefReviver.registry = registryBefore;
    });

    // An MCP tool is built with `new AgencyFunction`, so the registry never
    // has it, and a restore gives back a stand-in that throws when called.
    it("keeps the passed argument when a restore cannot find the function again", () => {
      const tools = [new AgencyFunction({ ...options, name: "srv__read" })];
      const saved = restored({ tools, sameTools: tools });
      const frame = savedFrame({ tools: saved.tools });
      const passed = [new AgencyFunction({ ...options, name: "srv__read" })];
      __storeArguments(frame, { tools: passed });
      expect(frame.args.tools).toBe(passed);
    });

    it("keeps the saved function when the list bound into it has another holder", () => {
      const addItem = AgencyFunction.create(
        {
          ...options,
          name: "addItem",
          params: [{ name: "items", hasDefault: false, defaultValue: undefined, variadic: false }],
        },
        registry,
      );
      const items = ["bread"];
      const again = restored({ items, sameItems: items });
      const frame = savedFrame({ add: addItem.partial({ items: again.items }) });
      __storeArguments(frame, { add: addItem.partial({ items: ["bread"] }) });
      const bound = (frame.args.add as AgencyFunction).params.find((p) => p.name === "items");
      expect(bound?.boundValue).toBe(again.sameItems);
    });

    it("keeps the saved argument when a restore finds the function again", () => {
      const read = AgencyFunction.create({ ...options, name: "read" }, registry);
      const tools = [read];
      const saved = restored({ tools, sameTools: tools });
      const frame = savedFrame({ tools: saved.tools });
      __storeArguments(frame, { tools: [read] });
      expect(frame.args.tools).toBe(saved.sameTools);
    });
  });

  it("keeps the passed argument when it holds a JavaScript function", () => {
    const items = ["bread"];
    const saved = restored({ order: { items }, sameItems: items });
    const frame = savedFrame({ order: saved.order });
    const passed = { items: ["bread"], onDone: () => null };
    __storeArguments(frame, { order: passed });
    expect(frame.args.order).toBe(passed);
  });

  it("keeps the passed argument when it is frozen, as a static is", () => {
    const users = ["ada"];
    const saved = restored({ users, sameUsers: users });
    const frame = savedFrame({ users: saved.users });
    const passed = Object.freeze(["ada"]);
    __storeArguments(frame, { users: passed });
    expect(frame.args.users).toBe(passed);
  });

  it("keeps the passed argument when it holds an object of a class that extends Set", () => {
    class OwnedTags extends Set<string> {
      owner = "ada";
    }
    const items = ["bread"];
    const saved = restored({ order: { items, tags: new Set(["cold"]) }, sameItems: items });
    const frame = savedFrame({ order: saved.order });
    const passed = { items: ["bread"], tags: new OwnedTags(["cold"]) };
    __storeArguments(frame, { order: passed });
    expect(frame.args.order).toBe(passed);
  });

  it("keeps the passed argument when it holds a class instance", () => {
    const items = ["bread"];
    const saved = restored({ order: { items, connection: { url: "db" } }, sameItems: items });
    const frame = savedFrame({ order: saved.order });
    const passed = { items: ["bread"], connection: new Connection("db") };
    __storeArguments(frame, { order: passed });
    expect(frame.args.order).toBe(passed);
  });
});
