// The transport-agnostic interrupt loop: given a result that may carry surfaced
// interrupts, decide each one and resume until the run finishes. This is the
// loop `resolveCliInterrupts` used to inline; extracting it lets both a local
// run (resume in-process) and `remote call` (resume over HTTP) share one
// mechanism, differing only in the injected `respond` and `decide`.

import { hasInterrupts } from "./interrupts.js";
import type { Interrupt, InterruptResult } from "./interrupts.js";
import { approve, reject } from "./interruptResponse.js";
import type { InterruptResponse } from "./interruptResponse.js";
import { checkPolicyExplicit } from "./policy.js";
import { resolvePolicyDirs } from "./policyDirs.js";
import { defaultHost } from "#default-host";
import type { Policy } from "./policy.js";
import { decisionApproves, decisionIsRemembered } from "./interruptPromptTable.js";
import { terminalPrompt, terminalValuePrompt } from "./interruptPrompts.js";
import { rememberedAnswerKey } from "./interruptSource.js";
import type { PromptFn, ValuePromptFn } from "./interruptPrompts.js";

export type { InterruptResult } from "./interrupts.js";

/** Resume a paused run. Kept generic over the result shape so a local run
 *  preserves its full `RunNodeResult` while the remote client uses a minimal
 *  `{ data }`. */
export type ResumeFn<R extends InterruptResult> = (
  interrupts: Interrupt[],
  responses: InterruptResponse[],
) => Promise<R>;

/** Decide one surfaced interrupt. */
export type DecideFn = (interrupt: Interrupt) => Promise<InterruptResponse>;

/** Decide every interrupt in a batch: one response per interrupt, in order. */
export type DecideBatchFn = (interrupts: Interrupt[]) => Promise<InterruptResponse[]>;

/**
 * Loop until the run stops pausing: `decideBatch` the surfaced interrupts,
 * then `respond` (resume) with the responses, and repeat. Pure of transport,
 * prompts, and policy — those live in the injected callbacks.
 */
export async function resolveInterruptBatches<R extends InterruptResult>(
  result: R,
  respond: ResumeFn<R>,
  decideBatch: DecideBatchFn,
): Promise<R> {
  while (hasInterrupts(result.data)) {
    const interrupts = result.data;
    result = await respond(interrupts, await decideBatch(interrupts));
  }
  return result;
}

/** `resolveInterruptBatches`, deciding the interrupts of a batch one at a
 *  time, in order. */
export async function resolveInterrupts<R extends InterruptResult>(
  result: R,
  respond: ResumeFn<R>,
  decide: DecideFn,
): Promise<R> {
  return resolveInterruptBatches(result, respond, async (interrupts) => {
    const responses: InterruptResponse[] = [];
    for (const interrupt of interrupts) {
      responses.push(await decide(interrupt));
    }
    return responses;
  });
}

export type BuildDeciderOptions = {
  /** Client-endpoint policy. Omitted for local `run` (its policy acts in-chain,
   *  and re-applying it here would auto-approve interrupts a handler propagated
   *  — finding 1). Passed for `remote call`, which has no in-chain handler. */
  policy?: Policy;
  interactive: boolean;
  prompt?: PromptFn;
  valuePrompt?: ValuePromptFn;
};

/**
 * Build the per-interrupt decision function. Policy runs first for every
 * interrupt: an explicit reject settles immediately, carrying the matched
 * rule's `rejectMessage`, when one was set, as the rejection's reason. An
 * explicit approve settles a statement interrupt, and settles a
 * value-expecting one with no value (a null answer, which the effect gives
 * a meaning) unless the run is interactive, where a person can supply the
 * value at the value prompt instead. Only when the policy leaves an
 * interrupt "unsettled" (`propagate` or no-match) does interactivity apply
 * on its own: a value-expecting interrupt uses the value prompt, a
 * statement interrupt the ordinary prompt, and a non-interactive run
 * rejects (fail-closed). "Always"
 * answers are remembered for the run, per effect and per source: one for
 * the program's own `std::bash` does not cover another agent's, and one
 * agent's does not cover another's (`rememberedAnswerKey`). The result
 * is always an approve/reject response — never `propagate`, so it can never be
 * sent over a resume boundary.
 */
export function buildDecider(options: BuildDeciderOptions): DecideFn {
  const prompt = options.prompt ?? terminalPrompt;
  const valuePrompt = options.valuePrompt ?? terminalValuePrompt;
  const remembered: Record<string, "approve" | "reject"> = Object.create(null);
  // Resolved once here, so no decision reads the disk.
  const dirs = options.policy ? resolvePolicyDirs(defaultHost()) : null;

  return async (interrupt) => {
    const decision =
      options.policy && dirs ? checkPolicyExplicit(options.policy, interrupt, dirs) : null;
    if (decision?.type === "reject") {
      return reject(decision.message);
    }
    if (interrupt.expectsValue) {
      if (options.interactive) {
        return valuePrompt(interrupt);
      }
      return decision?.type === "approve" ? approve() : reject();
    }
    if (decision?.type === "approve") {
      return approve();
    }

    // Null for an interrupt whose source is not known: it is asked about
    // every time.
    const key = rememberedAnswerKey(interrupt);
    let action = key === null ? undefined : remembered[key];
    if (!action && options.interactive) {
      const answer = await prompt(interrupt);
      action = decisionApproves(answer) ? "approve" : "reject";
      if (key !== null && decisionIsRemembered(answer)) {
        remembered[key] = action;
      }
    }
    return action === "approve" ? approve() : reject();
  };
}
