/** What the current case did, in order. test.js clears it before each. */
export const events = [];

export function note(text) {
  events.push(text);
}
