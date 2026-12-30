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

// Calls an Agency function the way compiled code does. `agency.*` has no
// method for it, but `__call` is exported, so TypeScript can reach it and
// catch what a pause throws.
const callWithRun = (run, fn) => __call(run, fn, { type: "positional", args: [] });

export async function withFallback(fn) {
  const run = currentRun();
  try {
    return await callWithRun(run, fn);
  } catch {
    return "fallback";
  }
}

export async function cancelsInCatch(fn) {
  const run = currentRun();
  try {
    return await callWithRun(run, fn);
  } catch {
    signals.cancel.abort();
    return "fallback";
  }
}

export async function listOrEmpty(fn) {
  const run = currentRun();
  try {
    return [await callWithRun(run, fn)];
  } catch {
    return [];
  }
}
