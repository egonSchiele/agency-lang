// Keeps a slow reply alive. Node's built-in `fetch` gives up on a reply
// whose headers take 300 seconds to arrive, and again when its body is
// silent for 300 seconds. A tool that waits for its owner's answer, or an
// agent that works for ten minutes, takes longer. So once a run has
// started, the response's headers are sent and then one space at a steady
// beat until the reply is ready. A space before JSON is still JSON, so the
// caller reads the reply as it would have. See "A reply that takes a long
// time" in docs/dev/hosting/agent-connections.md.
//
// A reply can also be a stream of lines, for a run whose caller is its
// parent. The beat is the same, and each line is JSON and a newline.
import type http from "http";
import { STREAM_CONTENT_TYPE } from "../../runtime/connections/messages.js";
import { COULD_NOT_ANSWER, type AgentReply } from "./replies.js";

/** How often a space is sent. Far below the 300 seconds a caller waits. */
export const KEEP_ALIVE_MS = 20_000;

export type KeptAliveReply = {
  /** Call when a run has started. From then on every reply is a 200.
   *  `"stream"` says the reply will be a stream of lines. */
  start: (reply?: "stream") => void;
  /** Writes one line of a stream. The first one sends the headers. */
  line: (line: unknown) => void;
  /** How many bytes are written and not yet sent. */
  unsent: () => number;
  /** Sends the reply when the headers have already gone, or when the
   *  reply is the last line of a stream, and says whether it did. When it
   *  did not, nothing was written and the caller of this sends the reply
   *  the ordinary way. `null` means the handler threw. */
  finish: (result: AgentReply | null) => boolean;
};

export function keptAliveReply(response: http.ServerResponse, beatMs: number): KeptAliveReply {
  let beat: ReturnType<typeof setInterval> | undefined;
  let headersSent = false;
  let streams = false;

  const stop = () => {
    clearInterval(beat);
    beat = undefined;
  };
  response.on("close", stop);

  const sendHeaders = () => {
    if (!headersSent) {
      const type = streams ? STREAM_CONTENT_TYPE : "application/json";
      response.writeHead(200, { "Content-Type": type });
      headersSent = true;
    }
  };

  const line = (value: unknown) => {
    // The caller has gone, or the reply has ended: a run's late event.
    if (response.writableEnded || response.destroyed) {
      return;
    }
    streams = true;
    sendHeaders();
    response.write(JSON.stringify(value) + "\n");
  };

  return {
    start: (reply) => {
      streams = streams || reply === "stream";
      if (beat !== undefined || response.writableEnded) {
        return;
      }
      // The first beat is one interval away, so a reply that is ready
      // sooner is sent with its own status and no spaces.
      beat = setInterval(() => {
        sendHeaders();
        response.write(" ");
      }, beatMs);
    },
    line,
    unsent: () => response.writableLength,
    finish: (result) => {
      stop();
      const lastLine = result !== null && result.status === 200 && result.stream === true;
      if (lastLine) {
        line(result.body);
        response.end();
        return true;
      }
      if (!headersSent) {
        return false;
      }
      // A stream that ends with no last line of its own ends with a
      // failure, so its reader is not left with half a reply.
      if (streams) {
        response.end(JSON.stringify({ type: "result", reply: COULD_NOT_ANSWER }) + "\n");
        return true;
      }
      // The status is 200 already. A reply with another status, or none,
      // cannot be given as it is, and its body may hold what only a log
      // should.
      const body = result !== null && result.status === 200 ? result.body : COULD_NOT_ANSWER;
      response.end(JSON.stringify(body) + "\n");
      return true;
    },
  };
}
