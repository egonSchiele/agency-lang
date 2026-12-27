// The time in ms, from a TypeScript-side function: calling one needs no
// Agency frame, unlike std::date's now().
export function clockMs() {
  return Date.now();
}

// Every effect the handler in rootLimitWhileHeld was asked about. It lives
// here because a run that is ended returns no value to read it from.
export const asked = [];

export function grantAndRecord(interrupt) {
  asked.push(interrupt.effect);
  return interrupt.effect === "std::guard"
    ? { type: "approve", value: { maxTime: 600_000 } }
    : { type: "pass" };
}
