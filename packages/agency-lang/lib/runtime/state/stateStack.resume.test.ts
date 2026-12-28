import { describe, it, expect } from "vitest";
import { FakeClock } from "../clock.js";
import { TimeGuard } from "../guard.js";
import { StateStack } from "./stateStack.js";

// A resume runs the node again from its first step. Until it is back in the
// frame that paused, a guard's trip must not be found (issue #1694). Only
// that guard's own block can turn the trip into the guard's failure, and the
// handlers around the guard are not registered yet.

/** A stack saved two frames deep, with one time guard over its limit, and
 *  restored for a resume. */
function restoredOverLimit(options: { isRootBudget: boolean }): StateStack {
  const clock = new FakeClock();
  const saved = new StateStack();
  saved.getNewState();
  saved.getNewState();
  const guard = new TimeGuard(100, "report", clock);
  guard.isRootBudget = options.isRootBudget;
  saved.pushGuard(guard);
  clock.advance(150);

  const restored = StateStack.fromJSON(saved.toJSON(), clock);
  restored.deserializeMode();
  return restored;
}

describe("a guard's trip during a resume", () => {
  it("is not found until the last saved frame is claimed", () => {
    const stack = restoredOverLimit({ isRootBudget: false });
    expect(stack.detectStepRaisableTrip()).toBeNull();
    // Runner.shouldSkip asks this one when the guard's timer has fired.
    expect(stack.detectTrippedGuard()).toBeNull();

    stack.getNewState();
    expect(stack.detectStepRaisableTrip()).toBeNull();
    expect(stack.detectTrippedGuard()).toBeNull();

    stack.getNewState();
    expect(stack.detectStepRaisableTrip()).not.toBeNull();
  });

  it("is found at once for a root budget, which asks nobody", () => {
    const stack = restoredOverLimit({ isRootBudget: true });
    expect(stack.detectStepRaisableTrip()).not.toBeNull();
    expect(restoredOverLimit({ isRootBudget: true }).detectTrippedGuard()).not.toBeNull();
  });

  it("is found once a statement finishes with frames still unclaimed", () => {
    const stack = restoredOverLimit({ isRootBudget: false });
    stack.getNewState();
    stack.statementFinished();
    expect(stack.detectStepRaisableTrip()).not.toBeNull();
  });

  it("is held again when the same stack is restored for another resume", () => {
    const stack = restoredOverLimit({ isRootBudget: false });
    stack.statementFinished();
    stack.deserializeMode();
    expect(stack.detectStepRaisableTrip()).toBeNull();
  });
});
