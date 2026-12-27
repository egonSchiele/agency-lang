// The time in ms, from a TypeScript-side function: calling one needs no
// Agency frame, unlike std::date's now().
export function clockMs() {
  return Date.now();
}
