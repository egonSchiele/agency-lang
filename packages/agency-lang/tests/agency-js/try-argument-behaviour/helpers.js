let notes = [];
export function note(label) {
  notes.push(label);
  return label;
}
export function boom(message) {
  notes.push("boom:" + message);
  throw new Error(message);
}
// Imported as destructive. Records nothing, so only the failure shows it ran.
export function boomD(message) {
  throw new Error(message);
}
// Records the label, then throws when `shouldThrow` is true.
export function boomIf(label, shouldThrow, value) {
  notes.push(label);
  if (shouldThrow) {
    throw new Error("boom " + label);
  }
  return value;
}
export function noteNumber(label, n) {
  notes.push(label);
  return n;
}
export function notesSoFar() {
  return notes.slice();
}
export function reset() {
  notes = [];
}
