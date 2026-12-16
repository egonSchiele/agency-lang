/**
 * Fire-and-forget forwarding of lifecycle callbacks from a subprocess to its
 * parent, so a parent's registered AgencyCallbacks fire for events that happen
 * inside a std::agency run() child (see the "Callback forwarding" section of
 * docs/dev/runtime/subprocess-ipc.md).
 *
 * Dependency-light leaf (mirrors costTelemetry.ts): the runtime imports are
 * subprocessRunInfo.ts (for the shared ipcChildDebug) and runParent.ts, which
 * names the channel: the parent the run's invocation gave it, else the parent
 * process. invokeCallbacks (hooks.ts) calls sendCallbackToParent on every
 * event; hooks.ts must not import ipc.ts, so the wire type + sender live here.
 *
 * Never blocks, never throws, and never kills the run: no reply, no listener; a
 * dead channel or an over-limit / unserializable payload is swallowed — the
 * event is observational, so dropping it is always safe.
 *
 * Forwarding is UNCONDITIONAL: the child cannot know which callbacks the parent
 * registered, so every event (except the NON_FORWARDABLE_CALLBACKS denylist) is
 * serialized and sent on every occurrence, even when no parent callback exists.
 * Payloads can be large (full messages arrays, run results). Accepted v1
 * tradeoff — see the plan's "Scope & design tradeoffs". `onLog` is the one
 * exception: log lines hold everything the other events do, so they are sent
 * only to a parent that asked for them (`wantsLog`).
 */

import type { ParentChannel } from "../host/host.js";
import { parentOf, wantsLog } from "./runParent.js";
import { ipcChildDebug } from "./subprocessRunInfo.js";
import type { StatelogClient } from "../statelogClient.js";
import type { CallbackName } from "../types/function.js";
import { utf8ByteLength } from "../stdlib/base64.js";

export type IpcCallbackMessage = {
  type: "callback";
  name: CallbackName;
  // JSON-sanitized payload; function fields (e.g. onAgentStart.cancel) dropped.
  data: any;
};

/** Skip threshold for a forwarded callback payload. Matches the default
 * ipcPayload limit (ipc.ts DEFAULT_LIMITS) so the child's skip and the parent's
 * drop agree. Purely defensive: real callback payloads are KB-MB, far under it. */
export const CALLBACK_PAYLOAD_LIMIT = 1024 * 1024 * 1024; // 1gb

/** Callbacks that MUST NOT be forwarded. onStream and onOAuthRequired carry
 * function / Promise fields (cancel, complete) whose semantics require a live
 * local channel; JSON forwarding would strip them and fire a broken callback in
 * the parent. Neither currently reaches this function (onStream dispatches
 * outside invokeCallbacks; onOAuthRequired is never fired), so this is a
 * defensive guard against a future refactor routing them through the choke
 * point. onTrace is function-free and simply never fires today, so it is
 * excluded by non-existence rather than listed here. See the plan's
 * "Scope & design tradeoffs" section. Exported so the parent-side handler
 * (ipc.ts) rejects the same names — the guard should match its intent even under
 * parent/child version skew. onCheckpoint is JSON-safe but must stay local: a
 * child run inherits the parent's run id, so a forwarded child checkpoint would
 * look to the parent's host like the parent's own latest state, and resuming
 * the parent from it would restore the child program's stack. onUsage stays
 * local because the parent counts a child's spend itself, from its
 * `invocationUsage` messages, and calls its own onUsage then: forwarding it
 * would tell of each charge twice. */
export const NON_FORWARDABLE_CALLBACKS: readonly CallbackName[] = [
  "onStream",
  "onOAuthRequired",
  "onCheckpoint",
  "onUsage",
];

/** Forward one lifecycle event to the parent. No-op when there is none.
 * `channel` is the run's parent (`parentOf(run.ctx)`); a caller with no run
 * leaves it out and gets the parent process, when this process is a forked
 * Agency subprocess with a live IPC channel. `maxBytes` is overridable only so
 * tests can exercise the oversize-skip without a gigabyte payload. */
export function sendCallbackToParent(
  name: CallbackName,
  data: unknown,
  log: StatelogClient | undefined,
  maxBytes: number = CALLBACK_PAYLOAD_LIMIT,
  channel: ParentChannel | null = parentOf({}),
): void {
  if (channel === null) return;
  if (NON_FORWARDABLE_CALLBACKS.includes(name)) return; // functions/Promises can't survive JSON
  if (name === "onLog" && !wantsLog(channel)) return;
  // A log line that can't be sent must not log that: the new line would
  // fail too, and log again, without end.
  const failureLog = name === "onLog" ? undefined : log;
  // JSON.stringify drops function-valued fields (e.g. onAgentStart.cancel) and
  // throws on circular refs / BigInt. Serialize ONCE up front so an
  // un-serializable payload degrades to a dropped event instead of a throw
  // inside process.send, and so what we measure equals what we send.
  let serialized: string;
  try {
    serialized = JSON.stringify({ type: "callback", name, data });
  } catch (err) {
    ipcChildDebug(
      `callback_unserializable ${name} ${err instanceof Error ? err.message : String(err)}`,
      failureLog,
    );
    return;
  }
  if (utf8ByteLength(serialized) > maxBytes) {
    ipcChildDebug(`callback_dropped_oversize ${name}`, failureLog);
    return;
  }
  try {
    // Send the object directly: the fork uses the default ("json") IPC
    // serialization (buildForkOptions sets no `serialization` option), so
    // process.send JSON-serializes internally — stripping function fields and
    // producing the SAME wire bytes we just measured. The up-front JSON.stringify
    // stays only to validate serializability + measure size; a redundant
    // parse-then-re-serialize round-trip would triple the hot-path cost.
    channel.send({ type: "callback", name, data } as IpcCallbackMessage);
  } catch (err) {
    // Channel gone — parent died; the watchdog will reap this process.
    ipcChildDebug(
      `callback_send_failed ${name} ${err instanceof Error ? err.message : String(err)}`,
      failureLog,
    );
  }
}
