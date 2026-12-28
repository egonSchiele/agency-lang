import { agency } from "agency-lang/runtime";

/** What the current case did, in order. test.js clears it before each. */
export const events = [];

export function note(text) {
  events.push(text);
}

/** Wrong: one step, more than one call that can pause. */
export async function saveEach(save, items) {
  const run = agency.current();
  const saved = [];
  for (const item of items) {
    const result = await run.call(save, item);
    if (Array.isArray(result)) return result;
    saved.push(result);
  }
  return saved;
}

/** Two calls in flight in one step. */
export async function bothAtOnce(first, second) {
  const run = agency.current();
  const results = await Promise.all([run.call(first, "a"), run.call(second, "b")]);
  const interrupts = results.filter(Array.isArray).flat();
  return interrupts.length > 0 ? interrupts : results;
}

/** Right: a step for each call. */
export async function saveEachInSteps(save, items) {
  return agency.withResumableScope({ name: "saveEachInSteps" }, async (s) => {
    const saved = [];
    for (const item of items) {
      saved.push(await s.step(() => agency.current().call(save, item)));
    }
    return saved;
  });
}

let entries = 0;

/** Wrong: decides again on the resume, and skips the call that paused. */
export async function saveFirstTimeOnly(save) {
  const run = agency.current();
  entries += 1;
  return entries % 2 === 1 ? run.call(save, "a") : "nothing to save";
}

/** Wrong: on the resume it asks something of its own instead. */
export async function askInsteadOnResume(save) {
  const run = agency.current();
  entries += 1;
  if (entries % 2 === 1) {
    return run.call(save, "a");
  }
  const answer = await run.interrupt({ effect: "demo::own", message: "And this?", data: {} });
  return `asked instead: ${answer.type}`;
}

/** Wrong: finishes a call and then asks, in one step. */
export async function callThenAsk(finish) {
  const run = agency.current();
  await run.call(finish);
  const answer = await run.interrupt({ effect: "demo::own", message: "go on?", data: {} });
  return answer.type === "approve" ? "approved" : `rejected: ${answer.value}`;
}

/** Raises on every run of the step, then makes the one call that pauses. */
export async function askThenFinish(finish) {
  const run = agency.current();
  await agency.interrupt({ effect: "demo::write", message: "write?", data: { what: "a" } });
  return run.call(finish, "a");
}

let asked = false;

/** True the first time it is called. */
export function firstTime() {
  const first = !asked;
  asked = true;
  return first;
}
