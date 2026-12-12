// The paused-call store against a scripted program: each resume returns the
// next outcome in a list. The integration tests cover the same store
// behind a real compiled program.
import { describe, expect, it, vi } from "vitest";
import type { Interrupt } from "../../runtime/interrupts.js";
import { approve, type InterruptResponse } from "../../runtime/interruptResponse.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import {
  createPausedCalls,
  type OfferedRun,
  type PausedCall,
  type PausedCallEndReason,
} from "./pausedCalls.js";
import { reply, type AgentReply } from "./replies.js";

type Outcome = ServedInvocationOutcome<unknown>;

const NOT_APPROVED = { success: false, error: "The call was not approved." };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function interrupt(id: string): Interrupt {
  return {
    type: "interrupt",
    effect: "app::confirm",
    message: "proceed?",
    origin: "",
    interruptId: id,
    data: {},
    runId: "run",
  };
}

const pausedOn = (...ids: string[]): Outcome =>
  ({ status: "returned", value: { data: ids.map(interrupt) } }) as Outcome;
const returned = (value: unknown): Outcome =>
  ({ status: "returned", value: { data: value } }) as Outcome;

type Options = {
  /** What each resume returns, in order. */
  resumes?: Outcome[];
  callback?: (paused: PausedCall) => void | Promise<void>;
  /** Runs inside a resume, before it returns. */
  duringResume?: () => void;
};

function setUp(options: Options = {}) {
  const told: PausedCall[] = [];
  const ended: { paused: PausedCall; reason: PausedCallEndReason }[] = [];
  const resumed: InterruptResponse[][] = [];
  const remaining = [...(options.resumes ?? [])];
  const calls = createPausedCalls({
    hasInterrupts: (data) => Array.isArray(data),
    resume: async (_interrupts, responses) => {
      resumed.push(responses);
      options.duringResume?.();
      return remaining.shift() ?? returned("done");
    },
    onUnansweredInterrupts: (paused) => {
      told.push(paused);
      return options.callback?.(paused);
    },
    onPausedCallEnded: (paused, reason) => {
      ended.push({ paused, reason });
    },
    logger: quiet,
  });
  const run = (overrides: Partial<OfferedRun> = {}): OfferedRun => ({
    caller: {
      name: "perry",
      verified: false,
      sameUser: false,
      address: "10.0.0.2",
      callback: null,
    },
    call: { type: "tool", name: "getWorkouts" },
    signal: new AbortController().signal,
    finish: (outcome) => {
      const result = outcome.status === "returned" ? outcome.value : undefined;
      return reply(200, { success: true, value: (result as { data?: unknown })?.data });
    },
    dropWhenRejected: false,
    ...overrides,
  });
  return { calls, told, ended, resumed, run };
}

/** Lets promise callbacks that are already queued run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the calls that paused", () => {
  describe("a caller that left before the call paused", () => {
    it("is not held, and its host is not told", async () => {
      const { calls, told, resumed, run } = setUp();
      const gone = new AbortController();
      gone.abort();
      const answered = await calls.settle(run({ signal: gone.signal }), pausedOn("a"));
      expect(answered.body).toEqual(NOT_APPROVED);
      expect(told).toEqual([]);
      expect(calls.isWaiting([interrupt("a")])).toBe(false);
      expect(await calls.respondToInterrupts([interrupt("a")], [approve()])).toEqual({
        type: "nobodyWaiting",
      });
      expect(resumed).toEqual([]);
    });
  });

  describe("a call that waits for its owner", () => {
    // No time ends the wait: only an answer, or the caller leaving.
    it("is held for as long as its caller waits, and then answered", async () => {
      vi.useFakeTimers();
      try {
        const { calls, told, ended, run } = setUp();
        const answer = calls.settle(run(), pausedOn("a"));
        await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
        expect(calls.isWaiting([interrupt("a")])).toBe(true);
        expect(await calls.respondToInterrupts(told[0].interrupts, [approve()])).toEqual({
          type: "finished",
        });
        expect((await answer).body).toEqual({ success: true, value: "done" });
        expect(ended).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends when its caller leaves, and the host is told why", async () => {
      const gone = new AbortController();
      const { calls, told, ended, resumed, run } = setUp();
      const answer = calls.settle(run({ signal: gone.signal }), pausedOn("a"));
      gone.abort();
      expect((await answer).body).toEqual(NOT_APPROVED);
      expect(ended).toEqual([{ paused: told[0], reason: "callerLeft" }]);
      expect(calls.isWaiting([interrupt("a")])).toBe(false);
      expect(await calls.respondToInterrupts(told[0].interrupts, [approve()])).toEqual({
        type: "nobodyWaiting",
      });
      expect(resumed).toEqual([]);
    });
  });

  describe("a caller that leaves while its call is being resumed", () => {
    it("is not held again when the run pauses a second time", async () => {
      const gone = new AbortController();
      const { calls, told, resumed, run } = setUp({
        resumes: [pausedOn("b")],
        duringResume: () => gone.abort(),
      });
      const answer = calls.settle(run({ signal: gone.signal }), pausedOn("a"));
      const outcome = await calls.respondToInterrupts([interrupt("a")], [approve()]);
      expect(outcome).toEqual({ type: "nobodyWaiting" });
      expect((await answer).body).toEqual(NOT_APPROVED);
      expect(told).toHaveLength(1);
      expect(calls.isWaiting([interrupt("b")])).toBe(false);
      expect(resumed).toHaveLength(1);
    });
  });

  describe("a reply that cannot be built after a resume", () => {
    it("still answers the caller, and does not fail the host's answer", async () => {
      const { calls, run } = setUp();
      const failing = run({
        finish: () => {
          throw new Error("save failed");
        },
      });
      const answer = calls.settle(failing, pausedOn("a"));
      const outcome = await calls.respondToInterrupts([interrupt("a")], [approve()]);
      expect(outcome).toEqual({ type: "finished" });
      // A 200: the listener may have sent the status already, to keep a
      // long reply alive.
      const answered = await answer;
      expect(answered).toEqual({
        status: 200,
        body: { success: false, error: "The agent could not answer." },
      });
    });
  });

  describe("an answer that is not one response for each interrupt", () => {
    const malformed: { what: string; responses: unknown[] }[] = [
      { what: "too few", responses: [] },
      { what: "a missing response", responses: [undefined] },
      { what: "a response of no known type", responses: [{ type: "maybe" }] },
    ];

    it.each(malformed)("leaves the call waiting: $what", async ({ responses }) => {
      const { calls, run } = setUp();
      const answer = calls.settle(run(), pausedOn("a"));
      await expect(
        calls.respondToInterrupts([interrupt("a")], responses as InterruptResponse[]),
      ).rejects.toThrow("respondToInterrupts");
      expect(calls.isWaiting([interrupt("a")])).toBe(true);
      await calls.respondToInterrupts([interrupt("a")], [approve()]);
      expect((await answer).body).toEqual({ success: true, value: "done" });
    });
  });

  describe("a host whose callback has not finished", () => {
    it("does not hold up the answer to an earlier pause", async () => {
      // The callback for the second pause never finishes. A store that
      // waited for it would never return from the first answer.
      const never = new Promise<void>(() => {});
      let calledTimes = 0;
      const { calls, told, run } = setUp({
        resumes: [pausedOn("b")],
        callback: () => {
          calledTimes += 1;
          return calledTimes === 2 ? never : undefined;
        },
      });
      const answer = calls.settle(run(), pausedOn("a"));
      const first = await calls.respondToInterrupts([interrupt("a")], [approve()]);
      expect(first).toEqual({ type: "pausedAgain" });
      expect(told).toHaveLength(2);
      await calls.respondToInterrupts([interrupt("b")], [approve()]);
      expect((await answer).body).toEqual({ success: true, value: "done" });
    });

    it("does not hold up the caller's request either", async () => {
      const never = new Promise<void>(() => {});
      const { calls, run } = setUp({ callback: () => never });
      const answer = calls.settle(run(), pausedOn("a"));
      await settled();
      await calls.respondToInterrupts([interrupt("a")], [approve()]);
      const answered: AgentReply = await answer;
      expect(answered.body).toEqual({ success: true, value: "done" });
    });
  });

  // The caller answers such a run later, so nothing is kept here.
  describe("a run whose caller is its parent", () => {
    const kept = reply(200, { type: "interrupted" });

    function setUpWithParent(resumes: Outcome[] = []) {
      const told: PausedCall[] = [];
      const stored: Interrupt[][] = [];
      const remaining = [...resumes];
      const calls = createPausedCalls({
        hasInterrupts: (data) => Array.isArray(data),
        resume: async () => remaining.shift() ?? returned("done"),
        storeForCaller: async (_run, interrupts) => {
          stored.push(interrupts);
          return kept;
        },
        onUnansweredInterrupts: (paused) => {
          told.push(paused);
        },
        logger: quiet,
      });
      return { calls, told, stored };
    }

    it("has its pause stored, and the reply ends without the host being told", async () => {
      const { calls, told, stored } = setUpWithParent();
      const { run } = setUp();
      const paused = run({ parentConnection: "conn-0123456789ab" });
      expect(await calls.settle(paused, pausedOn("a"))).toBe(kept);
      expect(stored).toEqual([[interrupt("a")]]);
      expect(told).toEqual([]);
      expect(calls.isWaiting([interrupt("a")])).toBe(false);
      expect(await calls.respondToInterrupts([interrupt("a")], [approve()])).toEqual({
        type: "nobodyWaiting",
      });
    });

    it("is resumed by its caller's answers, and a second pause is stored too", async () => {
      const { calls, told, stored } = setUpWithParent([pausedOn("b")]);
      const { run } = setUp();
      const paused = run({ parentConnection: "conn-0123456789ab" });
      expect(await calls.resumeForCaller(paused, [interrupt("a")], [approve()])).toBe(kept);
      expect(stored).toEqual([[interrupt("b")]]);
      const finished = await calls.resumeForCaller(paused, [interrupt("b")], [approve()]);
      expect(finished.body).toEqual({ success: true, value: "done" });
      expect(told).toEqual([]);
    });

    // For a tool and for chat: the run's own code sees the rejection.
    it("is resumed with a rejection, and not dropped", async () => {
      const { calls } = setUpWithParent();
      const { run } = setUp();
      const paused = run({ parentConnection: "conn-0123456789ab", dropWhenRejected: false });
      const finished = await calls.resumeForCaller(paused, [interrupt("a")], [{ type: "reject" }]);
      expect(finished.body).toEqual({ success: true, value: "done" });
    });

    it("still answers its caller when the pause cannot be stored", async () => {
      const calls = createPausedCalls({
        hasInterrupts: (data) => Array.isArray(data),
        resume: async () => returned("done"),
        storeForCaller: async () => {
          throw new Error("the disk is full");
        },
        onUnansweredInterrupts: undefined,
        logger: quiet,
      });
      const { run } = setUp();
      const paused = run({ parentConnection: "conn-0123456789ab" });
      const answered = await calls.settle(paused, pausedOn("a"));
      expect(answered).toEqual({
        status: 200,
        body: { success: false, error: "The agent could not answer." },
      });
    });
  });

  it("sends a caller what its run names when nobody answered in time", async () => {
    const gone = new AbortController();
    const { calls, run } = setUp();
    const nothing = reply(200, { scopes: [] });
    const answer = calls.settle(
      run({ call: { type: "scopes" }, whenUnanswered: nothing, signal: gone.signal }),
      pausedOn("a"),
    );
    gone.abort();
    expect(await answer).toBe(nothing);
  });
});
