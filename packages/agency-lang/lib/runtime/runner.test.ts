import { afterEach, beforeEach, describe, it as baseIt, expect, vi } from "vitest";
import { Runner, stripSlug, safeStatelogValue } from "./runner.js";
import { makeScrubReplacer, redactRule } from "./redactForStatelog.js";
import { DebuggerState } from "../debugger/debuggerState.js";
import { GlobalStore } from "./state/globalStore.js";
import { nextCall } from "./state/calledFrom.js";
import { State, StateStack } from "./state/stateStack.js";
import { ThreadStore } from "./state/threadStore.js";
import {
  currentRun,
  freshState,
  getRuntimeContext,
  runInTestContext,
  withRun,
  type Run,
} from "./asyncContext.js";
import { TimeGuard } from "./guard.js";
import { interrupt } from "./interrupts.js";
import { AgencyCancelledError, PauseSignal, readCause } from "./errors.js";
import { __call } from "./call.js";
import { callHook, isInsideCallback } from "./hooks.js";
import { executingHandlers, runAsHandler } from "./executingHandlers.js";
import { withCallDepth } from "./callDepth.js";
import type { HandlerEntry } from "./types.js";
import * as smoltalk from "smoltalk";
import { ABANDONED_TURN_TEXT } from "./threadRepair.js";
import type { MessageThread } from "./state/messageThread.js";
import {
  adoptCtx,
  asRootRun,
  makeMockCtx as makeBareMockCtx,
  testRun,
  withTestFrame,
} from "./__tests__/testHelpers.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

/** A mock ctx that is also the ctx of the frame the test runs in, so the run
 *  a test hands a Runner has the same ctx as the Runner. */
function makeMockCtx(opts: Parameters<typeof makeBareMockCtx>[0] = {}) {
  return adoptCtx(makeBareMockCtx(opts));
}

function makeFrame(): State {
  return new State({ args: {}, locals: {}, step: 0 });
}

describe("Runner.shouldSkip — guard-trip delivery de-dup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // A tripped time guard whose abort signal is still aborted at the next
  // step boundary. Mirrors the state when the guard's OWN _popGuard step
  // runs after the block already unwound.
  function trippedGuardStack(): StateStack {
    const stack = new StateStack();
    const g = new TimeGuard(20);
    stack.pushGuard(g); // install: composes abortSignal + arms timer
    vi.advanceTimersByTime(20); // fire: signal aborted, cause on reason, g.tripped
    return stack;
  }

  it("raises a std::guard interrupt for an UNdelivered trip and halts before the step body", async () => {
    // PR 3: an undelivered trip detected at a step boundary no longer
    // throws GuardExceededError. The runner's raise point asks the
    // question instead: with no handler and no recorded answer, it
    // checkpoints, halts with the Interrupt[] batch, and the step body
    // never runs.
    const stack = trippedGuardStack();
    const runner = new Runner(makeMockCtx(), makeFrame(), { stack });
    let ran = false;
    await runner.step(0, testRun(), async () => {
      ran = true;
    });
    expect(ran).toBe(false);
    expect(runner.halted).toBe(true);
    const batch = runner.haltResult;
    expect(Array.isArray(batch)).toBe(true);
    expect(batch).toHaveLength(1);
    expect(batch[0].effect).toBe("std::guard");
    expect(batch[0].data.dimension).toBe("time");
    expect(batch[0].checkpointId).toBeDefined();
  });

  it("does NOT re-throw a trip already DELIVERED via the leaf path — lets cleanup run", async () => {
    const stack = trippedGuardStack();
    // Simulate __tryCall having already converted the leaf-op rejection
    // to a Failure and flagged the shared cause object as delivered.
    const cause = readCause(stack.abortSignal);
    expect(cause?.kind).toBe("guardTrip");
    (cause as { delivered?: boolean }).delivered = true;

    const runner = new Runner(makeMockCtx(), makeFrame(), { stack });
    let ran = false;
    // This stands in for the guard's own `_popGuard` step: it must run
    // rather than throw an unhandled GuardExceededError for an
    // already-handled trip (the second crash this PR fixes).
    await expect(
      runner.step(0, testRun(), async () => {
        ran = true;
      }),
    ).resolves.toBeUndefined();
    expect(ran).toBe(true);
  });
});

describe("safeStatelogValue", () => {
  it("deep-clones small JSON values", () => {
    expect(safeStatelogValue(42, undefined)).toBe(42);
    expect(safeStatelogValue([0, 1, 1, 2, 3], undefined)).toEqual([0, 1, 1, 2, 3]);
    const obj = { a: [1, 2] };
    const out = safeStatelogValue(obj, undefined);
    expect(out).toEqual(obj);
    expect(out).not.toBe(obj); // cloned, not the same reference
  });

  it("returns undefined for undefined and values JSON can't represent", () => {
    expect(safeStatelogValue(undefined, undefined)).toBeUndefined();
    expect(safeStatelogValue(() => 1, undefined)).toBeUndefined();
  });

  it("truncates an oversized value to a marked string", () => {
    const out = safeStatelogValue("x".repeat(5000), undefined);
    expect(typeof out).toBe("string");
    expect((out as string).length).toBeLessThan(5000);
    expect(out as string).toMatch(/…\[truncated\]$/);
  });

  it("returns a placeholder for an unserializable (circular) value", () => {
    const a: any = {};
    a.self = a;
    expect(safeStatelogValue(a, undefined)).toBe("[unserializable]");
  });

  it("preserves a durable redact tag on the clone (redaction runs on this copy)", () => {
    // A plain JSON round-trip would strip the on-object tag and the statelog
    // redaction replacer would leak the branch value into forkBranchEnd.
    const gs = new GlobalStore();
    const secret = { apiKey: "sk-secret" };
    gs.markRedacted(secret);
    const out = safeStatelogValue({ wrapped: secret }, undefined) as {
      wrapped: object;
    };
    expect(out.wrapped).toEqual({ apiKey: "sk-secret" });
    expect(gs.isRedacted(out.wrapped)).toBe(true); // tag survived the clone
  });

  it("preserves native types (Date) through the clone", () => {
    const out = safeStatelogValue(
      {
        when: new Date("2026-01-01T00:00:00.000Z"),
      },
      undefined,
    ) as { when: Date };
    expect(out.when).toBeInstanceOf(Date);
  });

  it("redacts an oversized value BEFORE truncating (no string leak)", () => {
    // The truncation branch returns a plain string; post()'s redaction
    // replacer can't see inside a string, so redaction must happen during
    // this stringify. The redacted object is a small part of an oversized
    // payload — big enough to truncate, with the secret inside the cap.
    const gs = new GlobalStore();
    const secret = { apiKey: "sk-oversized-secret" };
    gs.markRedacted(secret);
    const out = safeStatelogValue({ secret, filler: "x".repeat(5000) }, gs);
    expect(typeof out).toBe("string");
    expect(out).toMatch(/…\[truncated\]$/);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("sk-oversized-secret");
  });

  it("redacts the small-path clone in place when it is handed the tag store", () => {
    const gs = new GlobalStore();
    const secret = { apiKey: "sk-small-secret" };
    gs.markRedacted(secret);
    const out = safeStatelogValue({ secret, other: 1 }, gs) as Record<string, unknown>;
    expect(out.secret).toBe("[REDACTED]");
    expect(out.other).toBe(1);
  });
});

describe("Runner", () => {
  describe("step()", () => {
    it("executes callback and advances counter", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      let executed = false;

      await runner.step(0, testRun(), async () => {
        executed = true;
      });

      expect(executed).toBe(true);
      expect(frame.step).toBe(1);
    });

    it("skips when counter is past the step", async () => {
      const frame = makeFrame();
      frame.step = 5;
      const runner = new Runner(makeMockCtx(), frame);
      let executed = false;

      await runner.step(0, testRun(), async () => {
        executed = true;
      });

      expect(executed).toBe(false);
    });

    it("executes multiple steps in sequence", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const order: number[] = [];

      await runner.step(0, testRun(), async () => {
        order.push(0);
      });
      await runner.step(1, testRun(), async () => {
        order.push(1);
      });
      await runner.step(2, testRun(), async () => {
        order.push(2);
      });

      expect(order).toEqual([0, 1, 2]);
      expect(frame.step).toBe(3);
    });

    it("resumes from saved step counter", async () => {
      const frame = makeFrame();
      frame.step = 2;
      const runner = new Runner(makeMockCtx(), frame);
      const order: number[] = [];

      await runner.step(0, testRun(), async () => {
        order.push(0);
      });
      await runner.step(1, testRun(), async () => {
        order.push(1);
      });
      await runner.step(2, testRun(), async () => {
        order.push(2);
      });

      expect(order).toEqual([2]);
      expect(frame.step).toBe(3);
    });
  });

  describe("halt propagation", () => {
    it("halts runner and skips subsequent steps", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const order: number[] = [];

      await runner.step(0, testRun(), async (runner) => {
        order.push(0);
        runner.halt("interrupt-data");
      });
      await runner.step(1, testRun(), async () => {
        order.push(1);
      });

      expect(order).toEqual([0]);
      expect(runner.halted).toBe(true);
      expect(runner.haltResult).toBe("interrupt-data");
      expect(frame.step).toBe(0); // not advanced — step didn't complete
    });

    it("propagates halt from nested step", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.step(0, testRun(), async (runner) => {
        await runner.step(0, testRun(), async (runner) => {
          runner.halt("deep-halt");
        });
        await runner.step(1, testRun(), async () => {
          throw new Error("should not run");
        });
      });

      expect(runner.halted).toBe(true);
      expect(runner.haltResult).toBe("deep-halt");
    });

    it("does not advance counter when callback halts", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.step(0, testRun(), async (runner) => {
        runner.halt("stopped");
      });

      expect(frame.step).toBe(0); // NOT advanced
    });
  });

  describe("nested steps (substeps)", () => {
    it("tracks substep counters in frame.locals", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.step(0, testRun(), async (runner) => {
        await runner.step(0, testRun(), async () => {});
        await runner.step(1, testRun(), async () => {});
      });

      expect(frame.step).toBe(1);
      expect(frame.locals.__substep_0).toBe(2); // 2 substeps completed
    });

    it("resumes nested substeps correctly", async () => {
      const frame = makeFrame();
      // Simulate: step 0 completed, inside step 1, substep 0 completed
      frame.step = 0;
      frame.locals.__substep_1 = 1; // substep 0 of step 1 done
      const runner = new Runner(makeMockCtx(), frame);
      const order: string[] = [];

      await runner.step(0, testRun(), async (runner) => {
        // step 0 not skipped (counter is 0)
        await runner.step(0, testRun(), async () => {
          order.push("0.0");
        });
        await runner.step(1, testRun(), async () => {
          order.push("0.1");
        });
      });

      // step 0 runs because frame.step is 0
      expect(order).toEqual(["0.0", "0.1"]);
    });

    it("deeply nested steps produce correct keys", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.step(2, testRun(), async (runner) => {
        await runner.step(1, testRun(), async (runner) => {
          await runner.step(3, testRun(), async () => {});
        });
      });

      expect(frame.locals.__substep_2).toBe(2); // substep 1 completed
      expect((frame.locals as any)["__substep_2.1"]).toBe(4); // substep 3 completed
    });
  });

  describe("ifElse()", () => {
    it("executes matching branch", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      let result = "";

      await runner.ifElse(0, testRun(), [
        {
          condition: () => false,
          body: async () => {
            result = "a";
          },
        },
        {
          condition: () => true,
          body: async () => {
            result = "b";
          },
        },
      ]);

      expect(result).toBe("b");
      expect(frame.step).toBe(1);
    });

    it("executes else branch when no conditions match", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      let result = "";

      await runner.ifElse(
        0,
        testRun(),
        [
          {
            condition: () => false,
            body: async () => {
              result = "if";
            },
          },
        ],
        async () => {
          result = "else";
        },
      );

      expect(result).toBe("else");
    });

    it("does not re-evaluate conditions on resume", async () => {
      const frame = makeFrame();
      frame.locals.__condbranch_0 = 1; // branch 1 was selected
      frame.locals.__substep_0 = 0; // resume from start of branch body
      const runner = new Runner(makeMockCtx(), frame);
      let evalCount = 0;
      let result = "";

      await runner.ifElse(0, testRun(), [
        {
          condition: () => {
            evalCount++;
            return true;
          },
          body: async () => {
            result = "a";
          },
        },
        {
          condition: () => {
            evalCount++;
            return true;
          },
          body: async () => {
            result = "b";
          },
        },
      ]);

      expect(evalCount).toBe(0); // conditions NOT re-evaluated
      expect(result).toBe("b"); // branch 1 executed
    });

    it("stores condbranch in nested context", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.step(3, testRun(), async (runner) => {
        await runner.ifElse(0, testRun(), [{ condition: () => true, body: async () => {} }]);
      });

      // condbranch key should include the parent path
      expect((frame.locals as any)["__condbranch_3.0"]).toBe(0);
    });
  });

  describe("loop()", () => {
    it("iterates over items", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const collected: string[] = [];

      await runner.loop(0, testRun(), ["a", "b", "c"], async (item) => {
        collected.push(item);
      });

      expect(collected).toEqual(["a", "b", "c"]);
      expect(frame.step).toBe(1);
    });

    it("resumes at saved iteration", async () => {
      const frame = makeFrame();
      frame.locals.__iteration_0 = 2; // already completed iterations 0, 1
      const runner = new Runner(makeMockCtx(), frame);
      const collected: string[] = [];

      await runner.loop(0, testRun(), ["a", "b", "c"], async (item) => {
        collected.push(item);
      });

      expect(collected).toEqual(["c"]);
    });

    it("halts mid-iteration and preserves state", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.loop(0, testRun(), ["a", "b", "c"], async (item, i, runner) => {
        if (item === "b") {
          runner.halt("stopped");
          return;
        }
      });

      expect(runner.halted).toBe(true);
      expect(frame.locals.__iteration_0).toBe(1); // completed iteration 0
    });

    it("resets substep tracking between iterations", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      await runner.loop(0, testRun(), ["a", "b"], async (item, i, runner) => {
        await runner.step(0, testRun(), async () => {});
      });

      // After completion, the iteration counter should reflect 2 iterations
      expect(frame.locals.__iteration_0).toBe(2);
    });

    it("iterates the keys of a plain object (Record)", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const collected: string[] = [];

      await runner.loop(0, testRun(), { alice: "approve", bob: "reject" }, async (key) => {
        collected.push(key);
      });

      expect(collected.sort()).toEqual(["alice", "bob"]);
    });

    it("passes the value as the second callback arg when iterating a Record", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const pairs: [string, unknown][] = [];

      await runner.loop(0, testRun(), { a: 1, b: 2, c: 3 }, async (key, value) => {
        pairs.push([key, value]);
      });

      expect(pairs).toEqual([
        ["a", 1],
        ["b", 2],
        ["c", 3],
      ]);
    });

    it("passes the numeric index as the second callback arg when iterating an array", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const pairs: [unknown, unknown][] = [];

      await runner.loop(0, testRun(), ["x", "y", "z"], async (item, index) => {
        pairs.push([item, index]);
      });

      expect(pairs).toEqual([
        ["x", 0],
        ["y", 1],
        ["z", 2],
      ]);
    });

    it("does nothing when iterating an empty Record", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const collected: string[] = [];

      await runner.loop(0, testRun(), {}, async (key) => {
        collected.push(key);
      });

      expect(collected).toEqual([]);
      // The iteration counter is initialized to 0 and the step counter
      // still advances past this loop.
      expect(frame.locals.__iteration_0).toBe(0);
      expect(frame.step).toBe(1);
    });

    it("halts mid-iteration over a Record and preserves state", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const collected: string[] = [];

      await runner.loop(0, testRun(), { a: 1, b: 2, c: 3 }, async (key, _i, runner) => {
        collected.push(key);
        if (key === "b") {
          runner.halt("stopped");
        }
      });

      expect(runner.halted).toBe(true);
      // Object.keys order is insertion order for string keys -> a, b, c
      expect(collected).toEqual(["a", "b"]);
      // Completed iteration 0 ("a") only. The halt happens inside iteration
      // 1, so the counter still points at iteration 1 for resumption.
      expect(frame.locals.__iteration_0).toBe(1);
    });

    it("does nothing when given null/undefined as the iterable", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      const collected: string[] = [];

      await runner.loop(0, testRun(), null as any, async (item) => {
        collected.push(item);
      });

      expect(collected).toEqual([]);
      expect(frame.step).toBe(1);
    });

    it("clears its own thread blocks' ids each round and leaves a sibling's alone", async () => {
      // Loop 1's thread block is step 1.0. The thread blocks at steps 10 and
      // 12.3 sit beside loop 1, and share its digits but not its path.
      const frame = makeFrame();
      frame.step = 1;
      frame.locals.__thread_10 = "t10";
      frame.locals["__thread_12.3"] = "t12";
      frame.locals["__thread_resumed_10"] = true;
      const runner = new Runner(makeMockCtx(), frame);
      const seen: unknown[] = [];

      await runner.loop(1, testRun(), ["a", "b"], async () => {
        seen.push(frame.locals["__thread_1.0"]);
        frame.locals["__thread_1.0"] = "round";
        frame.locals["__thread_resumed_1.0"] = true;
      });

      expect(seen).toEqual([undefined, undefined]);
      expect(frame.locals.__thread_10).toBe("t10");
      expect(frame.locals["__thread_12.3"]).toBe("t12");
      expect(frame.locals["__thread_resumed_10"]).toBe(true);
    });
  });

  describe("whileLoop()", () => {
    it("loops while condition is true", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      let count = 0;

      await runner.whileLoop(
        0,
        testRun(),
        () => count < 3,
        async () => {
          count++;
        },
      );

      expect(count).toBe(3);
      expect(frame.step).toBe(1);
    });

    it("resumes at saved iteration", async () => {
      const frame = makeFrame();
      frame.locals.__iteration_0 = 2;
      const runner = new Runner(makeMockCtx(), frame);
      let count = 0;

      // condition must account for iterations already done
      await runner.whileLoop(
        0,
        testRun(),
        () => count + 2 < 3,
        async () => {
          count++;
        },
      );

      expect(count).toBe(1); // only 1 more iteration (iteration 2)
    });

    // The condition arrow generated by the TS builder is `async () => ${cond}`
    // (because the builder always emits `await` around function calls inside
    // expressions). The runtime must `await` the condition so a
    // Promise<boolean> is correctly consumed.
    it("awaits an async condition that returns Promise<boolean>", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);
      let count = 0;

      await runner.whileLoop(
        0,
        testRun(),
        async () => {
          // Force the condition to genuinely return a Promise.
          await Promise.resolve();
          return count < 3;
        },
        async () => {
          count++;
        },
      );

      expect(count).toBe(3);
    });
  });

  describe("thread()", () => {
    it("calls setup and cleanup", async () => {
      const frame = makeFrame();
      const ctx = makeMockCtx();
      const calls: string[] = [];

      ctx.threads.create = () => {
        calls.push("create");
        return "tid";
      };
      ctx.threads.pushActive = () => {
        calls.push("push");
      };
      ctx.threads.popActive = () => {
        calls.push("pop");
      };

      const runner = new Runner(ctx, frame, { threads: ctx.threads });

      await runner.thread(0, testRun(), "create", {}, async () => {
        calls.push("body");
      });

      expect(calls).toEqual(["create", "push", "body", "pop"]);
    });

    it("pops thread even on halt", async () => {
      const frame = makeFrame();
      const ctx = makeMockCtx();
      let popped = false;
      ctx.threads.popActive = () => {
        popped = true;
      };

      const runner = new Runner(ctx, frame, { threads: ctx.threads });

      await runner.thread(0, testRun(), "create", {}, async (runner) => {
        runner.halt("interrupt");
      });

      expect(popped).toBe(true);
      expect(runner.halted).toBe(true);
    });

    it("fires onThreadStart and onThreadEnd with slug ids and label", async () => {
      const frame = makeFrame();
      const ctx = makeMockCtx();
      const events: Array<{ kind: string; data: any }> = [];
      ctx.callbacks = {
        onThreadStart: (data: any) => {
          events.push({ kind: "start", data });
        },
        onThreadEnd: (data: any) => {
          events.push({ kind: "end", data });
        },
      };
      // makeMockCtx returns "tid-1" from create(). Override get() to
      // surface a non-empty message list so we can assert the snapshot.
      ctx.threads.get = () => ({
        messages: [{ toJSON: () => ({ role: "user", content: "hi" }) }],
        parentId: null,
      });

      const runner = new Runner(ctx, frame, { threads: ctx.threads });

      await runner.thread(
        0,
        testRun(),
        "create",
        { label: "coding task", summarize: true },
        async () => {
          /* body */
        },
      );

      expect(events.length).toBe(2);
      expect(events[0].kind).toBe("start");
      expect(events[0].data.threadId).toBe("ttid-1");
      expect(events[0].data.label).toBe("coding task");
      expect(events[0].data.threadType).toBe("thread");
      expect(events[0].data.isResumption).toBe(false);
      expect(events[1].kind).toBe("end");
      expect(events[1].data.threadId).toBe("ttid-1");
      expect(events[1].data.label).toBe("coding task");
      expect(events[1].data.eagerSummarize).toBe(true);
      expect(events[1].data.messages).toEqual([{ role: "user", content: "hi" }]);
    });

    /** Run a thread block whose onThreadEnd callback counts its calls and
     *  then runs `onEnd`. */
    async function runThread(
      body: (runner: Runner) => Promise<void>,
      onEnd: () => void = () => undefined,
    ) {
      const ctx = makeMockCtx();
      const fired = { count: 0 };
      ctx.callbacks = {
        onThreadEnd: () => {
          fired.count += 1;
          onEnd();
        },
      };
      const runner = new Runner(ctx, makeFrame(), { threads: ctx.threads });
      const done = runner.thread(0, testRun(), "create", {}, body);
      const thrown = await done.then(
        () => undefined,
        (error: unknown) => error,
      );
      return { fired, thrown };
    }

    it("does not fire onThreadEnd while the block is only pausing", async () => {
      const { fired } = await runThread(async (runner) => {
        runner.halt([
          interrupt({ effect: "test::ask", message: "ok?", data: {}, origin: "t", runId: "r" }),
        ]);
      });
      expect(fired.count).toBe(0);
    });

    it("throws the abort of an onThreadEnd callback, over an ordinary error of the body", async () => {
      const stop = new AgencyCancelledError("stopped in the callback");
      const { fired, thrown } = await runThread(
        async () => {
          throw new Error("the body failed");
        },
        () => {
          throw stop;
        },
      );
      expect(fired.count).toBe(1);
      expect(thrown).toBe(stop);
    });
  });

  describe("handle()", () => {
    it("pushes and pops handler", async () => {
      const frame = makeFrame();
      const ctx = makeMockCtx();
      const runner = new Runner(ctx, frame, { stack: new StateStack() });
      const handler = async () => ({ type: "approve" as const });

      expect(ctx.handlers.length).toBe(0);
      await runner.handle(0, testRun(), handler, async () => {
        expect(ctx.handlers.length).toBe(1);
      });
      expect(ctx.handlers.length).toBe(0);
    });

    it("pops handler even on halt", async () => {
      const frame = makeFrame();
      const ctx = makeMockCtx();
      const runner = new Runner(ctx, frame, { stack: new StateStack() });
      const handler = async () => ({ type: "approve" as const });

      await runner.handle(0, testRun(), handler, async (runner) => {
        runner.halt("interrupt");
      });

      expect(ctx.handlers.length).toBe(0);
      expect(runner.halted).toBe(true);
    });

    it("refuses to register a handler when the runner has no stack", async () => {
      const runner = new Runner(makeMockCtx(), makeFrame());
      const handler = async () => ({ type: "approve" as const });
      await expect(runner.handle(0, testRun(), handler, async () => {})).rejects.toThrow(
        /StateStack/,
      );
    });
  });

  describe("nested composition", () => {
    it("step inside ifElse inside loop inside handle", async () => {
      const frame = makeFrame();
      const ctx = makeMockCtx();
      const runner = new Runner(ctx, frame, { stack: new StateStack() });
      const handler = async () => ({ type: "approve" as const });
      const trace: string[] = [];

      await runner.handle(0, testRun(), handler, async (runner) => {
        await runner.loop(0, testRun(), ["a", "b"], async (item, i, runner) => {
          await runner.ifElse(
            0,
            testRun(),
            [
              {
                condition: () => item === "a",
                body: async (runner) => {
                  await runner.step(0, testRun(), async () => {
                    trace.push(`${item}-if`);
                  });
                },
              },
            ],
            async (runner) => {
              await runner.step(0, testRun(), async () => {
                trace.push(`${item}-else`);
              });
            },
          );
        });
      });

      expect(trace).toEqual(["a-if", "b-else"]);
      expect(ctx.handlers.length).toBe(0);
    });
  });

  describe("variable naming", () => {
    it("produces expected variable names for nested structures", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame);

      // Step 0: simple
      await runner.step(0, testRun(), async () => {});

      // Step 1: ifElse
      await runner.ifElse(1, testRun(), [
        {
          condition: () => true,
          body: async (runner) => {
            await runner.step(0, testRun(), async () => {});
            await runner.step(1, testRun(), async () => {});
          },
        },
      ]);

      // Step 2: loop
      await runner.loop(2, testRun(), ["a", "b"], async (item, i, runner) => {
        await runner.step(0, testRun(), async () => {});
      });

      expect(frame.step).toBe(3);
      expect(frame.locals.__condbranch_1).toBe(0); // ifElse at step 1, branch 0
      expect(frame.locals.__substep_1).toBe(2); // 2 substeps in ifElse
      expect(frame.locals.__iteration_2).toBe(2); // 2 loop iterations
    });
  });

  describe("runInScope seeds the ALS callsite slot", () => {
    it("populates moduleId / scopeName / stepPath for a single step", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame, {
        moduleId: "modX",
        scopeName: "fooScope",
        stack: new StateStack(),
        threads: new ThreadStore(),
      });
      let seen: any = null;
      await runner.step(1, testRun(), async () => {
        seen = getRuntimeContext().callsite;
      });
      expect(seen).toEqual({
        moduleId: "modX",
        scopeName: "fooScope",
        stepPath: "1",
      });
    });

    it("updates stepPath for nested step IDs", async () => {
      const frame = makeFrame();
      const runner = new Runner(makeMockCtx(), frame, {
        moduleId: "modX",
        scopeName: "fooScope",
        stack: new StateStack(),
        threads: new ThreadStore(),
      });
      const paths: string[] = [];
      await runner.step(0, testRun(), async (_runner, stepRun) => {
        paths.push(getRuntimeContext().callsite!.stepPath);
        await runner.ifElse(0, stepRun, [
          {
            condition: () => true,
            body: async (r, branchRun) => {
              await r.step(0, branchRun, async () => {
                paths.push(getRuntimeContext().callsite!.stepPath);
              });
            },
          },
        ]);
      });
      // Top-level step 0 (path = ["0"]) and nested step 0.0.0 inside
      // the ifElse branch (path = ["0", "0", "0", "0"]).
      expect(paths[0]).toBe("0");
      expect(paths[paths.length - 1]).toContain("0.0");
    });
  });

  // A step installs a frame of its own. These four values follow the path
  // of calls, so the step's frame must carry them from the frame around it.
  // If a step dropped them, the limits below would never trip and a handler
  // would hear its own raises, with no error anywhere.
  describe("runInScope keeps the lineage of the code that reached the step", () => {
    function makeRunner(): Runner {
      return new Runner(makeMockCtx(), makeFrame(), {
        moduleId: "modX",
        scopeName: "fooScope",
        stack: new StateStack(),
        threads: new ThreadStore(),
      });
    }

    it("keeps the executing-handler list", async () => {
      const entry: HandlerEntry = { fn: async () => undefined, liveGuardIds: [], stack: null };
      let seen: HandlerEntry[] = [];
      await runAsHandler(testRun(), entry, (run) =>
        makeRunner().step(0, run, async (_runner, stepRun) => {
          seen = executingHandlers(stepRun);
        }),
      );
      expect(seen).toEqual([entry]);
    });

    it("keeps the call depth", async () => {
      let depth = 0;
      await withCallDepth(testRun(), "outer", (run) =>
        makeRunner().step(0, run, async (_runner, stepRun) => {
          await withCallDepth(stepRun, "inner", async () => {
            depth = getRuntimeContext().callDepth!.depth;
          });
        }),
      );
      expect(depth).toBe(2);
    });

    it("keeps the handler chain depth and the active callbacks", async () => {
      const callback = {};
      const outer: Run = {
        ...testRun(),
        state: freshState(),
        handlerChainDepth: 3,
        activeCallbacks: [callback],
      };
      let seenDepth = -1;
      let inside = false;
      await withRun(outer, (run) =>
        makeRunner().step(0, run, async (_runner, stepRun) => {
          seenDepth = stepRun.handlerChainDepth;
          inside = isInsideCallback(stepRun);
        }),
      );
      expect(seenDepth).toBe(3);
      expect(inside).toBe(true);
    });
  });
});

describe("match exit propagation", () => {
  let frame: State;
  let runner: Runner;
  let ctx: any;

  beforeEach(() => {
    frame = makeFrame();
    ctx = makeBareMockCtx();
    runner = new Runner(ctx, frame);
  });

  // The runner is built before the test's frame exists, so the frame is
  // built from the runner's ctx.
  const it = (name: string, fn: () => unknown) =>
    baseIt(name, () => runInTestContext(ctx, ctx.stateStack, ctx.threads, asRootRun(fn)));

  const frameLocals = () => frame.locals;

  it("exitMatch stores the value and skips to the owning ifElse", async () => {
    const ran: string[] = [];
    await runner.ifElse(
      0,
      testRun(),
      [
        {
          condition: async () => true,
          body: async (r) => {
            ran.push("before");
            r.exitMatch(7, "yielded");
            ran.push("unreachable"); // exitMatch does not throw; codegen adds `return;`
          },
        },
      ],
      undefined,
      { matchId: 7 },
    );
    await runner.step(1, testRun(), async () => {
      ran.push("after-match");
    });
    expect(ran).toContain("after-match"); // flag cleared by owner
    expect(frameLocals()["__matchval_7"]).toBe("yielded"); // value stored by runner
  });

  it("a non-owning inner ifElse neither runs nor clears an outer exit", async () => {
    runner.exitMatch(1, "outer");
    const ran: string[] = [];
    await runner.ifElse(
      2,
      testRun(),
      [
        {
          condition: async () => true,
          body: async () => {
            ran.push("inner");
          },
        },
      ],
      undefined,
      { matchId: 2 },
    );
    await runner.step(3, testRun(), async () => {
      ran.push("after");
    });
    expect(ran).toEqual([]); // inner skipped, flag still set, step skipped
  });

  it("nested matches: inner ifElse does not clear the outer id; outer does", async () => {
    const ran: string[] = [];
    await runner.ifElse(
      0,
      testRun(),
      [
        {
          condition: async () => true,
          body: async (r) => {
            await r.ifElse(
              0,
              testRun(),
              [
                {
                  condition: async () => true,
                  body: async (r2) => {
                    r2.exitMatch(10, "from-inner-arm-of-OUTER");
                  },
                },
              ],
              undefined,
              { matchId: 11 }, // inner match id 11 ≠ 10
            );
            // A post-yield statement in the outer arm is its own substep and
            // must be SKIPPED while exit 10 is pending.
            await r.step(1, testRun(), async () => {
              ran.push("outer-arm-after-inner");
            });
          },
        },
      ],
      undefined,
      { matchId: 10 },
    );
    await runner.step(2, testRun(), async () => {
      ran.push("after-outer");
    });
    expect(ran).toEqual(["after-outer"]);
  });

  it("exitMatch propagates through a nested non-match ifElse", async () => {
    const ran: string[] = [];
    await runner.ifElse(
      0,
      testRun(),
      [
        {
          condition: async () => true,
          body: async (r) => {
            await r.ifElse(0, testRun(), [
              {
                condition: async () => true,
                body: async (r2) => {
                  r2.exitMatch(5, 1);
                },
              },
            ]); // plain if, no matchId
            await r.step(1, testRun(), async () => {
              ran.push("skipped");
            });
          },
        },
      ],
      undefined,
      { matchId: 5 },
    );
    await runner.step(2, testRun(), async () => {
      ran.push("after");
    });
    expect(ran).toEqual(["after"]);
  });

  it("stops loop AND whileLoop iterations when a match exit is pending", async () => {
    // loop(): exitMatch inside iteration 0 → iteration 1 must never run, and
    // the loop must NOT clear the flag (a following step stays skipped).
    {
      const f = makeFrame();
      const r = new Runner(makeMockCtx(), f);
      const seen: number[] = [];
      await r.loop(0, testRun(), [0, 1, 2], async (item, _i, rr) => {
        seen.push(item);
        if (item === 0) rr.exitMatch(20, "x");
      });
      expect(seen).toEqual([0]); // iteration 1 never ran
      const ran: string[] = [];
      await r.step(1, testRun(), async () => {
        ran.push("after");
      });
      expect(ran).toEqual([]); // loop did not clear the flag
    }
    // whileLoop(): same contract.
    {
      const f = makeFrame();
      const r = new Runner(makeMockCtx(), f);
      const seen: number[] = [];
      let n = 0;
      await r.whileLoop(
        0,
        testRun(),
        () => n < 3,
        async (rr) => {
          seen.push(n);
          n++;
          if (n === 1) rr.exitMatch(21, "y");
        },
      );
      expect(seen).toEqual([0]); // iteration 1 never ran
      const ran: string[] = [];
      await r.step(1, testRun(), async () => {
        ran.push("after");
      });
      expect(ran).toEqual([]); // whileLoop did not clear the flag
    }
  });

  it("clears the flag even when the branch body throws", async () => {
    await expect(
      runner.ifElse(
        0,
        testRun(),
        [
          {
            condition: async () => true,
            body: async (r) => {
              r.exitMatch(9, "x");
              throw new Error("boom");
            },
          },
        ],
        undefined,
        { matchId: 9 },
      ),
    ).rejects.toThrow("boom");
    const ran: string[] = [];
    await runner.step(1, testRun(), async () => {
      ran.push("after");
    });
    expect(ran).toEqual(["after"]); // try/finally cleared the flag
  });

  it("_matchExit is not part of serialized checkpoint state", () => {
    runner.exitMatch(3, "v");
    const snapshot = JSON.stringify(frame.toJSON());
    expect(snapshot).not.toContain("_matchExit");
    expect(snapshot).toContain("__matchval_3"); // the VALUE does serialize (it is a frame local)
  });
});

describe("stripSlug", () => {
  it("strips the leading t from canonical slugs", () => {
    expect(stripSlug("t1")).toBe("1");
    expect(stripSlug("t42")).toBe("42");
  });

  it("leaves non-slug strings untouched", () => {
    expect(stripSlug("hello")).toBe("hello");
    // Regression: prior to the tightened regex this returned "hello".
    expect(stripSlug("thello")).toBe("thello");
    expect(stripSlug("t")).toBe("t");
    expect(stripSlug("t1a")).toBe("t1a");
    expect(stripSlug("")).toBe("");
  });
});

describe("thread() — abandoned-turn repair on reopen", () => {
  // The shape a parked-then-abandoned turn leaves behind: trailing
  // assistant with two tool calls, only one answered. Mirrors the trace
  // in the orphaned-tool-use design doc.
  const damage = (t: MessageThread) => {
    t.push(smoltalk.userMessage("go"));
    t.push(
      smoltalk.assistantMessage("", {
        toolCalls: [
          new smoltalk.ToolCall("a", "whatIAmDoing", {}),
          new smoltalk.ToolCall("b", "codeAgent", {}),
        ],
      }),
    );
    t.push(smoltalk.toolMessage("ok", { tool_call_id: "a", name: "whatIAmDoing" }));
  };

  // One thread() entry with its own fresh frame — the shape of a NEW
  // turn. Returns the opened thread id.
  async function openFresh(threads: ThreadStore, opts: Record<string, unknown>): Promise<string> {
    let tid = "";
    const runner = new Runner(makeMockCtx(), makeFrame(), { threads });
    await runner.thread(0, testRun(), "create", opts, async () => {
      tid = threads.activeId()!;
    });
    return tid;
  }

  it("session reopen repairs the dangling tail before new work lands", async () => {
    const threads = new ThreadStore();
    const tid = await openFresh(threads, { session: "main" });
    damage(threads.get(tid)!);

    await openFresh(threads, { session: "main" });

    const thread = threads.get(tid)!;
    const toolIds = thread
      .getMessages()
      .filter((m): m is smoltalk.ToolMessage => m instanceof smoltalk.ToolMessage)
      .map((m) => m.tool_call_id);
    expect(toolIds).toEqual(["a", "b"]);
    expect((thread.getMessages().at(-1) as smoltalk.AssistantMessage).content).toBe(
      ABANDONED_TURN_TEXT,
    );
    expect(thread.repairs).toBe(1);
  });

  it("thread(continue: id) reopen repairs too", async () => {
    const threads = new ThreadStore();
    const tid = await openFresh(threads, {});
    damage(threads.get(tid)!);

    await openFresh(threads, { continueId: tid });

    expect(threads.get(tid)!.repairs).toBe(1);
  });

  it("valid thread reopens byte-identical, generation stays 0", async () => {
    const threads = new ThreadStore();
    const tid = await openFresh(threads, { session: "main" });
    const thread = threads.get(tid)!;
    thread.push(smoltalk.userMessage("hi"));
    thread.push(smoltalk.assistantMessage("hello"));
    const before = JSON.stringify(thread.toJSON());

    await openFresh(threads, { session: "main" });

    expect(JSON.stringify(thread.toJSON())).toBe(before);
    expect(thread.repairs).toBe(0);
  });

  it("a checkpoint-resume re-entry does NOT repair — the frame-locals guard is load-bearing", async () => {
    const threads = new ThreadStore();
    const frame = makeFrame();
    let tid = "";
    const r1 = new Runner(makeMockCtx(), frame, { threads });
    await r1.thread(0, testRun(), "create", { session: "main" }, async () => {
      tid = threads.activeId()!;
    });
    damage(threads.get(tid)!);

    // Resume shape: locals carried over (they hold __thread_<path>), step
    // counter back at the re-executing step — thread() re-enters its body
    // WITHOUT re-running the open side effect, so no repair may fire.
    const resumedFrame = new State({ args: {}, locals: { ...frame.locals }, step: 0 });
    let reEntered = false;
    const r2 = new Runner(makeMockCtx(), resumedFrame, { threads });
    await r2.thread(0, testRun(), "create", { session: "main" }, async () => {
      reEntered = true;
    });

    expect(reEntered).toBe(true); // proves we exercised the guard branch, not a step skip
    expect(threads.get(tid)!.repairs).toBe(0);
  });
});

describe("custom redaction markers across both statelog paths", () => {
  const SECRET_PREFIX = "distinctive-aws-secret-";
  const replacement = "[binary output truncated]";

  it("uses the custom label in the ordinary replacer and safeStatelogValue", () => {
    const runtimeContext = makeMockCtx();
    const secret = { value: `${SECRET_PREFIX}value` };
    runtimeContext.globals.markRedacted(secret, replacement);

    const ordinaryOutput = JSON.stringify(
      { secret },
      makeScrubReplacer([redactRule(runtimeContext.globals)]),
    );
    if (ordinaryOutput === undefined) {
      throw new Error("Expected the redaction fixture to serialize");
    }
    expect(JSON.parse(ordinaryOutput)).toEqual({ secret: replacement });
    expect(ordinaryOutput).not.toContain(SECRET_PREFIX);

    const safeSmallOutput = safeStatelogValue({ secret }, runtimeContext.globals);
    expect(safeSmallOutput).toEqual({ secret: replacement });
    expect(JSON.stringify(safeSmallOutput)).not.toContain(SECRET_PREFIX);

    const safeOversizedOutput = safeStatelogValue(
      {
        secret,
        filler: "x".repeat(4_101),
      },
      runtimeContext.globals,
    );
    expect(typeof safeOversizedOutput).toBe("string");
    expect(safeOversizedOutput).toContain(replacement);
    expect(safeOversizedOutput).not.toContain(SECRET_PREFIX);
    expect(safeOversizedOutput).toMatch(/…\[truncated\]$/);
  });

  it("uses the default [REDACTED] marker when no label is given", () => {
    const runtimeContext = makeMockCtx();
    const secret = { value: `${SECRET_PREFIX}plain` };
    runtimeContext.globals.markRedacted(secret);
    const output = JSON.stringify(
      { secret },
      makeScrubReplacer([redactRule(runtimeContext.globals)]),
    );
    expect(JSON.parse(output as string)).toEqual({ secret: "[REDACTED]" });
  });
});

describe("Runner — external pause", () => {
  it("throws PauseSignal before the step body when a pause is requested", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    let ran = false;
    let caught: unknown;
    try {
      await runner.step(0, testRun(), async () => {
        ran = true;
      });
    } catch (e) {
      caught = e;
    }
    expect(ran).toBe(false);
    expect(caught).toBeInstanceOf(PauseSignal);
    const cp = (caught as PauseSignal).checkpoint;
    expect(cp.stepPath).toBe("0");
    expect(ctx.pauseRequested).toBe(false);
    expect(ctx.checkpoints.get(cp.id)).toBe(cp);
  });

  it("checks for a pause in hook() too", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    let ran = false;
    await expect(
      runner.hook(0, testRun(), async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(PauseSignal);
    expect(ran).toBe(false);
  });

  it("does not advance the step counter, so a resume re-enters the same step", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const frame = makeFrame();
    const runner = new Runner(ctx, frame, { stack: ctx.stateStack });
    await expect(runner.step(0, testRun(), async () => {})).rejects.toBeInstanceOf(PauseSignal);
    expect(frame.step).toBe(0);
  });

  it("lets a pending guard trip raise first", async () => {
    vi.useFakeTimers();
    try {
      const ctx = makeMockCtx();
      const stack = ctx.stateStack;
      stack.pushGuard(new TimeGuard(20));
      vi.advanceTimersByTime(20);
      ctx.pauseRequested = true;
      const runner = new Runner(ctx, makeFrame(), { stack });
      await runner.step(0, testRun(), async () => {});
      expect(runner.halted).toBe(true);
      expect(runner.haltResult[0].effect).toBe("std::guard");
      expect(ctx.pauseRequested).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers the pause while a handler body is executing", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const stack = ctx.stateStack;
    stack.executingHandlerEntries.push({
      fn: async () => undefined,
      liveGuardIds: [],
      stack: null,
    });
    const runner = new Runner(ctx, makeFrame(), { stack });
    let ran = false;
    await runner.step(0, testRun(), async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(ctx.pauseRequested).toBe(true);
  });

  it("defers the pause while a callback body is executing", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    let ran = false;
    ctx.callbacks.onNodeStart = async () => {
      await runner.step(0, currentRun(), async () => {
        ran = true;
      });
    };
    await runInTestContext(ctx, ctx.stateStack, ctx.threads, (run) =>
      callHook(run, { name: "onNodeStart", data: { nodeName: "x" } }),
    );
    expect(ran).toBe(true);
    expect(ctx.pauseRequested).toBe(true);
  });

  it("defers the pause on a branch stack, such as a tool call or fork branch", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: new StateStack() });
    let ran = false;
    await runner.step(0, testRun(), async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(ctx.pauseRequested).toBe(true);
  });

  it("defers the pause inside a tool call", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    ctx.enterToolCall();
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    let ran = false;
    await runner.step(0, testRun(), async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(ctx.pauseRequested).toBe(true);
  });

  it("checks for a pause before an if statement evaluates its condition", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    let evaluated = false;
    const branches = [
      {
        condition: () => {
          evaluated = true;
          return true;
        },
        body: async () => {},
      },
    ];
    await expect(runner.ifElse(0, testRun(), branches)).rejects.toBeInstanceOf(PauseSignal);
    expect(evaluated).toBe(false);
  });

  it("checks for a pause before a for loop reads its items", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    let read = false;
    const items = () => {
      read = true;
      return [1];
    };
    await expect(runner.loop(0, testRun(), items, async () => {})).rejects.toBeInstanceOf(
      PauseSignal,
    );
    expect(read).toBe(false);
  });

  it("cancel wins when the context is aborted and a pause is requested", async () => {
    const ctx = makeMockCtx();
    ctx.abortController.abort(new AgencyCancelledError("stop"));
    ctx.pauseRequested = true;
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    await expect(runner.step(0, testRun(), async () => {})).rejects.toBeInstanceOf(
      AgencyCancelledError,
    );
  });

  it("cancel wins in the other order: pause requested, then aborted", async () => {
    const ctx = makeMockCtx();
    ctx.pauseRequested = true;
    ctx.abortController.abort(new AgencyCancelledError("stop"));
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    await expect(runner.step(0, testRun(), async () => {})).rejects.toBeInstanceOf(
      AgencyCancelledError,
    );
  });
});

// TypeScript calls an Agency function with `__call` from inside a step, the
// pause lands in that function, and the TypeScript `catch` catches it.
describe("Runner — a pause that has been taken", () => {
  async function takePauseAndCatchIt(ctx: any, run: Run): Promise<void> {
    ctx.pauseRequested = true;
    const called = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    await expect(called.step(0, run, async () => {})).rejects.toBeInstanceOf(PauseSignal);
  }

  it("is thrown again when the step's body returns", async () => {
    const ctx = makeMockCtx();
    const frame = makeFrame();
    const runner = new Runner(ctx, frame, { stack: ctx.stateStack });
    const step = runner.step(0, testRun(), (_runner, run) => takePauseAndCatchIt(ctx, run));
    await expect(step).rejects.toBeInstanceOf(PauseSignal);
    expect(frame.step).toBe(0);
  });

  it("is thrown in place of an error the step's body throws", async () => {
    const ctx = makeMockCtx();
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    const step = runner.step(0, testRun(), async (_runner, run) => {
      await takePauseAndCatchIt(ctx, run);
      throw new Error("the helper failed");
    });
    await expect(step).rejects.toBeInstanceOf(PauseSignal);
  });

  it("gives way to a cancel that comes while the step's body goes on", async () => {
    const ctx = makeMockCtx();
    const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack });
    const step = runner.step(0, testRun(), async (_runner, run) => {
      await takePauseAndCatchIt(ctx, run);
      ctx.abortController.abort(new AgencyCancelledError("stop"));
    });
    await expect(step).rejects.toBeInstanceOf(AgencyCancelledError);
  });

  it("is thrown by a statement that starts after it, before a guard trip is raised", async () => {
    vi.useFakeTimers();
    try {
      const ctx = makeMockCtx();
      const stack = ctx.stateStack;
      const outer = new Runner(ctx, makeFrame(), { stack });
      const later = new Runner(ctx, makeFrame(), { stack });
      const step = outer.step(0, testRun(), async (_runner, run) => {
        await takePauseAndCatchIt(ctx, run);
        stack.pushGuard(new TimeGuard(20));
        vi.advanceTimersByTime(20);
        await expect(later.step(0, run, async () => {})).rejects.toBeInstanceOf(PauseSignal);
      });
      await expect(step).rejects.toBeInstanceOf(PauseSignal);
      expect(later.halted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Runner.fork — mainThread", () => {
  // The `async` lowering passes `mainThread: 1` so the main arm writes to
  // the conversation and the side call gets a subthread of its own. Each
  // branch here records the active thread it sees.
  async function activeIdsSeen(mainThread: number | undefined) {
    const ctx = makeBareMockCtx();
    const threads = ThreadStore.withDefaultActive();
    const parentActiveId = threads.activeId();
    const seen: (string | undefined)[] = [];
    await runInTestContext(
      ctx,
      ctx.stateStack,
      threads,
      asRootRun(async (run) => {
        const runner = new Runner(ctx, makeFrame(), { stack: ctx.stateStack, threads });
        return runner.fork(
          0,
          run,
          ["a", "b", "c"],
          async (branchRun, _item, index) => {
            seen[index] = branchRun.threads.activeId();
            return index;
          },
          "all",
          ctx.stateStack,
          false,
          mainThread,
        );
      }),
    );
    return { parentActiveId, seen };
  }

  baseIt("gives exactly branch 1 the parent's active thread", async () => {
    const { parentActiveId, seen } = await activeIdsSeen(1);
    expect(seen[1]).toBe(parentActiveId);
    expect(seen[0]).not.toBe(parentActiveId);
    expect(seen[2]).not.toBe(parentActiveId);
    expect(seen[0]).not.toBe(seen[2]);
  });

  baseIt("gives every branch its own subthread without mainThread", async () => {
    const { parentActiveId, seen } = await activeIdsSeen(undefined);
    expect(seen).toHaveLength(3);
    expect(seen).not.toContain(parentActiveId);
  });
});

describe("Runner.fork — saved branches", () => {
  /** Runs one fork over `items` on `frame`. Returns the logged branch count
   *  and the fork's result. */
  async function runFork(
    frame: State,
    items: string[],
    block: (item: string, index: number) => Promise<any>,
  ) {
    const ctx = makeBareMockCtx();
    const forkStart = vi.spyOn(ctx.statelogClient, "forkStart");
    const result = await runInTestContext(
      ctx,
      ctx.stateStack,
      new ThreadStore(),
      asRootRun(async (run) => {
        const runner = new Runner(ctx, frame, { stack: ctx.stateStack });
        return runner.fork(
          0,
          run,
          items,
          async (_run, item, index) => block(item, index),
          "all",
          ctx.stateStack,
        );
      }),
    );
    return { logged: forkStart.mock.calls[0][0], result };
  }

  const pause = async () => [interrupt({ message: "go on?", effect: "demo::ask" } as any)];

  baseIt("runs and logs the branches that paused, whatever the list is now", async () => {
    const frame = makeFrame();
    const first = await runFork(frame, ["a", "b"], pause);
    expect(first.logged).toMatchObject({ branchCount: 2 });

    for (const list of [["a"], [], ["a", "b", "c"]]) {
      const paused = await runFork(frame, list, pause);
      expect(paused.logged).toMatchObject({ branchCount: 2 });
      expect(paused.result).toHaveLength(2);
    }
  });

  baseIt("removes its branches when a branch throws", async () => {
    const frame = makeFrame();
    const throwing = runFork(frame, ["a", "b"], async (item) => {
      if (item === "b") throw new Error("bad item");
      return item;
    });
    await expect(throwing).rejects.toThrow("bad item");
    expect(frame.savedBranchPositions("fork_0_0_")).toEqual([]);
  });
});

describe("a resumed step that stops again", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** `if (true) { log(); "b" |> ask; log() }`, where `ask` pauses until
   *  `answered`. The call of `ask` belongs to step 2, which also has a
   *  step inside it before the call, 2.0, and one after it, 2.2. */
  async function runMain(
    stack: StateStack,
    answered: boolean,
    opts: { debuggerState?: DebuggerState; onStepStart?: () => void } = {},
  ) {
    const ctx = makeMockCtx({ debuggerState: opts.debuggerState });
    ctx.stateStack = stack;
    const frame = stack.getNewState();
    const threads = new ThreadStore();
    const runner = new Runner(ctx, frame, { stack, threads });
    const asked: unknown[] = [];
    const error = await runInTestContext(ctx, stack, threads, (run) =>
      runner.step(2, run, async (_runner, stepRun) => {
        opts.onStepStart?.();
        await runner.step(0, stepRun, async () => {});
        await runner.pipe(1, stepRun, "b", async (value: string, pipeRun: Run) => {
          const askFrame = stack.getNewState(nextCall(pipeRun.calls));
          asked.push(askFrame.locals.what);
          askFrame.locals.what = value;
          if (answered) {
            stack.release(askFrame);
            return ["answer", undefined];
          }
          return [[interrupt({ message: "go on?", effect: "demo::ask" } as any)], undefined];
        });
        await runner.step(2, stepRun, async () => {});
      }),
    ).then(
      () => undefined,
      (thrown: Error) => thrown,
    );
    return { runner, asked, error };
  }

  function restored(json: unknown): StateStack {
    const stack = StateStack.fromJSON(JSON.parse(JSON.stringify(json)));
    stack.deserializeMode();
    return stack;
  }

  async function pausedInAsk(): Promise<StateStack> {
    const stack = new StateStack();
    stack.nodesTraversed = ["main"];
    await runMain(stack, false);
    return restored(stack.toJSON());
  }

  /** Resumes from the checkpoint of the second pause, and expects `ask` to
   *  get the frame it paused with at first. */
  async function expectAskToGetItsFrame(haltResult: any): Promise<void> {
    const json = JSON.parse(JSON.stringify(haltResult[0].checkpoint.stack));
    const { asked, error, runner } = await runMain(restored({ ...json, guards: [] }), true);
    expect(error).toBe(undefined);
    expect(asked).toEqual(["b"]);
    expect(runner.halted).toBe(false);
  }

  /** A guard is over its limit before the resume reaches `ask`. Its trip
   *  waits for the paused frame (`StateStack.tripWaitsForPausedFrame`), so
   *  `ask` gets that frame first and finishes. The run then pauses for the
   *  guard at the next step, and the resume after that does not call `ask`
   *  again. */
  async function expectGuardToTripAfterAsk(
    resumed: Awaited<ReturnType<typeof runMain>>,
  ): Promise<void> {
    expect(resumed.error).toBe(undefined);
    expect(resumed.asked).toEqual(["b"]);
    const { effect, checkpoint } = resumed.runner.haltResult[0];
    expect(effect).toBe("std::guard");
    expect(checkpoint.stepPath).toBe("2.2");
    const json = JSON.parse(JSON.stringify(checkpoint.stack));
    const last = await runMain(restored({ ...json, guards: [] }), true);
    expect(last.error).toBe(undefined);
    expect(last.asked).toEqual([]);
    expect(last.runner.halted).toBe(false);
  }

  it("gives the paused call its frame before a time guard that fired trips", async () => {
    const stack = await pausedInAsk();
    stack.pushGuard(new TimeGuard(20));
    const resumed = await runMain(stack, true, {
      onStepStart: () => vi.advanceTimersByTime(20),
    });
    await expectGuardToTripAfterAsk(resumed);
  });

  // Work that never waits keeps the guard's timer from firing. The clock
  // alone trips the guard then, and nothing has been aborted.
  it("gives the paused call its frame before a time guard whose timer has not fired trips", async () => {
    const stack = await pausedInAsk();
    stack.pushGuard(new TimeGuard(20));
    const resumed = await runMain(stack, true, {
      onStepStart: () => {
        const later = performance.now() + 25;
        vi.spyOn(performance, "now").mockReturnValue(later);
      },
    });
    await expectGuardToTripAfterAsk(resumed);
  });

  it("pauses for a debugger stop", async () => {
    const debuggerState = new DebuggerState(10);
    debuggerState.stepping();
    // The first stop is at step 2 itself. The next is inside it, before
    // the pipe.
    const atStep = await runMain(await pausedInAsk(), true, { debuggerState });
    const json = atStep.runner.haltResult[0].checkpoint.stack;
    const { asked, error, runner } = await runMain(restored(json), true, { debuggerState });
    expect(error).toBe(undefined);
    expect(asked).toEqual([]);
    expect(runner.haltResult[0].checkpoint.stepPath).toBe("2.1");
    await expectAskToGetItsFrame(runner.haltResult);
  });
});

describe("a resume that does not make the paused call again", () => {
  const question = (message: string) => [interrupt({ message, effect: "demo::ask" } as any)];

  /** Runs step 0 of `main`, whose body is `body`. */
  async function runMain(stack: StateStack, body: (run: Run) => Promise<unknown>) {
    const frame = stack.getNewState();
    const threads = new ThreadStore();
    const runner = new Runner(makeMockCtx(), frame, { stack, threads });
    const step = runner.step(0, testRun(), async (_runner, run) => void (await body(run)));
    const error = await step.then(
      () => undefined,
      (thrown: Error) => thrown,
    );
    return { runner, error };
  }

  /** A stack restored from a pause inside `ask`, which `main` called. */
  async function pausedInAsk(): Promise<StateStack> {
    const stack = new StateStack();
    stack.nodesTraversed = ["main"];
    const ask = (run: Run) => {
      stack.getNewState(nextCall(run.calls));
      return question("from ask");
    };
    const { runner } = await runMain(stack, (run) =>
      __call(run, () => ask(run), { type: "positional", args: [] }),
    );
    expect(runner.stoppedOnInterrupts).toBe(true);
    const saved = StateStack.fromJSON(JSON.parse(JSON.stringify(stack.toJSON())));
    saved.deserializeMode();
    return saved;
  }

  it("fails when the step ends without the call", async () => {
    const { error } = await runMain(await pausedInAsk(), async () => "nothing to ask");
    expect(error?.message).toMatch(/did not call it again/);
  });

  // The step stops on a question of its own here, so its body never ends. If
  // the run paused for that question, the answer to the first one would be
  // lost, and the two would take turns asking.
  it("fails when the step pauses on something else", async () => {
    const { error } = await runMain(await pausedInAsk(), (run) =>
      __call(run, () => question("something else"), { type: "positional", args: [] }),
    );
    expect(error?.message).toMatch(/did not call it again/);
  });
});

describe("Runner — a call that pauses in part of a statement", () => {
  const questions = [interrupt({ message: "go on?", effect: "demo::ask" } as any)];

  /** Runs statement `id`, whose condition, list, options or stage is `ask`. */
  type Statement = (
    runner: Runner,
    id: number,
    ask: (run: Run) => Promise<any>,
    body: () => Promise<void>,
  ) => Promise<unknown>;
  const statements: [string, Statement][] = [
    [
      "the condition of an if",
      (runner, id, ask, body) => runner.ifElse(id, testRun(), [{ condition: ask, body }], body),
    ],
    [
      "the condition of a while",
      (runner, id, ask, body) => runner.whileLoop(id, testRun(), ask, body),
    ],
    ["the list of a for", (runner, id, ask, body) => runner.loop(id, testRun(), ask, body)],
    [
      "the options of a thread",
      (runner, id, ask, body) => runner.thread(id, testRun(), "create", ask, body),
    ],
    [
      "a stage of a pipe",
      (runner, id, ask) =>
        runner.pipe(id, testRun(), "input", async (_value, run) => [await ask(run), undefined]),
    ],
  ];

  /** Runs `statement` with a call that pauses in it, then one more step. */
  async function pausedIn(statement: Statement, id: number) {
    const frame = makeFrame();
    frame.step = id;
    const runner = new Runner(makeMockCtx(), frame, {
      stack: new StateStack(),
      threads: new ThreadStore(),
    });
    const ran: string[] = [];
    let askedAt: string | undefined;
    const ask = (run: Run) => {
      askedAt = run.callsite?.stepPath;
      return __call(run, () => questions, { type: "positional", args: [] });
    };
    await statement(runner, id, ask, async () => void ran.push("body"));
    await runner.step(id + 1, testRun(), async () => void ran.push("next"));
    return { frame, runner, ran, askedAt };
  }

  statements.forEach(([name, statement]) => {
    it(`${name} stops the scope there`, async () => {
      const { frame, runner, ran } = await pausedIn(statement, 0);
      expect(ran).toEqual([]);
      expect(runner.haltResult).toBe(questions);
      // The statement is not done, so a resume enters it again.
      expect(frame.step).toBe(0);
    });
  });

  it("a condition whose helper swallowed the stop picks no branch", async () => {
    const frame = makeFrame();
    const runner = new Runner(makeMockCtx(), frame, {
      stack: new StateStack(),
      threads: new ThreadStore(),
    });
    const swallows = async (run: Run) => {
      await __call(run, () => questions, { type: "positional", args: [] }).catch(() => {});
      return true;
    };
    await runner.ifElse(0, testRun(), [{ condition: swallows, body: async () => {} }]);
    expect(runner.haltResult).toBe(questions);
    expect(frame.locals["__condbranch_0"]).toBeUndefined();
  });

  // A saved frame records the path of the step it was called from. The calls
  // of two statements with one path could not be told apart on a resume.
  statements.forEach(([name, statement]) => {
    it(`${name} runs under the id of its statement`, async () => {
      expect((await pausedIn(statement, 0)).askedAt).toBe("0");
      expect((await pausedIn(statement, 3)).askedAt).toBe("3");
    });
  });
});
