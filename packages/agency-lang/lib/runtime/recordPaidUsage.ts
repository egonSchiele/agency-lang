// The single accounting boundary for the serve cost seam.
//
// Every paid unit of work — an LLM completion/embedding/image (prompt.ts,
// stdlib/embedding.ts, stdlib/image.ts), an `addCost` charge (cost.ts), and a
// subprocess's relayed usage (ipc.ts) — becomes one domain observation or one
// already-recovered IPC delta that flows through this ONE synchronous sink. The
// sink (1) bills the branch's cost guards via `StateStack.billCharge`, (2)
// merges the invocation's usage meter, (3) degrades `complete` when this
// delta lost attribution, and (4) relays the delta upward — then, after it, one
// incompleteness marker on the first meter transition — when the run has a
// parent (`parentOf`: the one its invocation named, or the parent process of
// a subprocess), and (5) tells the caller's `onUsage`. Because they happen
// together, "authoritative cost" never depends on execution topology: the
// same charge counts identically in-process and in a child.

import type { PromptResult, SmolConfig } from "smoltalk";
import type { RuntimeContext } from "./state/context.js";
import type { StateStack } from "./state/stateStack.js";
import type { GraphState } from "./types.js";
import {
  normalizeObservation,
  type NormalizedDelta,
  type ProviderUsageKind,
  type UsageObservation,
} from "./invocationUsage.js";
import {
  sendInvocationUsageToParent,
  sendInvocationUsageIncompleteToParent,
} from "./costTelemetry.js";
import { tellListener, type UsageEvent } from "./hooks.js";
import { parentOf } from "./runParent.js";

type AccountingTarget = {
  ctx: RuntimeContext<GraphState>;
  stack: StateStack;
};

/** THE accounting sink — private to this module. Bills the branch, merges the
 *  meter once, and degrades `complete` when the delta lost attribution. It
 *  then relays the normalized delta upward and, only when a meter transition
 *  actually happened (a first count-overflow inside `merge`, or the
 *  attribution-loss `markIncomplete`), relays ONE incompleteness marker AFTER
 *  the delta. FIFO therefore preserves the recovered money before degrading the
 *  ancestor, and the marker is never sent twice for the same transition. */
function recordUsageDelta(target: AccountingTarget, delta: NormalizedDelta): void {
  target.stack.billCharge(delta.cost.totalCost);
  target.stack.localTokens += delta.tokens.totalTokens;
  const overflowTransition = target.ctx.invocationUsage.merge(delta);
  const attributionTransition = delta.attributionLost
    ? target.ctx.invocationUsage.markIncomplete()
    : false;
  // The send only logs when the channel to the parent is gone. The target
  // carries no run, so that diagnostic goes through the context's client.
  const parent = parentOf(target.ctx);
  sendInvocationUsageToParent(delta, target.ctx.statelogClient, parent);
  if (overflowTransition || attributionTransition) {
    sendInvocationUsageIncompleteToParent(target.ctx.statelogClient, parent);
  }
  const event = usageEventOf(delta);
  if (event !== null) {
    tellListener("onUsage", target.ctx.callbacks.onUsage, event);
  }
}

/** What `onUsage` is told of `delta`, or null for an attempt that never
 *  resolved, which has no entry and no cost. A child's charge that lost its
 *  entry on the way is told as one code added, so no money goes untold. */
function usageEventOf(delta: NormalizedDelta): UsageEvent | null {
  const { cost, tokens } = delta;
  const priced = delta.unpricedCallCount === 0;
  if (delta.entry !== undefined) {
    return { entry: delta.entry, priced, provider: delta.provider };
  }
  return cost.totalCost > 0 ? { entry: { kind: "manual", model: "", cost, tokens }, priced } : null;
}

/** Record one domain observation (a provider outcome or a manual charge) against
 *  an explicit branch target. Normalizes exactly once, then submits to the sink. */
export function recordUsage(
  ctx: RuntimeContext<GraphState>,
  stack: StateStack,
  observation: UsageObservation,
): void {
  recordUsageDelta({ ctx, stack }, normalizeObservation(observation));
}

/** Account one LLM completion (the prompt completion site) as a provider
 *  observation. `asked` is the config the call was sent with. */
export function recordCompletionUsage(
  ctx: RuntimeContext<GraphState>,
  stack: StateStack,
  completion: Pick<PromptResult, "model" | "cost" | "usage">,
  asked: Partial<Pick<SmolConfig, "model" | "provider">>,
  kind: ProviderUsageKind = "completion",
): void {
  recordUsage(ctx, stack, {
    type: "provider",
    kind,
    reportedModel: completion.model,
    configuredModel: asked.model,
    provider: asked.provider,
    cost: completion.cost,
    tokens: completion.usage,
  });
}

/** Record one UNRESOLVED provider attempt: a request that was dispatched to the
 *  provider but never resolved to a priced result (timeout / cancel / a
 *  post-dispatch provider error — possible spend, no price metadata). Adds one
 *  to `unpricedCallCount` (no cost, no tokens). A failure PROVEN before dispatch never calls this. */
export function recordUnresolvedAttempt(
  ctx: RuntimeContext<GraphState>,
  stack: StateStack,
  kind: ProviderUsageKind,
): void {
  recordUsage(ctx, stack, { type: "attempt", kind });
}

/** The narrow IPC entry point into the sink. The delta was ALREADY recovered by
 *  `normalizeIpcUsageDelta`, so this must not normalize again and must not
 *  enforce guards (the IPC handler enforces live-session guards afterward). */
export function recordNormalizedUsageDelta(
  ctx: RuntimeContext<GraphState>,
  stack: StateStack,
  delta: NormalizedDelta,
): void {
  recordUsageDelta({ ctx, stack }, delta);
}

/** Run one provider dispatch as a metered attempt (serve cost seam; each retry
 *  is a fresh attempt). A resolved dispatch is priced later at its completion
 *  site; a dispatched-but-UNRESOLVED attempt records one unresolved attempt so
 *  `unpricedCallCount` goes up. A pre-dispatch failure never enters here.
 *
 *  Returns the dispatch promise UNCHANGED (not wrapped in await/then): the
 *  attempt record is a fire-and-forget side effect on rejection, so this adds no
 *  microtask tick to the caller's timing. That matters — race() determinism
 *  (which loser calls complete before the abort fires) is timing-sensitive, and
 *  wrapping the dispatch would shift it. */
export function meteredDispatch<T>(
  ctx: RuntimeContext<GraphState>,
  stack: StateStack,
  kind: ProviderUsageKind,
  dispatch: () => Promise<T>,
): Promise<T> {
  const pending = dispatch();
  void pending.catch(() => recordUnresolvedAttempt(ctx, stack, kind));
  return pending;
}

/** Mark this invocation's usage as no longer guaranteed complete (an abnormal
 *  subprocess termination). Relays the marker upward once, only on the first
 *  transition, so a mid-tier process forwards a descendant's incompleteness
 *  without spamming. */
export function markInvocationUsageIncompleteAt(ctx: RuntimeContext<GraphState>): void {
  if (ctx.invocationUsage.markIncomplete()) {
    sendInvocationUsageIncompleteToParent(ctx.statelogClient, parentOf(ctx));
  }
}
