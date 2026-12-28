/**
 * Which call a frame belongs to.
 *
 * A resume runs the paused step again, and each call the step makes has to
 * get the frame that call had before the pause. A frame therefore records
 * where it was called from: the frame that made the call, the step the
 * call was made in, and which call of the step it was. `StateStack.getNewState`
 * hands out a saved frame only to the call that matches all three.
 * See "Which saved frame a call gets" in docs/misc/stateStack.md.
 */
import type { StatelogClient } from "../../statelogClient.js";
import { isBlockName } from "../blockNames.js";
import type { State } from "./stateStack.js";

export type CalledFrom = {
  /** The frame whose step made the call. Null for the first frames of a
   *  branch or of a run, whose caller is on another stack or is no frame. */
  frame: State | null;
  stepPath: string;
  /** 0 for the step's first call, 1 for its second. Null for a call a
   *  handler or a callback made. Those are not counted, and such a frame is
   *  never resumed, because a handler and a callback never pause. */
  number: number | null;
  /** Live-only: the count this call belongs to. Absent on a saved frame
   *  that no call has taken yet. */
  calls?: CallCounter;
};

/** `CalledFrom` in a checkpoint, where `frame` is the caller's position on
 *  the same stack. */
export type CalledFromJSON = { frame: number | null; stepPath: string; number: number | null };

/** Counts the calls one step makes, and records whether TypeScript code in
 *  the step has raised an interrupt. The step's run holds it, and every run
 *  made from that one shares it, so `run.call` in a helper and a direct call
 *  are counted together. */
export type CallCounter = {
  frame: State | null;
  stepPath: string;
  /** Null where calls are not counted. */
  count: number | null;
  /** The frame of the earliest call that has finished. A call that paused
   *  has not finished. */
  finished: State | null;
  /** True once TypeScript code in this step has raised an interrupt. A step
   *  takes one such raise. See lib/runtime/agencyInterrupt.ts. */
  raised: boolean;
};

export function countCalls(frame: State, stepPath: string): CallCounter {
  return { frame, stepPath, count: 0, finished: null, raised: false };
}

/** For a run with no calling frame on its stack: the first run of a
 *  program, and the run of a branch. */
export function countRootCalls(): CallCounter {
  return { frame: null, stepPath: "", count: 0, finished: null, raised: false };
}

/** For a handler or a callback. Its calls start afresh every time. */
export function uncountedCalls(): CallCounter {
  return { frame: null, stepPath: "", count: null, finished: null, raised: false };
}

/** Where the next call under `calls` is made from. Counts it. */
export function nextCall(calls: CallCounter): CalledFrom {
  const number = calls.count;
  if (calls.count !== null) {
    calls.count += 1;
  }
  return { frame: calls.frame, stepPath: calls.stepPath, number, calls };
}

/** Whether `a` is a counted call that its step made before `b`. */
function madeBefore(a: State, b: State): boolean {
  const first = a.calledFrom?.number ?? null;
  const second = b.calledFrom?.number ?? null;
  return first !== null && second !== null && first < second;
}

/** Record that the call `frame` belongs to has finished. */
export function noteFinished(frame: State): void {
  const calls = frame.calledFrom?.calls;
  if (calls === undefined || calls.count === null) {
    return;
  }
  if (calls.finished === null || madeBefore(frame, calls.finished)) {
    calls.finished = frame;
  }
}

/** The call that finished, in the same step, before the call `frame`
 *  belongs to was made. Null when there is none. */
export function finishedBefore(frame: State): State | null {
  const finished = frame.calledFrom?.calls?.finished ?? null;
  return finished !== null && madeBefore(finished, frame) ? finished : null;
}

/** Whether two counted calls were made in one step. */
export function fromSameStep(a: CalledFrom | null, b: CalledFrom | null): boolean {
  if (a === null || b === null || a.number === null || b.number === null) {
    return false;
  }
  return a.frame === b.frame && a.stepPath === b.stepPath;
}

/** Whether two records name one call. A node's frame and the frame of a
 *  fork branch have no record, and match each other. */
export function isSameCall(a: CalledFrom | null, b: CalledFrom | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return fromSameStep(a, b) && a.number === b.number;
}

/** A frame's name in an error a person reads. */
function shownName(scopeName: string | null): string {
  if (scopeName === null) return "a call";
  if (scopeName === "runPrompt") return "`llm`";
  return isBlockName(scopeName) ? "a block" : `\`${scopeName}\``;
}

/** The message for a step that made another call before the one that
 *  paused. A resume runs the step again from its start, so it would make the
 *  first call a second time. */
export function earlierCallMessage(paused: string | null, earlier: string | null): string {
  return (
    `${shownName(paused)} paused, and this step called ${shownName(earlier)} before it. ` +
    "Move the first call to its own line. In a TypeScript helper, give each call its own " +
    "s.step(...) in agency.withResumableScope."
  );
}

/** The message for a step that made a call and then raised an interrupt
 *  itself, from TypeScript. */
export function earlierCallThenRaiseMessage(earlier: State): string {
  const name = shownName(earlier.scopeName);
  return (
    `This step called ${name} and then raised an interrupt. A resume would call ${name} again. ` +
    "Give the call and the interrupt each its own s.step(...) in agency.withResumableScope."
  );
}

/** The error for a caller that went on without making the paused call. */
export function skippedCallMessage(paused: State): string {
  const name = shownName(paused.scopeName);
  return (
    `Cannot resume: ${name} paused, and on the resume the code that had called it did not call it again. ` +
    "What it was doing when it paused would be lost. Code that runs before a call that can pause must " +
    "make the same decisions on a resume. In a TypeScript helper, put anything that can change " +
    "between the two runs in an s.step(...) of agency.withResumableScope."
  );
}

/** Log a resume that went to the wrong frame, and throw. The event is not
 *  redundant with the throw: a throw becomes a failure at a function's
 *  boundary, and the code after it can drop the failure. With no logger
 *  there is no event, and the throw still happens. */
export function failResume(
  log: StatelogClient | undefined,
  message: string,
  functionName: string,
): never {
  log?.error?.({ errorType: "runtimeError", message, functionName });
  throw new Error(message);
}
