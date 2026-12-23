import { AGENCY_MAX_COST, AGENCY_MAX_TIME } from "../constants.js";
import { CostGuard, TimeGuard } from "./guard.js";
import { AgencyCancelledError, makeAbortCause, readCause } from "./errors.js";
import type { Host, HostSettings } from "../host/host.js";
import { isIpcMode } from "./subprocessRunInfo.js";
import type { StateStack } from "./state/stateStack.js";

/** The host-authoritative root limits: the CLI flag (AGENCY_MAX_COST /
 *  AGENCY_MAX_TIME env vars) if set, else the resolved config `budget`. The flag
 *  wins per dimension, so `agency run --max-cost` still overrides an
 *  `agency.json` budget; a served agent, which has no flag, is governed by the
 *  budget its host bound via runtime-config overrides. `undefined` means "no
 *  cap this dimension"; a value still passes through the disable rule at the
 *  call site (cost < 0 / time <= 0 install nothing). FAILS CLOSED on a
 *  malformed value.
 *
 *  `hostBudget` is the budget of the program that starts the run, from its
 *  `hostConfig` option. It beats the env vars, per dimension: a program run
 *  from inside another run's shell inherits that run's vars, and its own
 *  flags must still decide its limits, as `agency run --max-cost` decides
 *  its child's. `contextBudget` never beats the env vars, because it may
 *  hold a served request's `config.budget`, which must not raise the
 *  operator's cap. */
function resolveRootLimits(
  settings: HostSettings,
  contextBudget?: RootBudget,
  hostBudget?: RootBudget,
): {
  cost?: number;
  timeMs?: number;
} {
  return {
    cost: rootLimit({
      fromHost: hostBudget?.maxCost,
      hostName: "hostConfig budget.maxCost",
      raw: settings.read(AGENCY_MAX_COST) ?? undefined,
      variable: AGENCY_MAX_COST,
      fromContext: contextBudget?.maxCost,
      contextName: "budget.maxCost",
    }),
    timeMs: rootLimit({
      fromHost: hostBudget?.maxTimeMs,
      hostName: "hostConfig budget.maxTime",
      raw: settings.read(AGENCY_MAX_TIME) ?? undefined,
      variable: AGENCY_MAX_TIME,
      fromContext: contextBudget?.maxTimeMs,
      contextName: "budget.maxTime",
    }),
  };
}

/** A budget as the context holds it: dollars, and milliseconds. */
export type RootBudget = { maxCost?: number; maxTimeMs?: number };

/** One dimension's limit: the starting program's, else the env var's, else
 *  the context budget's. */
function rootLimit(sources: {
  fromHost: number | undefined;
  hostName: string;
  raw: string | undefined;
  variable: string;
  fromContext: number | undefined;
  contextName: string;
}): number | undefined {
  if (sources.fromHost !== undefined) {
    return finiteContextBudget(sources.fromHost, sources.hostName);
  }
  if (sources.raw !== undefined) {
    return parseBudgetValue(sources.raw, sources.variable);
  }
  if (sources.fromContext !== undefined) {
    return finiteContextBudget(sources.fromContext, sources.contextName);
  }
  return undefined;
}

function pushRootGuard(stack: StateStack, guard: CostGuard | TimeGuard): void {
  // The operator's ceiling: never raises an interrupt, never extendable by user
  // code. Serialized with the guard.
  guard.isRootBudget = true;
  stack.pushGuard(guard);
}

/** A root time budget that a branch holds an armed copy of: the copy's
 *  signal, which fires when the time is up, and the overrun to report then. */
export type RootBudgetWatch = { signal: AbortSignal; overrun: () => unknown };

/** The root time budgets `branchStack` holds armed copies of. A root budget
 *  is never granted more, so whatever a listener stops need not be
 *  continued. `rootStack` is the run's own stack, whose budgets hold the
 *  limits the run was given. */
export function rootBudgetWatches(
  branchStack: StateStack,
  rootStack: StateStack,
): RootBudgetWatch[] {
  const watches: RootBudgetWatch[] = [];
  for (const copy of branchStack.guards.filter((guard) => guard.isRootBudget)) {
    const signal = copy.armedSignal();
    if (signal === undefined) {
      continue;
    }
    const budget = rootStack.guards.find((g) => g.isRootBudget && g.guardId === copy.guardId);
    watches.push({ signal, overrun: () => wholeRunOverrun(signal.reason, budget?.currentLimit()) });
  }
  return watches;
}

/** A copy's trip, restated for the whole run. A copy is given the time that
 *  was left when its branch started, so its own trip names that figure. The
 *  run has used its whole limit plus whatever the copy ran over by. */
function wholeRunOverrun(reason: unknown, limit: number | undefined): unknown {
  const cause = readCause(reason);
  if (cause?.kind !== "guardTrip" || limit === undefined) {
    return reason;
  }
  return new AgencyCancelledError(
    `guard exceeded: time limit ${limit}`,
    makeAbortCause({ ...cause, limit, spent: limit + Math.max(0, cause.spent - cause.limit) }),
  );
}

/** Install a root cost/time budget. Applies the disable rule: cost < 0 installs
 *  nothing; time <= 0 installs nothing (cost 0 IS a real limit — no paid spend,
 *  local-models-only). Called once at the root, next to installRunPolicyHandler,
 *  before the node body runs, so the budget is outermost and cannot be bypassed.
 *  No-op in IPC subprocesses: the parent's budget covers a child. The parent
 *  counts the child's spend and time, and stops the child when its time
 *  budget runs out (`rootBudgetWatches`).
 *
 *  pushGuard() installs immediately, so a time budget's clock starts at run
 *  start — the intended whole-run semantics. input() waits and interrupt
 *  handlers pause it like any other time guard. An interrupt that goes to a
 *  person ends the run's leg, and the resume starts from the checkpoint's
 *  elapsed time. */
export function installRootBudget(
  stack: StateStack,
  host: Host,
  contextBudget?: RootBudget,
  hostBudget?: RootBudget,
): void {
  if (isIpcMode()) return;
  const { cost, timeMs } = resolveRootLimits(host.settings, contextBudget, hostBudget);
  if (cost !== undefined && cost >= 0) pushRootGuard(stack, new CostGuard(cost));
  if (timeMs !== undefined && timeMs > 0)
    pushRootGuard(stack, new TimeGuard(timeMs, undefined, host.clock));
}

/** Re-assert the root budget on a RESUMED exec context. The root guard is
 *  serialized with the checkpoint, so on a stateless served resume its limit
 *  arrives from a client-controllable payload — a crafted resume could raise the
 *  ceiling. Clamp the restored root guard's LIMIT to the host value while
 *  KEEPING the guard (and its accumulated spend/elapsed):
 *
 *  - the limit becomes host-authoritative and un-raisable from the client;
 *  - accumulated spend is preserved, so the trusted in-process CLI resume path
 *    stays cumulative across legs — no regression — and a served client that
 *    lowers its own reported spend only hurts itself (same residual gap a
 *    stateless resume always has);
 *  - arming is untouched (restored guards are un-armed by restoreState), so this
 *    can't reintroduce a timer pop-race.
 *
 *  A dimension the host no longer caps has its restored root guard dropped
 *  (through `uninstall`); a dimension the host caps but the checkpoint had no
 *  root guard for gets a fresh guard. No-op in IPC. */
export function reinstallRootBudget(
  stack: StateStack,
  host: Host,
  contextBudget?: RootBudget,
  hostBudget?: RootBudget,
): void {
  if (isIpcMode()) return;
  const { cost, timeMs } = resolveRootLimits(host.settings, contextBudget, hostBudget);
  const clock = host.clock;
  const hostCost = cost !== undefined && cost >= 0 ? cost : undefined;
  const hostTimeMs = timeMs !== undefined && timeMs > 0 ? timeMs : undefined;

  let sawCost = false;
  let sawTime = false;
  const dropped: (CostGuard | TimeGuard)[] = [];
  for (const guard of stack.guards) {
    if (!guard.isRootBudget) continue;
    if (guard instanceof CostGuard) {
      sawCost = true;
      // Direct clamp (not extendBudget, which only grants upward): the host
      // ceiling replaces whatever the checkpoint carried, preserving `spent`.
      if (hostCost !== undefined) guard.costLimit = hostCost;
      else dropped.push(guard);
    } else if (guard instanceof TimeGuard) {
      sawTime = true;
      if (hostTimeMs !== undefined) guard.timeLimit = hostTimeMs;
      else dropped.push(guard);
    }
  }

  if (dropped.length > 0) {
    for (const guard of dropped) guard.uninstall(stack);
    stack.guards = stack.guards.filter((g) => !dropped.includes(g as CostGuard | TimeGuard));
    stack.rebuildAbortSignal();
  }

  // The host caps a dimension the checkpoint had no root guard for.
  if (!sawCost && hostCost !== undefined) pushRootGuard(stack, new CostGuard(hostCost));
  if (!sawTime && hostTimeMs !== undefined)
    pushRootGuard(stack, new TimeGuard(hostTimeMs, undefined, clock));
}

/** FAIL CLOSED on a malformed budget value. The env is an internal
 *  carrier and the CLI validates before setting it, so a non-finite
 *  value here means a hand-set env or a bug — and for a cost-control
 *  feature, silently running UNBOUNDED is the wrong failure direction.
 *  Refuse the run instead. (Negative values are not malformed: they are
 *  the documented disable range and fall through the install checks.) */
/** FAIL CLOSED on a non-finite config/override budget number. Env values go
 *  through parseBudgetValue; this guards the RuntimeContext path (an agency.json
 *  bake or a programmatic `withRuntimeConfigOverrides` value), where
 *  TypeScript's `number` still admits NaN/Infinity. A non-finite cap is the
 *  wrong direction for a budget — Infinity installs an effectively unbounded
 *  guard, and NaN (NaN >= 0 is false) installs none at all — so refuse the run.
 *  Negatives are fine: they are the documented disable range. */
function finiteContextBudget(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(
      `${name} is not a finite number (got ${value}). Refusing to run without ` +
        `the requested budget — fix the config or the runtime override.`,
    );
  }
  return value;
}

function parseBudgetValue(raw: string, name: string): number {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) {
    throw new Error(
      `${name} is set but not a finite number (got "${raw}"). Refusing to ` +
        `run without the requested budget — unset it or pass a valid value.`,
    );
  }
  return n;
}
