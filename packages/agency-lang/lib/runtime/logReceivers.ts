// Who gets the lines of a run's log besides its log file and its host: the
// `onLog` TypeScript passed, and the run's parent when someone above asked.
// See "Log lines to a callback" in docs/dev/hosting/statelog.md.
import { CALLBACK_PAYLOAD_LIMIT, sendCallbackToParent } from "./callbackForwarding.js";
import { tellListener, type LogLineEvent } from "./hooks.js";
import { parentOf, wantsLog } from "./runParent.js";
import type { RuntimeContext } from "./state/context.js";

export type LogReceiver = (event: LogLineEvent) => void;

/** Everyone who gets this run's log lines now, or none. Asked again for
 *  each line: a resume gives a run its callbacks after its log client is
 *  made. */
export function logReceivers(ctx: RuntimeContext<any>): LogReceiver[] {
  const listener = ctx.callbacks.onLog;
  const parent = parentOf(ctx);
  return [
    ...(listener === undefined
      ? []
      : [(event: LogLineEvent) => tellListener("onLog", listener, event)]),
    ...(parent === null || !wantsLog(parent)
      ? []
      : [
          (event: LogLineEvent) =>
            sendCallbackToParent("onLog", event, undefined, CALLBACK_PAYLOAD_LIMIT, parent),
        ]),
  ];
}
