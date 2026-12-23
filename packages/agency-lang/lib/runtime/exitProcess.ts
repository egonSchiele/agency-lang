import { defaultHost } from "#default-host";
import { stoppedChildrenGone } from "#platform";
import { flushPendingStatelogPosts } from "../statelogSender.js";

/**
 * End the process once every child process it asked to stop is gone, and
 * then once the log requests still on their way have been sent.
 * `process.exit()` kills both: a log request is lost, and a child killed
 * before it has read the request leaves its shell commands running. The
 * children come first, so a log request made while one is stopping is sent
 * too. The wait for children ends at once when none is stopping, and within
 * `TERM_GRACE_MS` otherwise. So
 * every deliberate exit in the runtime, the servers, and the standard
 * library goes through this function. The lint rule in eslint.config.js
 * refuses a bare `process.exit()` in those directories. Print any message
 * for the user before calling this, so the message does not wait.
 */
export async function exitProcess(code: number): Promise<never> {
  await stoppedChildrenGone();
  await flushPendingStatelogPosts();
  return defaultHost().system.exit(code);
}

/**
 * End the process at once, without sending pending logs. Use it only where
 * waiting is wrong or impossible: a Ctrl+C or signal handler, a lost parent,
 * or an exit from code that cannot be async. Say why at the call site.
 */
export function exitProcessNow(code: number): never {
  return defaultHost().system.exit(code);
}
