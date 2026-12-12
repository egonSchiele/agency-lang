// What ends a request to another agent that has not finished. A request
// that does no work on the other side has a limit on its total time. A
// call can take as long as its work takes, so it has a limit on silence
// instead: the other agent sends a byte at least every 20 seconds while it
// works (`lib/serve/agent/keptAliveReply.ts`), and a reply that goes
// quiet for longer than the limit is from an agent that died or a network
// that dropped. See "A reply that takes a long time" in
// docs/dev/hosting/agent-connections.md.

export type ReplyLimit = {
  /** Aborted when the limit is reached. Give it to `fetch` with the run's
   *  own signal. */
  signal: AbortSignal;
  /** What a request ended by this limit failed with. */
  kind: "timedOut" | "silent";
  /** The body to read in place of the response's. Under a silence limit
   *  the clock starts when this is called, which is when the headers
   *  have arrived, and starts again with each chunk that is read. A chunk
   *  that has arrived and is not yet read does not count: a reader that
   *  stops reading for longer than the limit fails the request while the
   *  agent is still sending its beat. So a reader must keep reading, and
   *  hand each line on without waiting for what is done with it, as
   *  `follow` in `remoteRun.ts` does. */
  read: (body: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>;
  /** Stops the clock. Call it once the request is over, however it ended,
   *  so no timer outlives it. */
  stop: () => void;
};

/** A limit on a request's total time. */
export function totalLimit(limitMs: number): ReplyLimit {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), limitMs);
  return {
    signal: limit.signal,
    kind: "timedOut",
    read: (body) => body,
    stop: () => clearTimeout(timer),
  };
}

/** A limit on how long a reply's body may go with no chunk. Before the
 *  headers arrive the wait is the platform's own. */
export function silenceLimit(limitMs: number): ReplyLimit {
  const silent = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };

  const read = (body: ReadableStream<Uint8Array>) => {
    let output: TransformStreamDefaultController<Uint8Array> | undefined;
    const restart = () => {
      clearTimeout(timer);
      if (stopped) {
        return;
      }
      timer = setTimeout(() => {
        silent.abort();
        // Fails the read at once, whether or not this `fetch` stops its
        // body when its signal aborts.
        output?.error(silent.signal.reason);
      }, limitMs);
    };
    const heard = new TransformStream<Uint8Array, Uint8Array>({
      start: (controller) => {
        output = controller;
        restart();
      },
      transform: (chunk, controller) => {
        restart();
        controller.enqueue(chunk);
      },
      flush: stop,
    });
    return body.pipeThrough(heard);
  };

  return { signal: silent.signal, kind: "silent", read, stop };
}
