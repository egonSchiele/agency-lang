import { describe, it as baseIt, expect } from "vitest";
import { CostGuard, GuardExceededError, TimeGuard } from "./guard.js";
import { raiseDroppedTripsAgain, raiseGuardTripsUntilClear } from "./guardTripInterrupt.js";
import { hasInterrupts } from "./interrupts.js";
import type { Run } from "./asyncContext.js";
import { RuntimeContext } from "./state/context.js";
import { State, StateStack } from "./state/stateStack.js";
import { inFrameOf, withTestFrame } from "./__tests__/testHelpers.js";

const it = withTestFrame(baseIt);

const insideCallback: Partial<Run> = { activeCallbacks: [{}] };
const insideFinalize: Partial<Run> = { inFinalize: true };

/** A run with one cost guard over its limit, and a handler that counts how
 *  often it is asked and decides nothing. */
function arrangeCostTrip() {
  const ctx = new RuntimeContext({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
  ctx.runId = "test-run";
  const stack = new StateStack();
  const guard = new CostGuard(1);
  stack.pushGuard(guard);
  guard.scopeIds = [guard.guardId];
  guard.charge(2);
  const handler = { asked: 0 };
  ctx.handlers = [
    {
      fn: async () => {
        handler.asked += 1;
        return undefined;
      },
      liveGuardIds: [],
      stack: null,
    },
  ];
  const check = (where: Partial<Run> = {}) =>
    inFrameOf(ctx, stack, (run) =>
      raiseGuardTripsUntilClear({ ...run, ...where }, stack, new State()),
    );
  return { stack, handler, check };
}

const openQuestions = (stack: StateStack): string[] =>
  Object.keys(stack.other).filter((key) => key.startsWith("__guardTrip_"));

describe("a guard trip in code that cannot pause", () => {
  for (const [place, where] of [
    ["a callback", insideCallback],
    ["a finalize block", insideFinalize],
  ] as const) {
    it(`asks the handler in ${place}, throws the trip, and stores no question`, async () => {
      const { stack, handler, check } = arrangeCostTrip();
      await expect(check(where)).rejects.toBeInstanceOf(GuardExceededError);
      expect(handler.asked).toBe(1);
      expect(openQuestions(stack)).toEqual([]);
    });
  }

  it("asks the handler again at the next check outside the callback", async () => {
    const { stack, handler, check } = arrangeCostTrip();
    await expect(check(insideCallback)).rejects.toBeInstanceOf(GuardExceededError);
    const outcome = await check();
    expect(handler.asked).toBe(2);
    expect(hasInterrupts(outcome)).toBe(true);
    expect(openQuestions(stack)).toHaveLength(1);
  });
});

describe("raiseDroppedTripsAgain", () => {
  /** A time guard that has already thrown its trip. */
  function arrangeReportedTrip() {
    const stack = new StateStack();
    const guard = new TimeGuard(5);
    stack.pushGuard(guard);
    guard.addElapsed(10);
    expect(stack.detectTrippedGuard()).toBeInstanceOf(GuardExceededError);
    expect(stack.firstRaisableTrip()).toBeNull();
    return { stack, guard };
  }
  const runWith = (overrides: Partial<Run> = {}): Run =>
    ({ activeCallbacks: [], inFinalize: false, ...overrides }) as Run;

  it("lets the guard trip again at an ordinary step", () => {
    const { stack, guard } = arrangeReportedTrip();
    raiseDroppedTripsAgain(runWith(), stack);
    expect(stack.firstRaisableTrip()).toBe(guard);
  });

  it("does nothing in a callback or a finalize block, which run while the trip travels", () => {
    const { stack } = arrangeReportedTrip();
    raiseDroppedTripsAgain(runWith(insideCallback), stack);
    raiseDroppedTripsAgain(runWith(insideFinalize), stack);
    expect(stack.firstRaisableTrip()).toBeNull();
  });

  it("does nothing while the guard is held, on its way to being removed", () => {
    const { stack, guard } = arrangeReportedTrip();
    stack.holdGuards([guard.guardId]);
    raiseDroppedTripsAgain(runWith(), stack);
    expect(guard.tripWasReported()).toBe(true);
  });
});
