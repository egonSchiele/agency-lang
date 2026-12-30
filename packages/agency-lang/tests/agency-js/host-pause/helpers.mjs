import { __call, agency, currentRun } from "agency-lang/runtime";

// The driver puts the current case's signals here, and reads `recorded`
// back afterwards.
let signals = {};
export const recorded = [];

export function startCase(controllers) {
  signals = controllers;
  recorded.length = 0;
}

export function record(what) {
  recorded.push(what);
}

export function requestPause() {
  signals.pause?.abort();
}

// Moves the fake clock past every 100ms guard.
export function overrun() {
  agency.ctx().clock.advance(200);
}

export function overrunAndRequestPause() {
  requestPause();
  overrun();
}

// The three helpers marked "with __call" call an Agency function the way
// compiled code does. `agency.*` has no method for it, but `__call` is
// exported, so TypeScript can catch what a pause throws.
const callWithRun = (run, fn) => __call(run, fn, { type: "positional", args: [] });

export async function twice(fn) {
  const run = agency.current();
  const first = await run.call(fn, "first");
  const second = await run.call(fn, "second");
  return [first, second];
}

// With __call.
export async function withFallback(fn) {
  const run = currentRun();
  try {
    return await callWithRun(run, fn);
  } catch {
    return "fallback";
  }
}

export async function wrapsError(fn) {
  const run = agency.current();
  try {
    return await run.call(fn);
  } catch {
    throw new Error("the helper failed");
  }
}

export async function retries(fn) {
  const run = agency.current();
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await run.call(fn);
    } catch {
      record(`attempt ${attempt} failed`);
    }
  }
  throw new Error("gave up after 5 attempts");
}

// With __call.
export async function cancelsInCatch(fn) {
  const run = currentRun();
  try {
    return await callWithRun(run, fn);
  } catch {
    signals.cancel.abort();
    return "fallback";
  }
}

export async function raisesInCatch(fn) {
  const run = agency.current();
  try {
    return await run.call(fn);
  } catch {
    const answer = await run.interrupt({ effect: "demo::ask", message: "go on without it?" });
    return `the person said ${answer.type}`;
  }
}

// With __call.
export async function listOrEmpty(fn) {
  const run = currentRun();
  try {
    return [await callWithRun(run, fn)];
  } catch {
    return [];
  }
}

/** Every call is in one step. */
export async function saveEach(save, items, pauseAt) {
  const run = agency.current();
  for (const item of items) {
    await run.call(save, item, pauseAt);
  }
}

/** Each call has its own step. */
export async function saveEachInSteps(save, items, pauseAt) {
  await agency.withResumableScope({ name: "saveEachInSteps" }, async (s) => {
    for (const item of items) {
      await s.step(() => agency.current().call(save, item, pauseAt));
    }
  });
}
