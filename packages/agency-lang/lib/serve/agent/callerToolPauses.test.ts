import { describe, expect, it } from "vitest";
import { CALLER_TOOL_BATCH_MAX, CALLER_TOOL_CALL_MAX } from "../../runtime/connections/messages.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import { responsesInOrder, sortPause, type CallerToolsOfRun } from "./callerToolPauses.js";

const lending: CallerToolsOfRun = {
  connectionId: "conn-0123456789ab",
  call: "call-1",
  names: ["lookup"],
  asked: 0,
};

function interrupt(id: string, effect: string, data: unknown, from?: Interrupt["from"]): Interrupt {
  const made: Interrupt = {
    type: "interrupt",
    effect,
    message: "",
    origin: "",
    interruptId: id,
    data,
    runId: "run",
  };
  return from === undefined ? made : { ...made, from };
}

const asksFor = (id: string, tool = "lookup", args: unknown = { key: "a" }) =>
  interrupt(id, "std::callerTool", { tool, args });

const failed = (error: RegExp) => ({
  type: "approve",
  value: { ok: false, error: expect.stringMatching(error), rejected: false },
});

describe("sortPause", () => {
  it("is null for a run with no caller tools, whatever it raised", () => {
    expect(sortPause(undefined, [asksFor("int-1")])).toBeNull();
  });

  it("is null for a pause that asks the caller nothing", () => {
    expect(sortPause(lending, [interrupt("int-1", "app::confirm", {})])).toBeNull();
  });

  it("sends the caller its requests, and leaves the other interrupts for the owner", () => {
    const mine = interrupt("int-2", "app::confirm", {});
    const sorted = sortPause(lending, [asksFor("int-1"), mine]);
    expect(sorted).toEqual({
      requests: [{ id: "int-1", tool: "lookup", args: { key: "a" } }],
      settled: {},
      others: [mine],
    });
  });

  it("never sends on an interrupt that another program raised", () => {
    // Raised by an agent this program called, or by a child process.
    // The caller lent its tools to this program only.
    const from = {
      name: "Owl",
      via: [],
      address: "http://other.test:8700",
      groups: [],
      connection: "conn-000000000000",
    };
    const theirs = interrupt("int-1", "std::callerTool", { tool: "lookup", args: {} }, from);
    expect(sortPause(lending, [theirs])).toBeNull();
    const sorted = sortPause(lending, [asksFor("int-2"), theirs]);
    expect(sorted?.requests.map((request) => request.id)).toEqual(["int-2"]);
    expect(sorted?.others).toEqual([theirs]);
  });

  it("never sends on an interrupt a child process handed back", () => {
    // A child process's own raise has no `from`. The runtime marks it.
    const childs: Interrupt = { ...asksFor("int-1"), fromChildProcess: true };
    expect(sortPause(lending, [childs])).toBeNull();
    const sorted = sortPause(lending, [asksFor("int-2"), childs]);
    expect(sorted?.requests.map((request) => request.id)).toEqual(["int-2"]);
    expect(sorted?.others).toEqual([childs]);
  });

  it("answers a request for a name the caller did not register, and data of another shape", () => {
    const sorted = sortPause(lending, [
      asksFor("int-1", "secrets"),
      interrupt("int-2", "std::callerTool", { tool: "lookup", args: "a" }),
      interrupt("int-3", "std::callerTool", null),
      asksFor("int-4", "__proto__"),
    ]);
    expect(sorted?.requests).toEqual([]);
    expect(sorted?.others).toEqual([]);
    for (const id of ["int-1", "int-2", "int-3", "int-4"]) {
      expect(sorted?.settled[id]).toEqual(failed(/no tool by that name/));
    }
  });

  it("sends at most a batch at once, and fails the rest", () => {
    const many = Array.from({ length: CALLER_TOOL_BATCH_MAX + 1 }, (_, index) =>
      asksFor(`int-${index}`),
    );
    const sorted = sortPause(lending, many);
    expect(sorted?.requests).toHaveLength(CALLER_TOOL_BATCH_MAX);
    expect(sorted?.settled[`int-${CALLER_TOOL_BATCH_MAX}`]).toEqual(failed(/at once/));
  });

  it("stops asking once a call has asked for its limit", () => {
    const nearly = { ...lending, asked: CALLER_TOOL_CALL_MAX - 1 };
    const sorted = sortPause(nearly, [asksFor("int-1"), asksFor("int-2")]);
    expect(sorted?.requests.map((request) => request.id)).toEqual(["int-1"]);
    expect(sorted?.settled["int-2"]).toEqual(failed(/One call asks/));
  });
});

describe("responsesInOrder", () => {
  const interrupts = [asksFor("int-1"), interrupt("int-2", "app::confirm", {})];

  it("puts each answer where its interrupt is", () => {
    const answers = { "int-2": { type: "reject" as const }, "int-1": { type: "approve" as const } };
    expect(responsesInOrder(interrupts, answers)).toEqual([
      { type: "approve" },
      { type: "reject" },
    ]);
  });

  it("is null when an interrupt has no answer", () => {
    expect(responsesInOrder(interrupts, { "int-1": { type: "approve" } })).toBeNull();
  });
});
