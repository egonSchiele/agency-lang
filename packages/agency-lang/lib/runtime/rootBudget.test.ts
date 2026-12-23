import { describe, test, expect, afterEach } from "vitest";
import { installRootBudget, reinstallRootBudget, rootBudgetWatches } from "@/runtime/rootBudget.js";
import { readCause } from "@/runtime/errors.js";
import { StateStack } from "@/runtime/state/stateStack.js";
import { CostGuard, TimeGuard } from "@/runtime/guard.js";
import { nodeHost } from "@/host/node/nodeHost.js";
import { AGENCY_MAX_COST, AGENCY_MAX_TIME } from "@/constants.js";

// Reads the limits from process.env, as the default host does.
const host = nodeHost();

afterEach(() => {
  delete process.env[AGENCY_MAX_COST];
  delete process.env[AGENCY_MAX_TIME];
  // installRootBudget no-ops under AGENCY_IPC=1; clear it so a leak from
  // an IPC-mode test elsewhere can't turn these assertions flaky.
  delete process.env.AGENCY_IPC;
});

describe("rootBudgetWatches", () => {
  const signals = (branch: StateStack, root: StateStack) =>
    rootBudgetWatches(branch, root).map((watch) => watch.signal);

  test("a copy that runs out reports the run's limit and its whole time", async () => {
    // The run has used all but 1 ms of 2000, so the copy is given 1 ms.
    const root = new StateStack();
    const budget = new TimeGuard(2000);
    budget.isRootBudget = true;
    root.pushGuard(budget);
    budget.pause();
    budget.addElapsed(1999 - budget.spentAmount());
    const branch = new StateStack();
    branch.rehydrateInheritedGuardsFrom(root);
    branch.guards.forEach((g) => g.resume(branch));

    const [watch] = rootBudgetWatches(branch, root);
    await new Promise((resolve) => watch.signal.addEventListener("abort", resolve));

    expect(readCause(watch.signal.reason)).toMatchObject({ kind: "guardTrip", limit: 1 });
    const cause = readCause(watch.overrun());
    expect(cause).toMatchObject({ kind: "guardTrip", dimension: "time", limit: 2000 });
    expect(cause?.kind === "guardTrip" && cause.spent >= 2000).toBe(true);
    branch.guards.forEach((g) => g.pause());
    root.popGuard();
  });

  test("lists a root time budget, and no other guard", () => {
    process.env[AGENCY_MAX_COST] = "0.5";
    process.env[AGENCY_MAX_TIME] = "60000";
    const stack = new StateStack();
    installRootBudget(stack, host);
    const ordinary = new TimeGuard(60000);
    stack.pushGuard(ordinary);
    const root = stack.guards.find((g) => g instanceof TimeGuard && g.isRootBudget);

    expect(signals(stack, stack)).toEqual([root?.armedSignal()]);
    expect(ordinary.armedSignal()).toBeDefined();
    while (stack.guards.length > 0) {
      stack.popGuard();
    }
  });

  test("a branch's copy of a root time budget is listed", () => {
    process.env[AGENCY_MAX_TIME] = "60000";
    const parent = new StateStack();
    installRootBudget(parent, host);
    const branch = new StateStack();
    branch.rehydrateInheritedGuardsFrom(parent);
    branch.guards.forEach((g) => g.resume(branch));

    expect(signals(branch, parent)).toHaveLength(1);
    branch.guards.forEach((g) => g.pause());
    parent.popGuard();
  });

  test("is empty with no root budget", () => {
    const stack = new StateStack();
    stack.pushGuard(new TimeGuard(60000));
    expect(signals(stack, stack)).toEqual([]);
    stack.popGuard();
  });
});

describe("installRootBudget", () => {
  test("pushes a CostGuard for a non-negative cost", () => {
    process.env[AGENCY_MAX_COST] = "0.5";
    const stack = new StateStack();
    installRootBudget(stack, host);
    expect(stack.guards.some((g) => g instanceof CostGuard)).toBe(true);
  });
  test("cost 0 still installs (local-only limit)", () => {
    process.env[AGENCY_MAX_COST] = "0";
    const stack = new StateStack();
    installRootBudget(stack, host);
    expect(stack.guards.some((g) => g instanceof CostGuard)).toBe(true);
  });
  test("negative cost installs nothing", () => {
    process.env[AGENCY_MAX_COST] = "-1";
    const stack = new StateStack();
    installRootBudget(stack, host);
    expect(stack.guards.length).toBe(0);
  });
  test("time <= 0 installs nothing; time > 0 installs a TimeGuard", () => {
    process.env[AGENCY_MAX_TIME] = "0";
    const s1 = new StateStack();
    installRootBudget(s1, host);
    expect(s1.guards.length).toBe(0);

    process.env[AGENCY_MAX_TIME] = "5000";
    const s2 = new StateStack();
    installRootBudget(s2, host);
    expect(s2.guards.some((g) => g instanceof TimeGuard)).toBe(true);
  });
  test("no env vars: no guards", () => {
    const stack = new StateStack();
    installRootBudget(stack, host);
    expect(stack.guards.length).toBe(0);
  });
  test("malformed values FAIL CLOSED: refuse the run, never run unbounded", () => {
    process.env[AGENCY_MAX_COST] = "abc";
    expect(() => installRootBudget(new StateStack(), host)).toThrow(/finite number/);
    delete process.env[AGENCY_MAX_COST];
    process.env[AGENCY_MAX_TIME] = "Infinity";
    expect(() => installRootBudget(new StateStack(), host)).toThrow(/finite number/);
  });
  test("no-op in IPC mode (child budgets are the parent guard's job)", () => {
    process.env[AGENCY_MAX_COST] = "0.5";
    process.env.AGENCY_IPC = "1";
    const stack = new StateStack();
    installRootBudget(stack, host);
    expect(stack.guards.length).toBe(0);
  });
  test("both set: cost then time, both installed", () => {
    process.env[AGENCY_MAX_COST] = "1.5";
    process.env[AGENCY_MAX_TIME] = "60000";
    const stack = new StateStack();
    installRootBudget(stack, host);
    expect(stack.guards).toHaveLength(2);
    expect(stack.guards[0]).toBeInstanceOf(CostGuard);
    expect(stack.guards[1]).toBeInstanceOf(TimeGuard);
  });
});

describe("installRootBudget with a context budget (config, no flag)", () => {
  test("installs cost and time guards from the context budget when no env is set", () => {
    const stack = new StateStack();
    installRootBudget(stack, host, { maxCost: 2, maxTimeMs: 5000 });
    expect(stack.guards.some((g) => g instanceof CostGuard)).toBe(true);
    expect(stack.guards.some((g) => g instanceof TimeGuard)).toBe(true);
  });
  test("context cost 0 installs (local-only limit); negative installs nothing", () => {
    const zero = new StateStack();
    installRootBudget(zero, host, { maxCost: 0 });
    expect(zero.guards.some((g) => g instanceof CostGuard)).toBe(true);

    const neg = new StateStack();
    installRootBudget(neg, host, { maxCost: -1 });
    expect(neg.guards.length).toBe(0);
  });
  test("context time <= 0 installs nothing", () => {
    const stack = new StateStack();
    installRootBudget(stack, host, { maxTimeMs: 0 });
    expect(stack.guards.length).toBe(0);
  });
  test("the env flag wins over the context budget, per dimension", () => {
    // Env disables cost; a context cost would have installed one — env wins.
    process.env[AGENCY_MAX_COST] = "-1";
    const disabled = new StateStack();
    installRootBudget(disabled, host, { maxCost: 5 });
    expect(disabled.guards.some((g) => g instanceof CostGuard)).toBe(false);
    delete process.env[AGENCY_MAX_COST];

    // Env sets cost; a disabling context is ignored — env wins.
    process.env[AGENCY_MAX_COST] = "0.5";
    const enabled = new StateStack();
    installRootBudget(enabled, host, { maxCost: -1 });
    expect(enabled.guards.some((g) => g instanceof CostGuard)).toBe(true);
  });
  test("no-op in IPC mode even with a context budget", () => {
    process.env.AGENCY_IPC = "1";
    const stack = new StateStack();
    installRootBudget(stack, host, { maxCost: 5, maxTimeMs: 5000 });
    expect(stack.guards.length).toBe(0);
  });
  test("a non-finite context budget FAILS CLOSED (Infinity/NaN never uncaps spend)", () => {
    // Infinity would install an effectively unbounded guard; NaN (NaN >= 0 is
    // false) would install none. Both must refuse the run instead. This is the
    // gate for every non-env ingress: agency.json bake and runtime overrides.
    expect(() => installRootBudget(new StateStack(), host, { maxCost: Infinity })).toThrow(
      /budget\.maxCost is not a finite number/,
    );
    expect(() => installRootBudget(new StateStack(), host, { maxCost: NaN })).toThrow(
      /budget\.maxCost is not a finite number/,
    );
    expect(() => installRootBudget(new StateStack(), host, { maxTimeMs: Infinity })).toThrow(
      /budget\.maxTime is not a finite number/,
    );
  });
});

describe("reinstallRootBudget (resume: host-authoritative limit)", () => {
  test("clamps the restored root guard's limit to the host value, keeping the guard", () => {
    const stack = new StateStack();
    // A restored root guard whose limit the client inflated to 999.
    const restored = new CostGuard(999);
    restored.isRootBudget = true;
    stack.pushGuard(restored);

    reinstallRootBudget(stack, host, { maxCost: 1 });

    const roots = stack.guards.filter(
      (g): g is CostGuard => g instanceof CostGuard && g.isRootBudget,
    );
    expect(roots).toHaveLength(1);
    // SAME instance (so its accumulated spend survives), with the HOST limit.
    expect(roots[0]).toBe(restored);
    expect(roots[0].costLimit).toBe(1);
  });

  test("clamps a restored time guard's limit too", () => {
    const stack = new StateStack();
    const restored = new TimeGuard(999_999);
    restored.isRootBudget = true;
    stack.pushGuard(restored);

    reinstallRootBudget(stack, host, { maxTimeMs: 5000 });

    const roots = stack.guards.filter(
      (g): g is TimeGuard => g instanceof TimeGuard && g.isRootBudget,
    );
    expect(roots).toHaveLength(1);
    expect(roots[0]).toBe(restored);
    expect(roots[0].timeLimit).toBe(5000);
  });

  test("installs a fresh root guard when the checkpoint had none but the host caps", () => {
    const stack = new StateStack();
    reinstallRootBudget(stack, host, { maxCost: 2 });
    const roots = stack.guards.filter(
      (g): g is CostGuard => g instanceof CostGuard && g.isRootBudget,
    );
    expect(roots).toHaveLength(1);
    expect(roots[0].costLimit).toBe(2);
  });

  test("preserves a non-root (user) guard", () => {
    const stack = new StateStack();
    const userGuard = new CostGuard(5); // isRootBudget defaults to false
    stack.pushGuard(userGuard);

    reinstallRootBudget(stack, host, { maxCost: 1 });

    expect(stack.guards).toContain(userGuard);
  });

  test("no host budget: drops the restored root guard", () => {
    const stack = new StateStack();
    const restored = new CostGuard(999);
    restored.isRootBudget = true;
    stack.pushGuard(restored);

    reinstallRootBudget(stack, host, undefined);

    expect(stack.guards.some((g) => g.isRootBudget)).toBe(false);
  });

  test("no-op in IPC mode (parent owns the budget)", () => {
    process.env.AGENCY_IPC = "1";
    const stack = new StateStack();
    const restored = new CostGuard(999);
    restored.isRootBudget = true;
    stack.pushGuard(restored);

    reinstallRootBudget(stack, host, { maxCost: 1 });

    expect(stack.guards).toEqual([restored]);
    expect(restored.costLimit).toBe(999);
  });
});

// The budget of the program that starts the run, from its `hostConfig`.
// A program run from inside another run's shell inherits that run's
// variables, and its own flags must still decide its limits.
describe("the starting program's budget", () => {
  function limits(stack: StateStack): { cost?: number; timeMs?: number } {
    const cost = stack.guards.find((g) => g instanceof CostGuard) as CostGuard | undefined;
    const time = stack.guards.find((g) => g instanceof TimeGuard) as TimeGuard | undefined;
    return { cost: cost?.costLimit, timeMs: time?.timeLimit };
  }

  test("beats an inherited variable, whether it is lower or higher", () => {
    process.env[AGENCY_MAX_COST] = "5";
    const lower = new StateStack();
    installRootBudget(lower, host, undefined, { maxCost: 2 });
    expect(limits(lower).cost).toBe(2);

    process.env[AGENCY_MAX_COST] = "1";
    const higher = new StateStack();
    installRootBudget(higher, host, undefined, { maxCost: 20 });
    expect(limits(higher).cost).toBe(20);
  });

  test("leaves a dimension it does not name to the inherited variable", () => {
    process.env[AGENCY_MAX_COST] = "5";
    process.env[AGENCY_MAX_TIME] = "60000";
    const stack = new StateStack();
    installRootBudget(stack, host, undefined, { maxCost: 2 });
    expect(limits(stack)).toEqual({ cost: 2, timeMs: 60000 });
  });

  test("beats the context budget too", () => {
    const stack = new StateStack();
    installRootBudget(stack, host, { maxCost: 9, maxTimeMs: 1000 }, { maxCost: 2 });
    expect(limits(stack)).toEqual({ cost: 2, timeMs: 1000 });
  });

  test("applies the disable rule: a negative cost means no limit, even under a variable", () => {
    process.env[AGENCY_MAX_COST] = "5";
    const stack = new StateStack();
    installRootBudget(stack, host, undefined, { maxCost: -1 });
    expect(stack.guards.length).toBe(0);
  });

  test("clamps a restored root guard on a resume, over an inherited variable", () => {
    process.env[AGENCY_MAX_COST] = "5";
    const stack = new StateStack();
    const restored = new CostGuard(999);
    restored.isRootBudget = true;
    stack.pushGuard(restored);

    reinstallRootBudget(stack, host, undefined, { maxCost: 2 });

    expect(restored.costLimit).toBe(2);
  });

  test("refuses a number that is not finite", () => {
    expect(() => installRootBudget(new StateStack(), host, undefined, { maxCost: NaN })).toThrow(
      /hostConfig budget\.maxCost/,
    );
  });
});
