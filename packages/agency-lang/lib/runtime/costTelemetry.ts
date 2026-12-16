/**
 * Fire-and-forget usage telemetry from a subprocess to its parent, so
 * parent-side cost guards see child LLM spend live AND the parent's
 * per-invocation usage meter (the serve cost seam) accrues the child's full
 * cost/token/attribution breakdown (see
 * docs/superpowers/specs/2026-08-04-full-cost-token-breakdown-design.md).
 *
 * Deliberately dependency-light (the subprocessRunInfo.ts layering pattern):
 * the runtime imports are subprocessRunInfo and runParent, which names the
 * channel: the parent the run's invocation gave it, else the parent process;
 * `NormalizedDelta` is a type-only import (erased at runtime), so this stays a
 * leaf module. The recordPaidUsage sink calls the sender here on every
 * accounted delta; stateStack / accounting must not import ipc.ts.
 *
 * Never blocks and never throws: there is no reply, no listener, and a dead
 * channel is swallowed — the bootstrap disconnect watchdog is about to reap
 * this process anyway.
 */

import type { ParentChannel } from "../host/host.js";
import { parentOf } from "./runParent.js";
import { ipcChildDebug } from "./subprocessRunInfo.js";
import type { RootLog } from "../statelogClient.js";
import type { NormalizedDelta } from "./invocationUsage.js";

/** The UNTRUSTED wire shape a parent receives on `invocationUsage`. Every field
 *  is `unknown`: a version-skewed or malicious child may send anything, so the
 *  parent recovers it field-by-field via `normalizeIpcUsageDelta` before it
 *  reaches the accounting sink. The trusted SEND-side payload is a
 *  `NormalizedDelta` (this message minus `type`). */
export type IpcInvocationUsageMessage = {
  type: "invocationUsage";
  cost?: unknown;
  tokens?: unknown;
  unpricedCallCount?: unknown;
  entry?: unknown;
  provider?: unknown;
  attributionLost?: unknown;
};

/** Relayed once when a process can no longer guarantee that all of its (or a
 *  descendant's) usage telemetry was delivered — makes the owning invocation's
 *  usage a trusted lower bound. Carries no cost. */
export type IpcInvocationUsageIncompleteMessage = {
  type: "invocationUsageIncomplete";
};

export type IpcUsageMessage = IpcInvocationUsageMessage | IpcInvocationUsageIncompleteMessage;

function trySend(channel: ParentChannel, msg: IpcUsageMessage, log: RootLog | undefined): void {
  try {
    channel.send(msg);
  } catch (err) {
    // Channel gone — parent died; the watchdog will exit this process.
    // Swallowed (fire-and-forget invariant), but traceable via the shared
    // child-debug logger (ipcLog is unreachable from this leaf module).
    const detail = err instanceof Error ? err.message : String(err);
    ipcChildDebug(`send telemetry_send_failed ${detail}`, log);
  }
}

function tokensAreZero(tokens: NormalizedDelta["tokens"]): boolean {
  return (
    tokens.inputTokens === 0 &&
    tokens.outputTokens === 0 &&
    tokens.cachedInputTokens === 0 &&
    tokens.cacheCreationInputTokens === 0 &&
    tokens.totalTokens === 0
  );
}

/** Every named cost component AND the total is zero. Checking the whole
 *  breakdown — not just `totalCost` — matters because a known-free provider
 *  result (e.g. `{ inputCost: 0.01, totalCost: 0 }`) carries real component
 *  detail that must survive the subprocess boundary. */
function costIsZero(cost: NormalizedDelta["cost"]): boolean {
  return (
    cost.inputCost === 0 &&
    cost.outputCost === 0 &&
    cost.cachedInputCost === 0 &&
    cost.cacheCreationInputCost === 0 &&
    cost.hostedToolsCost === 0 &&
    cost.totalCost === 0
  );
}

/** A delta carries nothing worth relaying: no cost (any component), no tokens,
 *  no unknown-cost call, no attribution loss, and no attribution the parent
 *  needs. A no-op `addCost(0)` produces an all-zero MANUAL entry (no attribution
 *  worth keeping), so it is suppressed. But an all-zero PROVIDER entry still
 *  carries a `(kind, model)` bucket that must stay topology-invariant, so it is
 *  never suppressed. */
function isNoOpDelta(delta: NormalizedDelta): boolean {
  if (delta.attributionLost) return false;
  if (delta.unpricedCallCount !== 0) return false;
  if (!costIsZero(delta.cost)) return false;
  if (!tokensAreZero(delta.tokens)) return false;
  if (delta.entry !== undefined) {
    if (delta.entry.kind !== "manual") return false;
    if (!costIsZero(delta.entry.cost) || !tokensAreZero(delta.entry.tokens)) return false;
  }
  return true;
}

/** Relay a full normalized usage delta to the parent, once. Sends the complete
 *  nested breakdown (`cost`, `tokens`, `entry`, `unpricedCallCount`,
 *  `attributionLost`). Skips an all-zero delta. `channel` is the run's parent
 *  (`parentOf(ctx)`); a caller with no context leaves it out and gets the
 *  parent process, when there is one. */
export function sendInvocationUsageToParent(
  delta: NormalizedDelta,
  log: RootLog | undefined,
  channel: ParentChannel | null = parentOf({}),
): void {
  if (channel === null) return;
  if (isNoOpDelta(delta)) return;
  trySend(channel, { type: "invocationUsage", ...delta }, log);
}

/** Relay the incompleteness marker to the parent, once. `channel` is as in
 *  `sendInvocationUsageToParent`. */
export function sendInvocationUsageIncompleteToParent(
  log: RootLog | undefined,
  channel: ParentChannel | null = parentOf({}),
): void {
  if (channel === null) return;
  trySend(channel, { type: "invocationUsageIncomplete" }, log);
}
