import { describe, it, expect } from "vitest";
import { countCalls, nextCall, uncountedCalls, type CalledFrom } from "./calledFrom.js";
import { claimFrameForScope, State, StateStack } from "./stateStack.js";
import { stateStackJSONSchema } from "./schemas.js";

function from(frame: State, stepPath: string, number: number | null = 0): CalledFrom {
  return { frame, stepPath, number };
}

/** A new frame claimed by `name`, as a compiled function makes one. */
function enter(stack: StateStack, name: string, calledFrom?: CalledFrom): State {
  const frame = stack.getNewState(calledFrom);
  claimFrameForScope(frame, name, "app.agency", undefined);
  return frame;
}

/** The stack as a checkpoint file gives it back, ready to resume. */
function restored(stack: StateStack): StateStack {
  const json = JSON.parse(JSON.stringify(stack.toJSON()));
  const copy = StateStack.fromJSON(stateStackJSONSchema.parse(json) as any);
  copy.deserializeMode();
  return copy;
}

describe("counting a step's calls", () => {
  it("numbers each call of the step in turn", () => {
    const frame = new State();
    const calls = countCalls(frame, "2.1");
    expect(nextCall(calls)).toEqual({ frame, stepPath: "2.1", number: 0 });
    expect(nextCall(calls)).toEqual({ frame, stepPath: "2.1", number: 1 });
  });

  it("does not number a handler's calls", () => {
    const calls = uncountedCalls();
    expect(nextCall(calls).number).toBe(null);
    expect(nextCall(calls).number).toBe(null);
  });
});

describe("the frame a resumed call gets", () => {
  it("is the saved frame of the same call, whatever order the calls arrive in", () => {
    const stack = new StateStack();
    const main = enter(stack, "main");
    const save = enter(stack, "save", from(main, "3"));
    const ask = enter(stack, "ask", from(save, "1"));
    ask.locals.where = "ask";

    const resumed = restored(stack);
    const main2 = enter(resumed, "main");
    expect(enter(resumed, "log", from(main2, "2")).resumed).toBe(false);
    const save2 = enter(resumed, "save", from(main2, "3"));
    expect(save2.resumed).toBe(true);
    expect(enter(resumed, "ask", from(save2, "1")).locals).toEqual({ where: "ask" });
  });

  it("is told apart by the caller when one function is on the stack twice", () => {
    const stack = new StateStack();
    const main = enter(stack, "main");
    const outer = enter(stack, "visit", from(main, "1"));
    const inner = enter(stack, "visit", from(outer, "1"));
    inner.locals.depth = 2;
    outer.locals.depth = 1;

    const resumed = restored(stack);
    const main2 = enter(resumed, "main");
    const outer2 = enter(resumed, "visit", from(main2, "1"));
    expect(outer2.locals.depth).toBe(1);
    expect(enter(resumed, "visit", from(outer2, "1")).locals.depth).toBe(2);
  });

  it("is each call's own when two calls were in flight from one step", () => {
    const stack = new StateStack();
    const main = enter(stack, "main");
    enter(stack, "a", from(main, "1", 0)).locals.of = "a";
    enter(stack, "b", from(main, "1", 1)).locals.of = "b";

    const resumed = restored(stack);
    const main2 = enter(resumed, "main");
    expect(enter(resumed, "a", from(main2, "1", 0)).locals.of).toBe("a");
    expect(enter(resumed, "b", from(main2, "1", 1)).locals.of).toBe("b");
  });

  it("survives a second checkpoint taken before every saved frame is taken", () => {
    const stack = new StateStack();
    const main = enter(stack, "main");
    const save = enter(stack, "save", from(main, "3"));
    enter(stack, "ask", from(save, "1")).locals.where = "ask";

    const first = restored(stack);
    enter(first, "save", from(enter(first, "main"), "3"));
    const second = restored(first);
    const save3 = enter(second, "save", from(enter(second, "main"), "3"));
    expect(enter(second, "ask", from(save3, "1")).locals).toEqual({ where: "ask" });
  });

  it("is a new one for a handler, which leaves the saved frame for its owner", () => {
    const stack = new StateStack();
    const main = enter(stack, "main");
    enter(stack, "save", from(main, "3"));

    const resumed = restored(stack);
    const main2 = enter(resumed, "main");
    const inHandler = enter(resumed, "save", nextCall(uncountedCalls()));
    expect(inHandler.resumed).toBe(false);
    resumed.release(inHandler);
    expect(enter(resumed, "save", from(main2, "3")).resumed).toBe(true);
  });

  it("is never one a handler was using when the checkpoint was taken", () => {
    const stack = new StateStack();
    enter(stack, "main");
    const check = enter(stack, "check", nextCall(uncountedCalls()));
    enter(stack, "look", from(check, "1"));

    expect(
      restored(stack)
        .toJSON()
        .stack.map((frame) => frame.scopeName),
    ).toEqual(["main"]);
  });
});

describe("a resume that makes another call", () => {
  function pausedInSave(): { stack: StateStack; main: State } {
    const stack = new StateStack();
    enter(stack, "save", from(enter(stack, "main"), "3", 1));
    const resumed = restored(stack);
    return { stack: resumed, main: enter(resumed, "main") };
  }

  it("names both functions when another call of the step comes first", () => {
    const { stack, main } = pausedInSave();
    expect(() => enter(stack, "stamp", from(main, "3", 0))).toThrow(
      /Cannot resume: `save` paused, and this step also calls `stamp`\. .*its own line/s,
    );
  });

  it("says a step called one function twice", () => {
    const { stack, main } = pausedInSave();
    expect(() => enter(stack, "save", from(main, "3", 0))).toThrow(
      /`save` paused, and this step calls `save` more than once/,
    );
  });

  it("logs the error too, since a caller can drop the failure", () => {
    const { stack, main } = pausedInSave();
    const events: unknown[] = [];
    const log = { error: (event: unknown) => events.push(event) } as any;
    const frame = stack.getNewState(from(main, "3", 0));
    expect(() => claimFrameForScope(frame, "stamp", "app.agency", log)).toThrow();
    expect(events).toEqual([expect.objectContaining({ functionName: "stamp" })]);
  });

  it("refuses a step that ended without the paused call, and only that step", () => {
    const { stack, main } = pausedInSave();
    expect(() => stack.refuseSkippedCall(main, undefined, "2")).not.toThrow();
    expect(() => stack.refuseSkippedCall(main, undefined, "3")).toThrow(/did not call it again/);
    expect(() => stack.refuseSkippedCall(main, undefined)).toThrow(/did not call it again/);
  });

  it("drops the paused call's frames with a caller that ends by an error", () => {
    const { stack, main } = pausedInSave();
    stack.release(main);
    expect(stack.toJSON().stack).toEqual([]);
  });
});
