import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { TERM_GRACE_MS } from "../host/node/processGroups.js";
import { killStoppingChildren, stopChild, stoppingChildrenGone } from "./stopChild.js";

/** A fake forked child that records what stopChild does to it. */
function makeChild(options: { connected?: boolean; sendError?: Error; sendThrows?: boolean } = {}) {
  const sent: unknown[] = [];
  const kills: string[] = [];
  const listeners: (() => void)[] = [];
  const child = {
    connected: options.connected ?? true,
    send: (message: unknown, done: (error: Error | null) => void) => {
      if (options.sendThrows) {
        throw new Error("channel closed");
      }
      sent.push(message);
      done(options.sendError ?? null);
      return true;
    },
    kill: (signal: string) => {
      kills.push(signal);
      return true;
    },
    once: (_event: "exit", listener: () => void) => {
      listeners.push(listener);
    },
  };
  const exit = () => listeners.forEach((listener) => listener());
  return { child, sent, kills, exit };
}

describe("stopChild", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    killStoppingChildren();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("asks a connected child to exit and does not kill it", () => {
    const { child, sent, kills } = makeChild();
    stopChild(child);
    expect(sent).toEqual([{ type: "shutdown" }]);
    expect(kills).toEqual([]);
  });

  it("kills a child that has not exited when the wait ends, once", () => {
    const { child, kills } = makeChild();
    stopChild(child);
    vi.advanceTimersByTime(TERM_GRACE_MS - 1);
    expect(kills).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(kills).toEqual(["SIGKILL"]);
    killStoppingChildren();
    expect(kills).toEqual(["SIGKILL"]);
  });

  it("does not kill a child that exited inside the wait", () => {
    const { child, kills, exit } = makeChild();
    stopChild(child);
    exit();
    vi.advanceTimersByTime(TERM_GRACE_MS * 2);
    killStoppingChildren();
    expect(kills).toEqual([]);
  });

  it("kills at once a child with no channel", () => {
    const { child, sent, kills } = makeChild({ connected: false });
    stopChild(child);
    expect(sent).toEqual([]);
    expect(kills).toEqual(["SIGKILL"]);
  });

  it("kills at once a child the request could not be sent to", () => {
    const failed = makeChild({ sendError: new Error("EPIPE") });
    const threw = makeChild({ sendThrows: true });
    stopChild(failed.child);
    stopChild(threw.child);
    expect(failed.kills).toEqual(["SIGKILL"]);
    expect(threw.kills).toEqual(["SIGKILL"]);
  });

  it("a second stop of the same child asks once", () => {
    const { child, sent } = makeChild();
    stopChild(child);
    stopChild(child);
    expect(sent).toHaveLength(1);
  });

  it("the wait does not hold the process open", () => {
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    stopChild(makeChild().child);
    const timer = setTimer.mock.results[0].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
  });

  describe("stoppingChildrenGone", () => {
    /** Whether the promise has resolved, once pending microtasks have run. */
    async function settled(wait: Promise<void>): Promise<boolean> {
      let done = false;
      void wait.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      return done;
    }

    it("resolves at once when no child is stopping", async () => {
      expect(await settled(stoppingChildrenGone())).toBe(true);
    });

    it("resolves when the last stopping child exits", async () => {
      const first = makeChild();
      const last = makeChild();
      stopChild(first.child);
      stopChild(last.child);
      const wait = stoppingChildrenGone();
      first.exit();
      expect(await settled(wait)).toBe(false);
      last.exit();
      expect(await settled(wait)).toBe(true);
    });

    it("resolves at the bound, after the kill, for a child that never exits", async () => {
      const { child, kills } = makeChild();
      stopChild(child);
      const wait = stoppingChildrenGone();
      await vi.advanceTimersByTimeAsync(TERM_GRACE_MS - 1);
      expect(await settled(wait)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(wait)).toBe(true);
      expect(kills).toEqual(["SIGKILL"]);
    });
  });

  it("the exit hook kills each waiting child once, and none that exited", () => {
    const waiting = makeChild();
    const exited = makeChild();
    stopChild(waiting.child);
    stopChild(exited.child);
    exited.exit();
    killStoppingChildren();
    vi.advanceTimersByTime(TERM_GRACE_MS * 2);
    expect(waiting.kills).toEqual(["SIGKILL"]);
    expect(exited.kills).toEqual([]);
  });
});
