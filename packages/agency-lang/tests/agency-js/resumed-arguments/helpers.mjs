/** What the current case did, in order. test.js clears it before each. */
export const events = [];

export function note(text) {
  events.push(text);
}

class Client {
  constructor(url) {
    this.url = url;
  }
  where() {
    return this.url;
  }
}

/** A checkpoint cannot bring this back whole: its copy is a plain object
 *  with no `where`. */
export const liveClient = new Client("db://live");

export function shout(text) {
  return text.toUpperCase();
}

/** Works only with the live values: it calls the client's method and the
 *  function. */
export function useLive(client, onDone) {
  return onDone(client.where());
}
