import { describe, expect, it } from "vitest";
import { failure } from "../runtime/result.js";
import { judgeExpectedError, reportOfExit } from "./expectedError.js";
import type { NodeCallReport, StoppedBy } from "./nodeCall.js";

const returned = (data: unknown): NodeCallReport => ({ ended: "returned", result: { data } });
const stopped = (by: StoppedBy, error: string): NodeCallReport => ({ ended: "stopped", by, error });

function reasonOf(expected: string, report: NodeCallReport): string {
  const verdict = judgeExpectedError(expected, report);
  if (verdict.ok) throw new Error("expected the case to fail");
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

  it("fails on a run that succeeded, even when its value holds the text", () => {
    expect(reasonOf("positive", returned("positive"))).toMatch(/The run succeeded.*positive/);
    expect(reasonOf("positive", returned(undefined))).toMatch(/The run succeeded/);
  });

  it("fails on a run that paused", () => {
    const paused: NodeCallReport = { ended: "paused", result: { data: [{ message: "Really?" }] } };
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

describe("reportOfExit", () => {
  it("uses what the child reported", () => {
    const report = stopped("runner", "no such node");
    expect(reportOfExit({ code: 1, stderr: "Error: no such node", report })).toBe(report);
  });

  it("falls back to stderr when the process stopped before or after the call", () => {
    expect(reportOfExit({ code: 9, stderr: "quitting" })).toEqual(stopped("program", "quitting"));
    expect(reportOfExit({ code: 9, stderr: "late", report: returned(1) })).toEqual(
      stopped("program", "late"),
    );
  });

  it("says nothing about a process that was killed or never started", () => {
    expect(reportOfExit({ code: null, stderr: "kaboom" })).toBeNull();
    expect(reportOfExit({ code: "ENOENT" })).toBeNull();
    expect(reportOfExit({})).toBeNull();
  });
});
