// Keeps a slow reply alive. Node's built-in `fetch` gives up on a reply
// whose headers take 300 seconds to arrive, and again when its body is
// silent for 300 seconds. A tool that waits for its owner's answer, or an
// agent that works for ten minutes, takes longer. So once a run has
// started, the response's headers are sent and then one space at a steady
// beat until the reply is ready. A space before JSON is still JSON, so the
// caller reads the reply as it would have. See "A reply that takes a long
// time" in docs/dev/hosting/agent-connections.md.
import type http from "http";
import type { AgentReply } from "./replies.js";

/** How often a space is sent. Far below the 300 seconds a caller waits. */
export const KEEP_ALIVE_MS = 20_000;

/** What a caller is sent when the reply cannot be given as it is, because
 *  the status went out with the headers before the result was known. */
const COULD_NOT_ANSWER = { success: false, error: "The agent could not answer." };

export type KeptAliveReply = {
  /** Call when a run has started. From then on every reply is a 200. */
  start: () => void;
  /** Sends the reply when the headers have already gone, and says whether
   *  it did. When it did not, nothing was written and the caller of this
   *  sends the reply the ordinary way. `null` means the handler threw. */
  finish: (result: AgentReply | null) => boolean;
};

export function keptAliveReply(response: http.ServerResponse, beatMs: number): KeptAliveReply {
  let beat: ReturnType<typeof setInterval> | undefined;
  let headersSent = false;

  const stop = () => {
    clearInterval(beat);
    beat = undefined;
  };
  response.on("close", stop);

  return {
    start: () => {
      if (beat !== undefined || response.writableEnded) {
        return;
      }
      // The first beat is one interval away, so a reply that is ready
      // sooner is sent with its own status and no spaces.
      beat = setInterval(() => {
        if (!headersSent) {
          response.writeHead(200, { "Content-Type": "application/json" });
          headersSent = true;
        }
        response.write(" ");
      }, beatMs);
    },
    finish: (result) => {
      stop();
      if (!headersSent) {
        return false;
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
