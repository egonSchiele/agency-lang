import { describe, expect, it } from "vitest";
import { newObjectIds } from "../revivers/objectIds.js";
import { GlobalStore } from "./globalStore.js";
import { REMOTE_PAUSE_KEY, SUBPROCESS_PAYLOAD_KEY } from "./runtimeRecords.js";
import { State, StateStack } from "./stateStack.js";

const shared = (id: number, value: unknown) => ({ __nativeType: "Shared", id, value });

describe("a frame written with object IDs", () => {
  it("writes an argument and a local that hold one object with one ID", () => {
    const order = { name: "bread" };
    const frame = new State({ args: { order }, locals: { sameOrder: order } });
    const json = frame.toJSON(newObjectIds());
    expect(json.args.order).toEqual(shared(1, { name: "bread" }));
    expect(json.locals.sameOrder).toEqual(json.args.order);
  });

  it("leaves the records of arguments and locals unwrapped", () => {
    const frame = new State({ args: { item: "milk" }, locals: { list: [] } });
    const json = frame.toJSON(newObjectIds());
    expect(Object.keys(json.args)).toEqual(["item"]);
    expect(Object.keys(json.locals)).toEqual(["list"]);
  });

  it("writes today's form when given no IDs", () => {
    const frame = new State({ locals: { list: ["milk"] } });
    expect(frame.toJSON().locals).toEqual({ list: ["milk"] });
  });

  it("leaves out a local that is undefined, as it does with no IDs", () => {
    const frame = new State({ locals: { list: [], nothing: undefined } });
    expect(Object.keys(frame.toJSON(newObjectIds()).locals)).toEqual(["list"]);
  });

  it("gives a program's own function named runPrompt its IDs", () => {
    const list = ["milk"];
    const frame = new State({ locals: { list, sameList: list } });
    frame.scopeName = "runPrompt";
    frame.moduleId = "lists.agency";
    const json = frame.toJSON(newObjectIds());
    expect(json.locals.list).toEqual(shared(1, ["milk"]));
    expect(json.locals.sameList).toEqual(json.locals.list);
  });

  it("gives the tool loop's frame no IDs", () => {
    const frame = new State({
      locals: { removedTools: ["search"], toolNames: ["search", "read"] },
    });
    frame.scopeName = "runPrompt";
    expect(frame.toJSON(newObjectIds()).locals).toEqual({
      removedTools: ["search"],
      toolNames: ["search", "read"],
    });
  });

  it("gives a subprocess child's checkpoint no IDs", () => {
    const payload = { checkpoint: { stack: { stack: [] } } };
    const frame = new State({ locals: { [SUBPROCESS_PAYLOAD_KEY]: payload, list: [] } });
    const json = frame.toJSON(newObjectIds());
    expect(json.locals[SUBPROCESS_PAYLOAD_KEY]).toEqual(payload);
    expect(json.locals.list).toEqual(shared(1, []));
  });

  it("gives a saved draft no ID", () => {
    const frame = new State();
    frame.savedDraft = { value: ["draft"] };
    expect(frame.toJSON(newObjectIds()).savedDraft).toEqual({ value: ["draft"] });
  });

  it("names the variable that contains itself", () => {
    const order: Record<string, unknown> = { name: "bread" };
    order.self = order;
    const frame = new State({ locals: { order } });
    expect(() => frame.toJSON(newObjectIds())).toThrow(
      'Cannot save "order" in a checkpoint: it contains itself.',
    );
  });

  it("writes a finished branch's result with the ID its parent's local has", () => {
    const list = ["milk"];
    const frame = new State({
      locals: { list },
      branches: { first: { stack: new StateStack(), result: { result: list } } },
    });
    const json = frame.toJSON(newObjectIds());
    expect(json.branches!.first.result).toEqual({ result: json.locals.list });
    expect(json.locals.list).toEqual(shared(1, ["milk"]));
  });

  it("writes a branch's own globals from its store, with the IDs its frames have", () => {
    const list = ["milk"];
    const globals = new GlobalStore();
    globals.set("lists.agency", "shopping", list);
    const branch = new StateStack();
    branch.getNewState().locals = { local: list };
    const frame = new State({ branches: { first: { stack: branch, globals } } });
    const written = frame.toJSON(newObjectIds()).branches!.first;
    expect(written.globalsJSON!.store["lists.agency"].shopping).toEqual(shared(1, ["milk"]));
    expect(written.stack.stack[0].locals.local).toEqual(shared(1, ["milk"]));
  });

  it("writes a change a branch made to its globals after the checkpoint before", () => {
    const globals = new GlobalStore();
    globals.set("lists.agency", "count", 1);
    const frame = new State({ branches: { first: { stack: new StateStack(), globals } } });
    frame.toJSON(newObjectIds());
    globals.set("lists.agency", "count", 2);
    const written = frame.toJSON(newObjectIds()).branches!.first;
    expect(written.globalsJSON!.store["lists.agency"].count).toBe(2);
  });

  it("writes the globals a restore gave a branch the same way", () => {
    const list = ["milk"];
    const branch = new StateStack();
    branch.getNewState().locals = { local: list };
    const restored = { store: { "lists.agency": { shopping: list } }, initializedModules: [] };
    const frame = new State({ branches: { first: { stack: branch, globalsJSON: restored } } });
    const written = frame.toJSON(newObjectIds()).branches!.first;
    expect(written.stack.stack[0].locals.local).toEqual(shared(1, ["milk"]));
    expect(written.globalsJSON!.store["lists.agency"].shopping).toEqual(shared(1, ["milk"]));
  });

  it("gives a branch's interrupt data no ID", () => {
    const frame = new State({
      branches: { first: { stack: new StateStack(), interruptId: "1", interruptData: { q: "x" } } },
    });
    expect(frame.toJSON(newObjectIds()).branches!.first.interruptData).toEqual({ q: "x" });
  });
});

describe("a stack written with object IDs", () => {
  it("passes the IDs to its frames and to the frames of a branch", () => {
    const list = ["milk"];
    const branch = new StateStack();
    branch.getNewState().locals = { sameList: list };
    const stack = new StateStack();
    const frame = stack.getNewState();
    frame.locals = { list };
    frame.newBranch("first").stack = branch;
    const json = stack.toJSON(newObjectIds());
    expect(json.stack[0].locals.list).toEqual(shared(1, ["milk"]));
    expect(json.stack[0].branches!.first.stack.stack[0].locals.sameList).toEqual(
      json.stack[0].locals.list,
    );
  });
});

describe("the globals written with object IDs", () => {
  it("wraps each variable's value, and no record above it", () => {
    const globals = new GlobalStore();
    globals.set("lists.agency", "shopping", ["bread"]);
    const json = globals.toTaggedJSON(newObjectIds());
    expect(json.store["lists.agency"]).toEqual({ shopping: shared(1, ["bread"]) });
    expect(Array.isArray(json.initializedModules)).toBe(true);
  });

  it("gives the runtime's own module no IDs", () => {
    const globals = new GlobalStore();
    globals.restoreTokenStats({ usage: { totalTokens: 12 }, cost: { totalCost: 0.5 } });
    const json = globals.toTaggedJSON(newObjectIds());
    expect(GlobalStore.tokenStatsFromJSON(json)).toEqual({ totalTokens: 12, totalCost: 0.5 });
  });

  it("writes today's form when given no IDs", () => {
    const globals = new GlobalStore();
    globals.set("lists.agency", "shopping", ["bread"]);
    expect(globals.toTaggedJSON().store["lists.agency"]).toEqual({ shopping: ["bread"] });
  });
});

describe("the runtime's own records, written with object IDs", () => {
  it("gives a globals module the runtime owns no IDs", () => {
    const globals = new GlobalStore();
    globals.set("__agentTranscript", "messages", [{ role: "user", content: "hello" }]);
    globals.set("__fetchCache", "entries", { "https://example.com": { body: "page" } });
    expect(globals.toTaggedJSON(newObjectIds()).store).toMatchObject({
      __agentTranscript: { messages: [{ role: "user", content: "hello" }] },
      __fetchCache: { entries: { "https://example.com": { body: "page" } } },
    });
  });

  it("gives the pause a remote call is waiting on no IDs", () => {
    const pause = { interrupts: [{ interruptId: "one", effect: "std::read" }] };
    const frame = new State({ locals: { [REMOTE_PAUSE_KEY]: pause } });
    expect(frame.toJSON(newObjectIds()).locals[REMOTE_PAUSE_KEY]).toEqual(pause);
  });
});
