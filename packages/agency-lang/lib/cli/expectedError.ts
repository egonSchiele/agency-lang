/**
 * Deciding whether a case with `expectedError` passed. Free of I/O, like
 * expectedCompileError.ts, because a committed test file cannot hold a case
 * that is meant to fail.
 */
import { isFailure } from "../runtime/result.js";
import type { NodeCallEnding, StoppedBy } from "./nodeCall.js";

export type ErrorVerdict = { ok: true } | { ok: false; reason: string };

/** What a rejected interrupt's failure says unless whoever rejected it gave
 *  another reason. */
const REJECTED = "interrupt rejected";

/** Text that every complaint of the fetch mock (lib/runtime/fetchMock.ts) and
 *  of the LLM mock (lib/runtime/deterministicClient.ts) holds. The mocks run
 *  inside the program, so a complaint comes back as the program's error. */
const MOCK_COMPLAINTS = ["fetchMock", "DeterministicClient:"];

/** How the call ended, for a child process that exited with an error. Null
 *  when the process never started or was killed, which says nothing about the
 *  program. */
export function endingOfExit(error: {
  code?: unknown;
  stderr?: string;
  ending?: NodeCallEnding;
}): NodeCallEnding | null {
  if (typeof error.code !== "number") {
    return null;
  }
  if (error.ending?.ended === "stopped") {
    return error.ending;
  }
  // The process stopped outside the call. Node prints an uncaught error to
  // stderr. Stdout is left out, so text the program printed on its way to
  // some other error does not count.
  return { ended: "stopped", by: "program", error: error.stderr ?? "" };
}

/** What stopped a call, for a case of any kind. */
export function describeStop(by: StoppedBy, error: string): string {
  return `${STOPPED_BY[by]}: ${error}`;
}

const STOPPED_BY = {
  program: "The run failed",
  runner: "The test runner stopped the case",
  budget: "The run's own --max-cost or --max-time ran out",
};

export function judgeExpectedError(expected: string, ending: NodeCallEnding): ErrorVerdict {
  if (ending.ended === "paused") {
    return fail(
      `The run paused at an interrupt nobody answered, but was expected to fail with: ${expected}\n` +
        "Answer it with interruptHandlers.",
    );
  }
  if (ending.ended === "stopped") {
    return ending.by === "program"
      ? matchText(expected, ending.error)
      : fail(`${STOPPED_BY[ending.by]}, so this is not the program's error: ${ending.error}`);
  }
  const value = ending.result.data;
  if (!isFailure(value)) {
    return fail(
      `The run succeeded, but was expected to fail with: ${expected}\n` +
        `It returned: ${JSON.stringify(value)}`,
    );
  }
  return matchFailure(expected, String(value.error), value.rejected === true);
}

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

/** `error` is the program's own error, or what a mock said from inside it. A
 *  mock's complaint is a check of the test file, so it never matches. */
function matchText(expected: string, error: string): ErrorVerdict {
  if (MOCK_COMPLAINTS.some((complaint) => error.includes(complaint))) {
    return fail(
      `A mock in the test file stopped the run, so this is not the program's error: ${error}`,
    );
  }
  if (error.includes(expected)) {
    return { ok: true };
  }
  return fail(
    "The run failed, but not with the expected error.\n" +
      `Expected the error to contain: ${expected}\n` +
      `The error was: ${error}`,
  );
}

function fail(reason: string): ErrorVerdict {
  return { ok: false, reason };
}
