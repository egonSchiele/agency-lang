import { describe, it, expect } from "vitest";
import { AgencyFunction } from "./agencyFunction.js";
import { State } from "./state/stateStack.js";
import { __storeArguments } from "./storeArguments.js";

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
