let notes = [];
export function note(label) {
  notes.push(label);
  return label;
}
export function notesSoFar() {
  return notes.slice();
}
export function reset() {
  notes = [];
}
