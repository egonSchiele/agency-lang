import { describe, it as baseIt, expect } from "vitest";
import { __call, __callMethod, callForOutcome } from "./call.js";
import type { Run } from "./asyncContext.js";
import { interrupt } from "./interrupts.js";
import { Runner } from "./runner.js";
import { State, StateStack } from "./state/stateStack.js";
import { ThreadStore } from "./state/threadStore.js";
import { AgencyFunction } from "./agencyFunction.js";
import { makeMockCtx, testRun, withTestFrame } from "./__tests__/testHelpers.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

/** `fn` takes only the function's own arguments. The run every body is
 *  handed is dropped. */
function makeAgencyFn(fn: (...args: any[]) => any, name = "testFn") {
  return new AgencyFunction({
    name,
    module: "test.agency",
    fn: (_run: unknown, ...args: any[]) => fn(...args),
    params: [{ name: "x", hasDefault: false, defaultValue: undefined, variadic: false }],
    toolDefinition: null,
  });
}

describe("__call", () => {
  it("calls AgencyFunction via .invoke() with descriptor", async () => {
    const fn = makeAgencyFn(async (x: number) => ({ x }));
    const result = await __call(testRun(), fn, { type: "positional", args: [42] });
    expect(result).toEqual({ x: 42 });
  });

  it("does not forward any trailing state arg to plain TS callees", async () => {
    const seen: unknown[][] = [];
    const target = (...args: unknown[]) => {
      seen.push(args);
    };
    await __call(testRun(), target, { type: "positional", args: [1, 2] });
    expect(seen[0]).toEqual([1, 2]);
  });

  it("rejects unknown third positional via the type system", async () => {
    const fn = makeAgencyFn(async (x: number) => x);
    // @ts-expect-error — third positional was stateExtras; removed in this PR.
    await __call(testRun(), fn, { type: "positional", args: [1] }, { somethingCustom: true });
  });

  it("normalizes a Result a plain TS function built by hand", async () => {
    const foreign = { __type: "resultType", success: false, error: { code: 404 } };
    const result = (await __call(testRun(), () => foreign, {
      type: "positional",
      args: [],
    })) as any;
    expect(result.error).toBe('{"code":404}');
    expect(result.data).toEqual({});
  });

  it("normalizes a Result an AgencyFunction wrapping TS built by hand", async () => {
    const foreign = { __type: "resultType", success: false, error: { code: 404 } };
    const fn = makeAgencyFn(async () => foreign);
    const result = (await __call(testRun(), fn, { type: "positional", args: [] })) as any;
    expect(result.error).toBe('{"code":404}');
    expect(result.data).toEqual({});
  });

  it("calls plain TS function by spreading positional args", async () => {
    const fn = (a: number, b: number) => a + b;
    const result = await __call(testRun(), fn, { type: "positional", args: [3, 4] });
    expect(result).toBe(7);
  });

  it("throws on named args to a TS function", async () => {
    const fn = (a: number) => a;
    await expect(
      __call(testRun(), fn, { type: "named", positionalArgs: [], namedArgs: { a: 1 } }),
    ).rejects.toThrow("Named arguments are not supported");
  });

  it("throws a trailing-block-specific error for `as { ... }` on a TS function", async () => {
    // A trailing `as x { ... }` block desugars to a "named" descriptor
    // carrying `blockArg` (with no other named args). The error must
    // name the actual problem (trailing block on JS function), not the
    // generic "named arguments not supported" which would confuse a
    // user who never wrote any named args.
    const fn = (cb: () => void) => cb();
    const blockArg = makeAgencyFn(async () => "block-ran");
    await expect(
      __call(testRun(), fn, {
        type: "named",
        positionalArgs: [],
        namedArgs: {},
        blockArg,
      }),
    ).rejects.toThrow("Cannot pass a trailing block to non-Agency function");
  });

  it("throws on non-callable target", async () => {
    await expect(__call(testRun(), 42, { type: "positional", args: [] })).rejects.toThrow(
      "Cannot call non-function value",
    );
  });
});

describe("__callMethod", () => {
  it("calls AgencyFunction stored as object property via .invoke()", async () => {
    const fn = makeAgencyFn(async (x: number, state: any) => x * 2);
    const obj = { myFunc: fn };
    const result = await __callMethod(testRun(), obj, "myFunc", { type: "positional", args: [5] });
    expect(result).toBe(10);
  });

  it("calls TS method preserving this binding", async () => {
    const s = new Set<number>();
    await __callMethod(testRun(), s, "add", { type: "positional", args: [42] });
    expect(s.has(42)).toBe(true);
  });

  it("calls AgencyFunction stored in array by index", async () => {
    const fn = makeAgencyFn(async (x: number, state: any) => x + 1);
    const arr = [fn];
    const result = await __callMethod(testRun(), arr, 0, { type: "positional", args: [10] });
    expect(result).toBe(11);
  });

  it("short-circuits to undefined when optional and obj is null", async () => {
    const result = await __callMethod(
      testRun(),
      null,
      "foo",
      { type: "positional", args: [] },
      true,
    );
    expect(result).toBeUndefined();
  });

  it("short-circuits to undefined when optional and obj is undefined", async () => {
    const result = await __callMethod(
      testRun(),
      undefined,
      "foo",
      { type: "positional", args: [] },
      true,
    );
    expect(result).toBeUndefined();
  });

  it("calls normally when optional and obj is non-nullish", async () => {
    const obj = { greet: (name: string) => `hi ${name}` };
    const result = await __callMethod(
      testRun(),
      obj,
      "greet",
      { type: "positional", args: ["Bob"] },
      true,
    );
    expect(result).toBe("hi Bob");
  });

  it("throws on named args to a TS method", async () => {
    const obj = { fn: (a: number) => a };
    await expect(
      __callMethod(testRun(), obj, "fn", {
        type: "named",
        positionalArgs: [],
        namedArgs: { a: 1 },
      }),
    ).rejects.toThrow("Named arguments are not supported");
  });

  it("throws a trailing-block-specific error for `as { ... }` on a TS method", async () => {
    // Same regression as `__call` above, but reached through a method
    // dispatch. Without the dedicated check the user sees the generic
    // named-args error and has no idea why.
    const obj = { fn: (cb: () => void) => cb() };
    const blockArg = makeAgencyFn(async () => "block-ran");
    await expect(
      __callMethod(testRun(), obj, "fn", {
        type: "named",
        positionalArgs: [],
        namedArgs: {},
        blockArg,
      }),
    ).rejects.toThrow("Cannot pass a trailing block to non-Agency function");
  });

  it("dispatches .preapprove() with no args", async () => {
    const fn = makeAgencyFn(async (x: number) => x);
    const result = await __callMethod(testRun(), fn, "preapprove", {
      type: "positional",
      args: [],
    });
    expect(AgencyFunction.isAgencyFunction(result)).toBe(true);
    expect((result as AgencyFunction).isPreapproved).toBe(true);
  });

  it("throws when .preapprove() is called with positional args", async () => {
    const fn = makeAgencyFn(async (x: number) => x);
    await expect(
      __callMethod(testRun(), fn, "preapprove", { type: "positional", args: ["bad"] }),
    ).rejects.toThrow(".preapprove() takes no arguments");
  });

  it("throws when .preapprove() is called with named args", async () => {
    const fn = makeAgencyFn(async (x: number) => x);
    await expect(
      __callMethod(testRun(), fn, "preapprove", {
        type: "named",
        positionalArgs: [],
        namedArgs: { foo: 1 },
      }),
    ).rejects.toThrow(".preapprove() takes no arguments");
  });
});

describe("a call to a function that pauses", () => {
  const noArgs = { type: "positional" as const, args: [] };
  const questions = [interrupt({ message: "go on?", effect: "demo::ask" } as any)];
  const ask = makeAgencyFn(async () => questions);

  function makeRunner(nodeContext = false) {
    return new Runner(makeMockCtx(), new State({ args: {}, locals: {}, step: 0 }), {
      nodeContext,
      stack: new StateStack(),
      threads: new ThreadStore(),
    });
  }

  const calls = {
    __call: (run: Run) => __call(run, ask, noArgs),
    __callMethod: (run: Run) => __callMethod(run, { ask }, "ask", noArgs),
  };
  Object.entries(calls).forEach(([name, call]) => {
    it(`${name} ends the step, and the runner holds the interrupts`, async () => {
      const runner = makeRunner();
      const after: string[] = [];
      await runner.step(0, testRun(), async (_runner, run) => {
        await call(run);
        after.push("ran");
      });
      expect(after).toEqual([]);
      expect(runner.haltResult).toBe(questions);
      expect(runner.stoppedOnInterrupts).toBe(true);
    });
  });

  it("in a node, the interrupts travel with the threads", async () => {
    const runner = makeRunner(true);
    await runner.step(0, testRun(), async (_runner, run) => {
      await __call(run, ask, noArgs);
    });
    expect(runner.haltResult.data).toBe(questions);
    expect(runner.haltResult.messages).toBeInstanceOf(ThreadStore);
  });

  it("after a stop that was swallowed, no other call runs", async () => {
    const runner = makeRunner();
    const calls: string[] = [];
    const send = () => calls.push("sent");
    await runner.step(0, testRun(), async (_runner, run) => {
      await __call(run, ask, noArgs).catch(() => {});
      await __callMethod(run, { send }, "send", noArgs).catch(() => {});
      await __call(run, send, noArgs);
    });
    expect(calls).toEqual([]);
    expect(runner.haltResult).toBe(questions);
  });

  it("callForOutcome returns the interrupts and stops nothing", async () => {
    const runner = makeRunner();
    const outcomes: unknown[] = [];
    await runner.step(0, testRun(), async (_runner, run) => {
      outcomes.push(await callForOutcome(run, ask, noArgs));
    });
    expect(outcomes).toEqual([questions]);
    expect(runner.halted).toBe(false);
  });

  it("with no runner there is nothing to stop, and the interrupts are returned", async () => {
    expect(await __call(testRun(), ask, noArgs)).toBe(questions);
  });
});
