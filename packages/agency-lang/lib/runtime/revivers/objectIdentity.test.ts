import { beforeEach, describe, expect, it } from "vitest";
import { AgencyFunction, type FuncParam } from "../agencyFunction.js";
import { setTagsAt, tagsAt } from "../state/shadowMetadata.js";
import { deepClone } from "../utils.js";
import {
  functionRefReviver,
  reviveNative,
  storedWithoutIds,
  taggedValueText,
  toTaggedJSON,
} from "./index.js";
import { newObjectIds, newRestoreTable, wasRestoredShared } from "./objectIds.js";

const MODULE = "lists.agency";

const param = (name: string): FuncParam => ({
  name,
  hasDefault: false,
  defaultValue: undefined,
  variadic: false,
});

function registered(name: string, params: FuncParam[] = []): AgencyFunction {
  return AgencyFunction.create(
    { name, module: MODULE, fn: () => name, params, toolDefinition: null },
    functionRefReviver.registry!,
  );
}

/** What a checkpoint file holds for `tagged`. */
const throughText = <T>(tagged: T): T => JSON.parse(JSON.stringify(tagged));

const boundValue = (fn: AgencyFunction, name: string): unknown =>
  fn.params.find((p) => p.name === name)?.boundValue;

beforeEach(() => {
  functionRefReviver.registry = {};
});

describe("writing a value with its object IDs", () => {
  it("wraps a list in a tag that carries its ID", () => {
    expect(toTaggedJSON(["milk"], newObjectIds())).toEqual({
      __nativeType: "Shared",
      id: 1,
      value: ["milk"],
    });
  });

  it("wraps a plain object and each object inside it", () => {
    const order = { items: ["bread"] };
    expect(toTaggedJSON(order, newObjectIds())).toEqual({
      __nativeType: "Shared",
      id: 1,
      value: { items: { __nativeType: "Shared", id: 2, value: ["bread"] } },
    });
  });

  it("writes the same ID for one object written twice", () => {
    const ids = newObjectIds();
    const list = ["milk"];
    const first = toTaggedJSON(list, ids) as unknown as { id: number };
    expect(first.id).toBe(1);
    expect(toTaggedJSON(list, ids)).toEqual(first);
  });

  it("gives a copy its own ID", () => {
    const ids = newObjectIds();
    const list = ["milk"];
    const first = toTaggedJSON(list, ids) as unknown as { id: number };
    const second = toTaggedJSON(deepClone(list), ids) as unknown as { id: number };
    expect(second.id).not.toBe(first.id);
  });

  it("writes today's form when given no IDs", () => {
    const order = { items: ["bread"], seen: new Set([1]) };
    expect(toTaggedJSON(order)).toEqual({
      items: ["bread"],
      seen: { __nativeType: "Set", values: [1] },
    });
  });

  it("leaves a string, a number and null as they are", () => {
    const ids = newObjectIds();
    expect(toTaggedJSON("milk", ids)).toBe("milk");
    expect(toTaggedJSON(3, ids)).toBe(3);
    expect(toTaggedJSON(null, ids)).toBe(null);
  });

  it("adds the ID to a Set's tag and leaves its values list plain", () => {
    expect(toTaggedJSON(new Set([1, 2]), newObjectIds())).toEqual({
      __nativeType: "Set",
      id: 1,
      values: [1, 2],
    });
  });

  it("gives a Map's entry pairs no ID, and the objects in them one each", () => {
    const list = ["milk"];
    expect(toTaggedJSON(new Map([["shopping", list]]), newObjectIds())).toEqual({
      __nativeType: "Map",
      id: 1,
      entries: [["shopping", { __nativeType: "Shared", id: 2, value: ["milk"] }]],
    });
  });

  it("writes a Set the same way every time", () => {
    const ids = newObjectIds();
    const seen = new Set([{ name: "milk" }]);
    expect(toTaggedJSON(seen, ids)).toEqual(toTaggedJSON(seen, ids));
  });

  it("gives a function with no bound values no ID", () => {
    const addItem = registered("addItem", [param("item")]);
    expect(toTaggedJSON(addItem, newObjectIds())).toEqual({
      __nativeType: "FunctionRef",
      name: "addItem",
      module: MODULE,
    });
  });

  it("gives a block no ID", () => {
    const block = registered("__block_3");
    expect(toTaggedJSON(block, newObjectIds())).not.toHaveProperty("id");
  });

  it("gives a function made with partial an ID, and its bound list one too", () => {
    const addItem = registered("addItem", [param("items"), param("item")]);
    const stored = toTaggedJSON(addItem.partial({ items: ["bread"] }), newObjectIds()) as any;
    expect(stored.id).toBe(1);
    const bound = stored.params.find((p: FuncParam) => p.name === "items");
    expect(bound.boundValue).toEqual({ __nativeType: "Shared", id: 2, value: ["bread"] });
  });

  it("looks an object with a toJSON method up by the object, not by what toJSON returned", () => {
    class Order {
      toJSON() {
        return { items: ["bread"] };
      }
    }
    const ids = newObjectIds();
    const order = new Order();
    const first = toTaggedJSON(order, ids) as unknown as { id: number };
    const second = toTaggedJSON(order, ids) as unknown as { id: number };
    expect(first.id).toBe(1);
    expect(second.id).toBe(1);
  });

  it("leaves what toJSON returned as it is when that is not an object", () => {
    class Label {
      toJSON() {
        return "bread";
      }
    }
    expect(toTaggedJSON(new Label(), newObjectIds())).toBe("bread");
  });

  it("refuses an object that contains itself, and names it", () => {
    const order: Record<string, unknown> = { name: "bread" };
    order.self = order;
    expect(() => toTaggedJSON(order, newObjectIds(), "order")).toThrow(
      'Cannot save "order" in a checkpoint: it contains itself.',
    );
  });

  it("refuses a Set that contains itself", () => {
    const seen = new Set<unknown>();
    seen.add(seen);
    expect(() => toTaggedJSON(seen, newObjectIds(), "seen")).toThrow(
      'Cannot save "seen" in a checkpoint: it contains itself.',
    );
  });

  /** `count` records, each in the `next` field of the one after it. */
  function chainOf(count: number) {
    let node: { next: unknown } = { next: null };
    for (let made = 1; made < count; made += 1) {
      node = { next: node };
    }
    return node;
  }

  it("refuses a value nested deeper than a restore can read, and names it", () => {
    expect(() => toTaggedJSON(chainOf(1001), newObjectIds(), "list")).toThrow(
      'Cannot save "list" in a checkpoint: it is nested too deeply.',
    );
  });

  it("writes a value at the depth limit, and a restore reads it back", () => {
    const stored = toTaggedJSON(chainOf(1000), newObjectIds(), "list");
    const text = JSON.stringify(stored);
    let node = reviveNative(JSON.parse(text), newRestoreTable()) as { next: unknown };
    let count = 1;
    while (node.next !== null) {
      node = node.next as { next: unknown };
      count += 1;
    }
    expect(count).toBe(1000);
  });

  it("writes an object held in two fields in full both times", () => {
    const list = ["milk"];
    const stored = toTaggedJSON({ first: list, second: list }, newObjectIds()) as any;
    expect(stored.value.first).toEqual({ __nativeType: "Shared", id: 2, value: ["milk"] });
    expect(stored.value.second).toEqual(stored.value.first);
  });

  it("escapes a program's own record that looks like the tag", () => {
    const record = { __nativeType: "Shared", id: 1, value: ["not a tag"] };
    const stored = throughText(toTaggedJSON(record, newObjectIds()));
    expect(reviveNative(stored, newRestoreTable())).toEqual(record);
  });
});

describe("reading values back with one table", () => {
  it("gives two variables that held one list the same list", () => {
    const ids = newObjectIds();
    const list: string[] = [];
    const stored = throughText({
      list: toTaggedJSON(list, ids),
      sameList: toTaggedJSON(list, ids),
    });
    const restored = reviveNative(stored, newRestoreTable());
    restored.sameList.push("milk");
    expect(restored.list).toEqual(["milk"]);
    expect(restored.list).toBe(restored.sameList);
  });

  it("joins values read by two calls that share a table", () => {
    const ids = newObjectIds();
    const list = ["bread"];
    const frames = throughText(toTaggedJSON(list, ids));
    const globals = throughText(toTaggedJSON({ shopping: list }, ids));
    const table = newRestoreTable();
    const fromGlobals = reviveNative(globals, table);
    expect(reviveNative(frames, table)).toBe(fromGlobals.shopping);
  });

  it("keeps two lists apart when they only look alike", () => {
    const ids = newObjectIds();
    const stored = throughText({
      first: toTaggedJSON(["milk"], ids),
      second: toTaggedJSON(["milk"], ids),
    });
    const restored = reviveNative(stored, newRestoreTable());
    expect(restored.first).not.toBe(restored.second);
  });

  it("keeps the first copy of an ID when two copies differ", () => {
    const newer = { __nativeType: "Shared", id: 7, value: ["bread", "milk"] };
    const older = { __nativeType: "Shared", id: 7, value: ["bread"] };
    const table = newRestoreTable();
    const first = reviveNative(newer, table);
    expect(reviveNative(older, table)).toBe(first);
    expect(first).toEqual(["bread", "milk"]);
  });

  it("gives two names for one Set the same Set", () => {
    const ids = newObjectIds();
    const seen = new Set(["milk"]);
    const stored = throughText({ seen: toTaggedJSON(seen, ids), again: toTaggedJSON(seen, ids) });
    const restored = reviveNative(stored, newRestoreTable());
    expect(restored.seen).toBeInstanceOf(Set);
    expect(restored.seen).toBe(restored.again);
  });

  it("joins a list bound into two functions with the variable that holds it", () => {
    const ids = newObjectIds();
    const addItem = registered("addItem", [param("items"), param("item")]);
    const countItems = registered("countItems", [param("items")]);
    const items = ["bread"];
    const stored = throughText({
      items: toTaggedJSON(items, ids),
      add: toTaggedJSON(addItem.partial({ items }), ids),
      count: toTaggedJSON(countItems.partial({ items }), ids),
    });
    const restored = reviveNative(stored, newRestoreTable()) as any;
    expect(boundValue(restored.add, "items")).toBe(restored.items);
    expect(boundValue(restored.count, "items")).toBe(restored.items);
  });

  it("keeps a field's tags and the identity of the object that holds the field", () => {
    const ids = newObjectIds();
    const order = { items: ["bread"] };
    setTagsAt(order, "items", { source: "user" });
    const stored = throughText({ order: toTaggedJSON(order, ids), same: toTaggedJSON(order, ids) });
    const restored = reviveNative(stored, newRestoreTable());
    expect(restored.order).toBe(restored.same);
    expect(tagsAt(restored.order, "items")).toEqual({ source: "user" });
  });

  it("reads a value with no tag as it does today", () => {
    expect(reviveNative({ items: ["bread"] }, newRestoreTable())).toEqual({ items: ["bread"] });
  });

  it("reads tagged values with no table, each copy by itself", () => {
    const ids = newObjectIds();
    const list = ["milk"];
    const stored = throughText({
      list: toTaggedJSON(list, ids),
      sameList: toTaggedJSON(list, ids),
    });
    const restored = reviveNative(stored);
    expect(restored).toEqual({ list: ["milk"], sameList: ["milk"] });
    expect(restored.list).not.toBe(restored.sameList);
  });

  it("records an object it met more than once as shared", () => {
    const ids = newObjectIds();
    const list = ["milk"];
    const alone = ["bread"];
    const stored = throughText({
      list: toTaggedJSON(list, ids),
      sameList: toTaggedJSON(list, ids),
      alone: toTaggedJSON(alone, ids),
    });
    const restored = reviveNative(stored, newRestoreTable());
    expect(wasRestoredShared(restored.list)).toBe(true);
    expect(wasRestoredShared(restored.alone)).toBe(false);
  });
});

describe("a stored value read without its object IDs", () => {
  it("is the value as it was stored before objects had IDs", () => {
    const order = { items: ["milk"], when: new Date(0), tags: new Set(["cold"]) };
    expect(storedWithoutIds(toTaggedJSON(order, newObjectIds()))).toEqual(toTaggedJSON(order));
  });

  it("keeps a program's own field called id", () => {
    const user = { id: 7, name: "Ada" };
    expect(storedWithoutIds(toTaggedJSON(user, newObjectIds()))).toEqual(user);
  });

  it("keeps the id field of a record the checkpoint holds escaped", () => {
    const record = { __nativeType: "Shared", id: 7, value: ["milk"] };
    expect(storedWithoutIds(toTaggedJSON(record, newObjectIds()))).toEqual(toTaggedJSON(record));
  });

  it("leaves a value stored with no IDs as it is", () => {
    const stored = toTaggedJSON({ items: ["milk"], seen: new Map([["milk", 1]]) });
    expect(storedWithoutIds(stored)).toEqual(stored);
  });

  it("leaves a live value that is not a list or a plain object as it is", () => {
    const when = new Date(0);
    expect(storedWithoutIds({ when }).when).toBe(when);
  });

  it("is what a person is shown for a stored value", () => {
    const stored = toTaggedJSON({ items: ["milk"] }, newObjectIds());
    expect(taggedValueText(stored)).toBe('{"items":["milk"]}');
  });
});
