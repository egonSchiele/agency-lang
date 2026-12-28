// Every effect the handler in rootLimitAtResume was asked about. It lives
// here because a run that is ended returns no value to read it from.
export const asked = [];

export function grantAndRecord(interrupt) {
  asked.push(interrupt.effect);
  return interrupt.effect === "std::guard"
    ? { type: "approve", value: { maxTime: 600_000 } }
    : { type: "pass" };
}
