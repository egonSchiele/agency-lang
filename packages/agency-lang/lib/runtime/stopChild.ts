// Stopping a forked Agency child: ask it to exit, and kill it if it has
// not. See "Stopping a child" in docs/dev/runtime/subprocess-ipc.md.

import { defaultHost } from "#default-host";
import { TERM_GRACE_MS } from "../host/node/processGroups.js";
import { ipcLog, type IpcShutdownMessage } from "./ipcChild.js";

/** The part of a forked child that stopping it uses. */
export type StoppableChild = {
  connected: boolean;
  send(message: IpcShutdownMessage, done: (error: Error | null) => void): boolean;
  kill(signal: "SIGKILL"): boolean;
  once(event: "exit", listener: () => void): unknown;
};

/** The children asked to exit and not yet gone. One list for the process
 *  and not one per run, because its reader is the process's exit. */
const stopping: StoppableChild[] = [];
/** What `stoppingChildrenGone` is waiting to call. */
const waiters: (() => void)[] = [];
let exitHooked = false;

function killNow(child: StoppableChild): void {
  try {
    child.kill("SIGKILL");
  } catch (err) {
    ipcLog("send", { type: "kill_failed", detail: String(err) });
  }
}

/** Take a child off the list. False when it was not on it. */
function forget(child: StoppableChild): boolean {
  const index = stopping.indexOf(child);
  if (index === -1) {
    return false;
  }
  stopping.splice(index, 1);
  releaseWaitersIfNoneStopping();
  return true;
}

function releaseWaitersIfNoneStopping(): void {
  if (stopping.length > 0) {
    return;
  }
  for (const release of waiters.splice(0)) {
    release();
  }
}

/** Resolves when no child is still in its wait: at once when none is, and
 *  within `TERM_GRACE_MS` otherwise, because each child leaves the list when
 *  it exits or when its timer kills it. A process that is about to exit on
 *  purpose awaits this, so its exit does not kill a child that was about
 *  to answer. */
export function stoppingChildrenGone(): Promise<void> {
  if (stopping.length === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

function killIfStopping(child: StoppableChild): void {
  if (forget(child)) {
    killNow(child);
  }
}

/** Kill every child still in its wait. The process's exit runs this, for an
 *  exit that could not wait for `stoppingChildrenGone`, so a child that
 *  cannot answer does not outlive the process that limits it. */
export function killStoppingChildren(): void {
  for (const child of stopping.splice(0)) {
    killNow(child);
  }
  releaseWaitersIfNoneStopping();
}

/** Ask a child to exit, so its exit hook kills the commands it is running.
 *  A child still alive after `TERM_GRACE_MS`, the wait a stopped command
 *  gets, is killed. So is one the request cannot reach. */
export function stopChild(child: StoppableChild): void {
  if (!child.connected) {
    killNow(child);
    return;
  }
  if (stopping.includes(child)) {
    return;
  }
  if (!exitHooked) {
    defaultHost().system.onExit(killStoppingChildren);
    exitHooked = true;
  }
  stopping.push(child);
  const timer = setTimeout(() => killIfStopping(child), TERM_GRACE_MS);
  timer.unref();
  child.once("exit", () => {
    clearTimeout(timer);
    forget(child);
  });
  const request: IpcShutdownMessage = { type: "shutdown" };
  ipcLog("send", request);
  try {
    child.send(request, (error) => {
      if (error) {
        killIfStopping(child);
      }
    });
  } catch (err) {
    ipcLog("send", { type: "shutdown_failed", detail: String(err) });
    killIfStopping(child);
  }
}
