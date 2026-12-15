// Whether a policy answers a run's questions. A question that must not wait
// for a person (`InterruptInfo.unanswered`) is raised that way only under
// one: without a policy, only the program knows who answers, so its
// questions are asked.

import type { Run } from "./asyncContext.js";
import { getSubprocessRunInfo } from "./subprocessRunInfo.js";

// Kept with the run's globals, so it lasts as long as the run, is in its
// checkpoints, and says nothing about another run in the process.
const MODULE = "__underPolicy";
const CLI_HANDLER = "cliPolicyHandler";

/** Record that this run built a `cliPolicyHandler`. */
export function noteCliPolicyHandler(run: Run): void {
  run.globals.set(MODULE, CLI_HANDLER, true);
}

/** True when the run was given a policy or built a `cliPolicyHandler`, or
 *  when it is a child process whose parent says it is under one. A parent
 *  in turn asks this of its own run, so the answer reaches any depth. */
export function isUnderPolicy(run: Run): boolean {
  const ownPolicy = Object.keys(run.ctx.runPolicy ?? {}).length > 0;
  return (
    ownPolicy ||
    run.globals.get(MODULE, CLI_HANDLER) === true ||
    getSubprocessRunInfo().underPolicy === true
  );
}
