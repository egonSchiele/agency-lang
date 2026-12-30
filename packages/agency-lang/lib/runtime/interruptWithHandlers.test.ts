import { describe, expect, it } from "vitest";
import {
  currentRun,
  detachedRun,
  runInTestContext,
  withPushedHandler,
  type Run,
} from "./asyncContext.js";
import {
  approve,
  interruptWithHandlers,
  isApproved,
  isRejected,
  type Approved,
  type Interrupt,
  type Rejected,
} from "./interrupts.js";
import { withResumableScope } from "./resumableScope.js";
import { ThreadStore } from "./state/threadStore.js";
import type { HandlerFn } from "./types.js";
import { makeMockCtx } from "./__tests__/testHelpers.js";

type Outcome = Interrupt[] | Approved | Rejected;

/** More raises than MAX_HANDLER_CHAIN_DEPTH allows one inside another. */
const RAISES_AT_ONCE = 15;

/** Raise `effect` from `run` and ask the handlers. */
function raise(run: Run, effect: string): Promise<Outcome> {
  return interruptWithHandlers(run, effect, `raised ${effect}`, {}, "test");
}

/** Raise `effect` many times at once. Each raise has a run of its own, as each
 *  tool call in one round does. */
function raiseAtOnce(run: Run, effect: string): Promise<Outcome[]> {
  return Promise.all(
    Array.from({ length: RAISES_AT_ONCE }, () => raise(detachedRun(run, {}), effect)),
  );
}

/** Run `body` in a step, with `handlers` registered, the first one outermost. */
async function inStep(
  ctx: ReturnType<typeof makeMockCtx>,
  handlers: HandlerFn[],
  body: (run: Run) => Promise<void>,
): Promise<void> {
  await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), () =>
    withResumableScope({ name: "raises" }, async (scope) => {
      await scope.step(() => {
        const run = currentRun();
        const register = (remaining: HandlerFn[]): Promise<void> => {
          if (remaining.length === 0) {
            return body(run);
          }
          const [handler, ...inner] = remaining;
          return withPushedHandler(run.ctx, handler, () => register(inner), [], run.stack);
        };
        return register(handlers);
      });
    }),
  );
}

// A handler never hears its own raise: the dispatcher skips the entry that is
// running. A raise inside a handler that no other handler settles is refused,
// because a handler cannot pause to ask a person.
//
// Every handler here takes its own run with `currentRun()` on its first line.
// The list of running handlers and the nesting depth are kept on that run, so
// a handler that raised from the outer run would not be nested at all.
describe("raising inside a handler", () => {
  it("refuses a handler's own raise and does not enter the handler again", async () => {
    let timesCalled = 0;
    let innerOutcome: Outcome | undefined;
    let outerOutcome: Outcome | undefined;
    const raisingHandler: HandlerFn = async () => {
      const run = currentRun();
      timesCalled += 1;
      innerOutcome = await raise(run, "inner");
      return approve("outer-ok");
    };
    await inStep(makeMockCtx(), [raisingHandler], async (run) => {
      outerOutcome = await raise(run, "outer");
    });
    expect(timesCalled).toBe(1);
    expect(isRejected(innerOutcome)).toBe(true);
    expect((innerOutcome as Rejected).value).toContain('Cannot ask the user about "inner"');
    expect(isApproved(outerOutcome)).toBe(true);
    expect((outerOutcome as Approved).value).toBe("outer-ok");
  });

  // One function registered twice is two entries. Each hears the raise of the
  // other once. The raise made then finds both of them running, so it is
  // refused. The counts are exact because a broken exclusion makes them larger.
  it("lets a second registration of the same handler hear the raise once", async () => {
    let heardInner = 0;
    let refusals = 0;
    const raisingHandler: HandlerFn = async (request) => {
      const run = currentRun();
      if (request.effect === "inner") {
        heardInner += 1;
      }
      const outcome = await raise(run, "inner");
      if (isRejected(outcome)) {
        refusals += 1;
      }
      return approve();
    };
    await inStep(makeMockCtx(), [raisingHandler, raisingHandler], async (run) => {
      await raise(run, "outer");
    });
    expect(heardInner).toBe(2);
    expect(refusals).toBe(2);
  });

  it("leaves nothing behind for the next raise after a refusal", async () => {
    const ctx = makeMockCtx();
    const raisingHandler: HandlerFn = async () => {
      await raise(currentRun(), "inner");
      return approve();
    };
    await inStep(ctx, [raisingHandler], async (run) => {
      await raise(run, "outer");
    });
    let outcome: Outcome | undefined;
    await inStep(ctx, [async () => approve("fresh")], async (run) => {
      outcome = await raise(run, "normal");
    });
    expect(isApproved(outcome)).toBe(true);
    expect((outcome as Approved).value).toBe("fresh");
  });

  // A round of tool calls raises many interrupts at once. The depth limit
  // counts handlers running one inside another, so a wide round must not
  // reach it.
  it("allows many raises at once that are not nested", async () => {
    let outcomes: Outcome[] = [];
    // The wait lets the raises overlap.
    const approveHandler: HandlerFn = async () => {
      await Promise.resolve();
      return approve("ok");
    };
    await inStep(makeMockCtx(), [approveHandler], async (run) => {
      outcomes = await raiseAtOnce(run, "read-file");
    });
    expect(outcomes).toHaveLength(RAISES_AT_ONCE);
    expect(outcomes.every(isApproved)).toBe(true);
  });

  // Each "outer" raise makes one "inner" raise in the handler, so each path is
  // two deep. The limit has to count that, and not the total over all paths.
  // The outer handler hears the inner raises, and the depth it sees shows that
  // they really are nested.
  it("allows many raises at once that each nest once", async () => {
    let outcomes: Outcome[] = [];
    const innerDepths: number[] = [];
    const innerOutcomes: Outcome[] = [];
    const approveInner: HandlerFn = async (request) => {
      if (request.effect === "inner") {
        innerDepths.push(currentRun().handlerChainDepth);
      }
      return approve("ok");
    };
    const raiseOnce: HandlerFn = async (request) => {
      const run = currentRun();
      if (request.effect === "outer") {
        innerOutcomes.push(await raise(run, "inner"));
      }
      return approve("ok");
    };
    await inStep(makeMockCtx(), [approveInner, raiseOnce], async (run) => {
      outcomes = await raiseAtOnce(run, "outer");
    });
    expect(outcomes).toHaveLength(RAISES_AT_ONCE);
    expect(outcomes.every(isApproved)).toBe(true);
    expect(innerOutcomes).toHaveLength(RAISES_AT_ONCE);
    expect(innerOutcomes.every(isApproved)).toBe(true);
    expect(innerDepths).toEqual(Array.from({ length: RAISES_AT_ONCE }, () => 2));
  });
});
