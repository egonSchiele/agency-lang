// Stopping a forked Agency child: ask it to exit, and kill it if it has
// not. See "Stopping a child" in docs/dev/runtime/subprocess-ipc.md.

import { defaultHost } from "#default-host";
import { TERM_GRACE_MS } from "../host/node/processGroups.js";
import { ipcLog } from "./ipcChild.js";

/** The parent's request that a child exit now. */
export type IpcShutdownMessage = { type: "shutdown" };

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
  return true;
}

function killIfStopping(child: StoppableChild): void {
  if (forget(child)) {
    killNow(child);
  }
}

/** Kill every child still in its wait. The process's exit runs this, so a
 *  child that cannot answer does not outlive the process that limits it. */
export function killStoppingChildren(): void {
  for (const child of stopping.splice(0)) {
    killNow(child);
  }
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
