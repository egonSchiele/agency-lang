// What a process tells a child about an interrupt the child raised. The
// one place that decides it: `handleChildInterrupt` in ipc.ts runs this
// process's handler chain and hands the outcome here. See
// docs/dev/runtime/subprocess-ipc.md, "A parent that sends on what it has
// no answer for".
import type { UnansweredChildInterrupts } from "../config/config.js";
import type { Run } from "./asyncContext.js";
import {
  outcomeForRunThatCannotPause,
  type HandlerChainOutcome,
  type InterruptSource,
} from "./interrupts.js";

/** The part of a child's session a reply depends on: who the child is
 *  (`source` is set for another agent, and left out for a child process),
 *  and the run of the call that started it. */
export type AskingChild = {
  source?: InterruptSource;
  branchRun: Run;
};

/** A child process's own approval does not stand alone in a program that
 *  set `sandbox.unansweredChildInterrupts` to "propagate": "no response"
 *  becomes "propagated", which beats an approval in the child's merge
 *  (`mergeChainOutcomes`). So the interrupt goes to the person, as it does
 *  when the child has no handler at all.
 *
 *  Only a child process is covered: a session with no source. Another
 *  agent (a session with a source) keeps the outcome as it is, since its
 *  own handlers and serving policy decide for its own machine. The session
 *  decides, never the interrupt's `from`: a child process that passes on
 *  another agent's interrupt is still a child process. */
export function outcomeForChildProcess(args: {
  source: InterruptSource | undefined;
  unanswered: UnansweredChildInterrupts;
  outcome: HandlerChainOutcome;
}): HandlerChainOutcome {
  const fromChildProcess = args.source === undefined;
  const sendOn =
    fromChildProcess && args.unanswered === "propagate" && args.outcome.kind === "noResponse";
  return sendOn ? { kind: "propagated" } : args.outcome;
}

/** What this process tells a child about an interrupt the child raised,
 *  given what this process's own chain made of it. Its two steps must run
 *  in this order:
 *
 *  1. A program that sends on what it has no answer for says "propagated"
 *     (`outcomeForChildProcess`).
 *  2. A run that cannot pause, such as a served function call, reports a
 *     rejection for what is still unsettled. Otherwise the child would
 *     pause and hand back interrupts this run has nowhere to put. */
export function replyToChild(args: {
  session: AskingChild;
  effect: string;
  outcome: HandlerChainOutcome;
}): HandlerChainOutcome {
  const ctx = args.session.branchRun.ctx;
  const sentOn = outcomeForChildProcess({
    source: args.session.source,
    unanswered: ctx.unansweredChildInterrupts,
    outcome: args.outcome,
  });
  return outcomeForRunThatCannotPause(args.session.branchRun, args.effect, sentOn);
}
