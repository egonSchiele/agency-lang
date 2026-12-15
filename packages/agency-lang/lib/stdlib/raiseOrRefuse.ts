// A raise for a question that must not wait for a person. Every handler is
// asked, as for any raise. When none settles it, the raise fails with the
// text its caller gave, where an ordinary raise would pause the run. The
// grep tool and safeBash use it: docs/dev/stdlib/safe-bash.md, "A grep
// never waits for a person".

import { currentRun } from "@/runtime/asyncContext.js";
import { interruptWithHandlers, isApproved, isRejected } from "@/runtime/interrupts.js";
import { failure, runtimeFailure, success, type ResultValue } from "@/runtime/result.js";
import { isUnderPolicy } from "@/runtime/underPolicy.js";

export type UnansweredRaise = {
  effect: string;
  message: string;
  data: unknown;
  /** The origin a `raise` in the calling module would have. */
  origin: string;
  /** The text to fail with when no handler settles it. */
  unanswered: string;
  /** Whether that text says how to write the call so that it would run. */
  saysWhatToWrite: boolean;
};

/** Raise the question. An approval is a success, and a handler's rejection
 *  is a failure marked `rejected`, as a `raise` gives. So is nobody
 *  answering, unless the text says what to write: a model reads a rejection
 *  with a line that says not to send the same call again, and a plain
 *  failure with one that says it may call again. */
export async function _raiseOrRefuse(raise: UnansweredRaise): Promise<ResultValue> {
  const { effect, message, data, origin, unanswered, saysWhatToWrite } = raise;
  const verdict = await interruptWithHandlers(currentRun(), effect, message, data, origin, {
    unanswered,
  });
  if (isApproved(verdict)) return success(null);
  const reason = isRejected(verdict) ? verdict.value : undefined;
  if (reason === unanswered && saysWhatToWrite) return failure(unanswered);
  return runtimeFailure(reason ?? "interrupt rejected", { rejected: true });
}

export function _underPolicy(): boolean {
  return isUnderPolicy(currentRun());
}
