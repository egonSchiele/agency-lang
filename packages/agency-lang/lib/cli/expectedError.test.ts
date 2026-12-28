import { describe, expect, it } from "vitest";
import { DeterministicClient } from "../runtime/deterministicClient.js";
import { fetchMock } from "../runtime/fetchMock.js";
import { failure } from "../runtime/result.js";
import { judgeExpectedError, endingOfExit } from "./expectedError.js";
import type { NodeCallEnding, StoppedBy } from "./nodeCall.js";

const returned = (data: unknown): NodeCallEnding => ({ ended: "returned", result: { data } });
const stopped = (by: StoppedBy, error: string): NodeCallEnding => ({ ended: "stopped", by, error });

function reasonOf(expected: string, ending: NodeCallEnding): string {
  const verdict = judgeExpectedError(expected, ending);
  if (verdict.ok) {
    throw new Error("expected the case to fail");
  }
  return verdict.reason;
}

describe("judgeExpectedError", () => {
  it("matches part of a returned Failure's error, or of an error the program threw", () => {
    const failed = returned(failure("times must be positive"));
    expect(judgeExpectedError("must be positive", failed)).toEqual({ ok: true });
    expect(judgeExpectedError("kaboom", stopped("program", "a kaboom b"))).toEqual({ ok: true });
  });

  it("fails on another error, and shows it", () => {
    expect(reasonOf("positive", returned(failure("disk full")))).toMatch(/disk full/);
    expect(reasonOf("positive", stopped("program", "disk full"))).toMatch(/disk full/);
  });

  it("says what was expected and what the error was, in plain text", () => {
    expect(reasonOf("positive", returned(failure("disk full")))).toBe(
      "The run failed, but not with the expected error.\n" +
        "Expected the error to contain: positive\n" +
        "The error was: disk full",
    );
  });

  it("fails on a complaint from a mock in the test file, whatever its text", async () => {
    const complaintOf = (call: Promise<unknown>) => call.then(() => "no complaint", String);
    const unused = fetchMock([{ url: "https://api.example.com/v1/forecast", return: {} }]);
    const noFetchMock = await complaintOf(unused("https://api.example.com/v2/forecast"));
    const noLlmMock = await complaintOf(new DeterministicClient([]).text({ messages: [] }));
    expect(noFetchMock).toContain("forecast");
    expect(noLlmMock).toContain("llm()");

    expect(reasonOf("forecast", returned(failure(noFetchMock)))).toMatch(/mock in the test file/);
    expect(reasonOf("llm()", returned(failure(noLlmMock)))).toMatch(/mock in the test file/);
    expect(reasonOf("forecast", stopped("program", noFetchMock))).toMatch(/mock in the test file/);
    expect(reasonOf("fetchMock", returned(failure(noFetchMock)))).toMatch(/mock in the test file/);
  });

  it("fails on a run that succeeded, even when its value holds the text", () => {
    expect(reasonOf("positive", returned("positive"))).toMatch(/The run succeeded.*positive/);
    expect(reasonOf("positive", returned(undefined))).toMatch(/The run succeeded/);
  });

  it("fails on a run that paused", () => {
    const paused: NodeCallEnding = { ended: "paused", result: { data: [{ message: "Really?" }] } };
    expect(reasonOf("Really?", paused)).toMatch(/paused at an interrupt nobody answered/);
  });

  it("fails on an error of the test runner or the run's budget, whatever its text", () => {
    expect(reasonOf("Really?", stopped("runner", 'Actual: "Really?"'))).toMatch(/test runner/);
    expect(reasonOf("budget", stopped("budget", "exceeded its time budget"))).toMatch(/--max-time/);
  });

  describe("when an interrupt was rejected", () => {
    const rejected = (reason: string) => returned(failure(reason, null, { rejected: true }));

    it("fails unless the case names the rejection", () => {
      expect(reasonOf("not allowed", rejected("not allowed"))).toMatch(
        /An interrupt was rejected: interrupt rejected: not allowed/,
      );
      expect(reasonOf("rejected", rejected("interrupt rejected"))).toMatch(/was rejected/);
    });

    it("passes when it does, with or without the reason", () => {
      const plain = "interrupt rejected";
      expect(judgeExpectedError(plain, rejected(plain))).toEqual({ ok: true });
      expect(judgeExpectedError(plain, rejected("not allowed"))).toEqual({ ok: true });
      const withReason = "interrupt rejected: not allowed";
      expect(judgeExpectedError(withReason, rejected("not allowed"))).toEqual({ ok: true });
      expect(reasonOf(withReason, rejected("ask later"))).toMatch(/not with the expected error/);
    });

    it("also covers a program that puts the rejection in an error of its own", () => {
      const wrapped = returned(failure("could not save: interrupt rejected"));
      expect(reasonOf("could not save", wrapped)).toMatch(/was rejected/);
      expect(judgeExpectedError("could not save: interrupt rejected", wrapped)).toEqual({
        ok: true,
      });
    });
  });
});

describe("endingOfExit", () => {
  it("uses what the child wrote", () => {
    const ending = stopped("runner", "no such node");
    expect(endingOfExit({ code: 1, stderr: "Error: no such node", ending })).toBe(ending);
  });

  it("falls back to stderr when the process stopped before or after the call", () => {
    expect(endingOfExit({ code: 9, stderr: "quitting" })).toEqual(stopped("program", "quitting"));
    expect(endingOfExit({ code: 9, stderr: "late", ending: returned(1) })).toEqual(
      stopped("program", "late"),
    );
  });

  it("says nothing about a process that was killed or never started", () => {
    expect(endingOfExit({ code: null, stderr: "kaboom" })).toBeNull();
    expect(endingOfExit({ code: "ENOENT" })).toBeNull();
    expect(endingOfExit({})).toBeNull();
  });
});
