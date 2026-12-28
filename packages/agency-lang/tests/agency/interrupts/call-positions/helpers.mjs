import { agency, RunControlSignal } from "agency-lang/runtime";

/** What the TypeScript side did, in order. It is not part of the program's
 *  state, so a resume does not take anything out of it. */
const events = [];

export function note(what) {
  events.push(what);
  return events.length;
}

export function noted() {
  return [...events];
}

export function clearNotes() {
  events.length = 0;
}

/** Asks from TypeScript and says whether the answer was yes. */
export async function confirm(message) {
  const answer = await agency.interrupt({ effect: "demo::confirm", message, data: {} });
  return answer.type === "approve";
}

export const questions = { confirm };

/** Tries `fn` until it works, as the helper in docs/site/guide/ts-helpers.md
 *  does. The limit is there so that a bug fails the test and does not hang it. */
export async function withRetry(fn) {
  const run = agency.current();
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await run.call(fn);
    } catch (error) {
      if (error instanceof RunControlSignal) {
        throw error;
      }
      note(`attempt ${attempt} failed`);
    }
  }
  return "gave up";
}

/** Wrong: swallows whatever `first` throws and goes on. */
export async function ignoreErrors(first, second) {
  const run = agency.current();
  try {
    await run.call(first);
  } catch {
    // Ignored on purpose: this is the mistake the test is about.
  }
  return run.call(second);
}
