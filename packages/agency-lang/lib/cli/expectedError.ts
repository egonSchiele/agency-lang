/**
 * Deciding whether a case with `expectedError` passed. Free of I/O, like
 * expectedCompileError.ts, because a committed test file cannot hold a case
 * that is meant to fail.
 */
import { isFailure } from "../runtime/result.js";
import { formatDiff } from "@/utils/diff.js";
import type { NodeCallReport } from "./nodeCall.js";

export type ErrorVerdict = { ok: true } | { ok: false; reason: string };

/** What a rejected interrupt's failure says unless whoever rejected it gave
 *  another reason. */
const REJECTED = "interrupt rejected";

/** How the call ended, for a child process that exited with an error. Null
 *  when the process never started or was killed, which says nothing about the
 *  program. */
export function reportOfExit(error: {
  code?: unknown;
  stderr?: string;
  report?: NodeCallReport;
}): NodeCallReport | null {
  if (typeof error.code !== "number") {
    return null;
  }
  if (error.report?.ended === "stopped") {
    return error.report;
  }
  // The process stopped outside the call. Node prints an uncaught error to
  // stderr. Stdout is left out, so text the program printed on its way to
  // some other error does not count.
  return { ended: "stopped", by: "program", error: error.stderr ?? "" };
}

export function judgeExpectedError(expected: string, report: NodeCallReport): ErrorVerdict {
  if (report.ended === "paused") {
    return fail(
      `The run paused at an interrupt nobody answered, but was expected to fail with: ${expected}\n` +
        "Answer it with interruptHandlers.",
    );
  }
  if (report.ended === "stopped") {
    return report.by === "program"
      ? matchText(expected, report.error)
      : fail(`${NOT_THE_PROGRAM[report.by]} ${report.error}`);
  }
  const value = report.result.data;
  if (!isFailure(value)) {
    return fail(
      `The run succeeded, but was expected to fail with: ${expected}\n` +
        `It returned: ${JSON.stringify(value)}`,
    );
  }
  return matchFailure(expected, String(value.error), value.rejected === true);
}

const NOT_THE_PROGRAM = {
  runner: "The test runner stopped the case, so this is not the program's error:",
  budget: "The run's own --max-cost or --max-time ran out, so this is not the program's error:",
};

/** A rejection is somebody saying no, and any text in its reason could match
 *  by accident. So the case has to ask for one by name. */
function matchFailure(expected: string, error: string, rejected: boolean): ErrorVerdict {
  const text = rejected && !error.includes(REJECTED) ? `${REJECTED}: ${error}` : error;
  if (text.includes(REJECTED) && !expected.includes(REJECTED)) {
    return fail(
      `An interrupt was rejected: ${text}\n` +
        `To expect that, put "${REJECTED}" in expectedError. Otherwise approve it.`,
    );
  }
  return matchText(expected, text);
}

function matchText(expected: string, error: string): ErrorVerdict {
  if (error.includes(expected)) {
    return { ok: true };
  }
  return fail(`The run failed, but not with the expected error.\n${formatDiff(expected, error)}`);
}

function fail(reason: string): ErrorVerdict {
  return { ok: false, reason };
}
