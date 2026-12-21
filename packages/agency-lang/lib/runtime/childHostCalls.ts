// The parent's side of a child process's host calls: run the function the
// child asked for, and abort the ones still running when the child cancels
// or ends. See "Host functions" in docs/dev/runtime/subprocess-ipc.md.

import type { Host } from "../host/host.js";
import { AgencyCancelledError } from "./errors.js";
import { callForChild } from "./hostFunctions.js";
import type { IpcHostCallMessage, IpcHostCancelMessage, IpcHostResultMessage } from "./ipcChild.js";

/** The host functions one child is waiting on, by request id. */
export type HostCalls = Record<string, AbortController>;

/** What this file reads of a child's session. */
export type HostCallSession = {
  ctx: { host: Host };
  hostCalls: HostCalls;
  /** True once the child has ended, when no reply can be sent. */
  settled: boolean;
};

/** Answer a `hostCall` or a `hostCancel` from a child. A `hostCall` runs
 *  the function and hands `send` the reply. A thrown error becomes the
 *  reply's `error`, which the child throws in turn. */
export async function answerHostMessage(
  session: HostCallSession,
  msg: IpcHostCallMessage | IpcHostCancelMessage,
  send: (reply: IpcHostResultMessage) => void,
): Promise<void> {
  if (msg.type === "hostCancel") {
    cancelHostCall(session.hostCalls, msg);
    return;
  }
  const reply = await answerHostCall(session.ctx, session.hostCalls, msg);
  if (!session.settled) {
    send(reply);
  }
}

async function answerHostCall(
  ctx: { host: Host },
  calls: HostCalls,
  msg: IpcHostCallMessage,
): Promise<IpcHostResultMessage> {
  const controller = new AbortController();
  calls[msg.requestId] = controller;
  try {
    const value = await callForChild(ctx, msg.name, msg.args, controller.signal);
    return { type: "hostResult", requestId: msg.requestId, value };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { type: "hostResult", requestId: msg.requestId, error };
  } finally {
    delete calls[msg.requestId];
  }
}

/** The child's run was cancelled while it waited: abort that one call. */
function cancelHostCall(calls: HostCalls, msg: IpcHostCancelMessage): void {
  const controller = calls[msg.requestId];
  if (controller === undefined) {
    return;
  }
  delete calls[msg.requestId];
  controller.abort(new AgencyCancelledError("The child process cancelled this call."));
}

/** The child is gone or done, so nothing will read what its calls return. */
export function abortHostCalls(calls: HostCalls): void {
  for (const requestId of Object.keys(calls)) {
    const controller = calls[requestId];
    delete calls[requestId];
    controller.abort(new AgencyCancelledError("The child process that made this call has ended."));
  }
}
