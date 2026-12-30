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
