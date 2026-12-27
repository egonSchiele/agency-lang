import { describe, it, expect } from "vitest";
import { AgencyFunction } from "./agencyFunction.js";
import { State } from "./state/stateStack.js";
import { __storeArguments, survivesCheckpoint } from "./storeArguments.js";

function savedFrame(args: Record<string, unknown>): State {
  const frame = new State({ args: args as Record<string, any> });
  frame.resumed = true;
  return frame;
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

  it("takes a value a checkpoint cannot hold from the caller", () => {
    class Connection {
      constructor(public url: string) {}
    }
    const onLine = () => "live";
    const connection = new Connection("a");
    const block = agencyFunction("__block_0");
    const frame = savedFrame({
      onLine: undefined,
      connection: { url: "old" },
      block: agencyFunction("__block_1"),
    });
    __storeArguments(frame, { onLine, connection, block });
    expect(frame.args).toEqual({ onLine, connection, block });
  });

  it("fills a first-entry-only slot once", () => {
    const frame = savedFrame({ when: "checked" });
    __storeArguments(frame, { when: "raw", other: 1 }, ["when", "other"]);
    expect(frame.args).toEqual({ when: "checked", other: 1 });
  });
});

describe("survivesCheckpoint", () => {
  it("is true for data and for the types a checkpoint knows", () => {
    const value = {
      a: [1, "x", null, undefined, true],
      b: new Map([["k", new Set([new Date(), /x/])]]),
      c: agencyFunction("save"),
    };
    expect(survivesCheckpoint(value)).toBe(true);
  });

  it("is false when anything inside would be lost", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [() => 1, 1n, NaN, [() => 1], { at: new (class X {})() }, cycle]) {
      expect(survivesCheckpoint(value)).toBe(false);
    }
  });

  it("does not take one object used twice for a cycle", () => {
    const shared = { x: 1 };
    expect(survivesCheckpoint([shared, shared])).toBe(true);
  });
});
