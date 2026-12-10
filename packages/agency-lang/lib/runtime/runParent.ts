// A run's parent: whatever the run sends its interrupts, its callbacks and
// its spend to. A run is given one by its invocation
// (`InvocationOptions.parent`), and a run in a child process has the parent
// process. See "A run's parent" in docs/dev/runtime/subprocess-ipc.md.
//
// Dependency-light, like the two senders that read it (costTelemetry.ts and
// callbackForwarding.ts): the default host and subprocessRunInfo only.

import { defaultHost } from "#default-host";
import type { ParentChannel } from "../host/host.js";
import { isIpcMode } from "./subprocessRunInfo.js";

/** The channel to whatever this run reports to: the parent its
 *  invocation named, else the parent process, else null. */
export function parentOf(ctx: { parent?: ParentChannel }): ParentChannel | null {
  if (ctx.parent !== undefined) {
    return ctx.parent;
  }
  return isIpcMode() ? defaultHost().system.parentChannel() : null;
}
