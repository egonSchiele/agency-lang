// The parent of a served run whose caller holds the `parent` scope. A
// `run()` child reaches its parent process through a `ParentChannel`, and
// this is that channel for a caller on the other end of an HTTP request:
// what the run sends becomes a line of the reply, and the caller's
// decisions arrive as `POST /decisions`. See "A caller as the parent" in
// docs/dev/hosting/agent-connections.md.
import type { ParentChannel } from "../../host/host.js";
import type { Logger } from "../../logger.js";
import {
  REPLY_TOO_LARGE,
  STREAM_LINE_MAX_BYTES,
  interruptLineSchema,
  type CallbackLine,
  type InterruptedLine,
  type ResultLine,
  type WireHandlerChainOutcome,
} from "../../runtime/connections/messages.js";
import { serializedByteLength } from "../../runtime/ipcChild.js";
import { lastLine, type AgentReply } from "./replies.js";

/** A `callback` line is dropped while the reply has more than this many
 *  bytes written and not yet sent: 16 MiB. A caller that reads slowly
 *  loses events, and the server's memory stays bounded. */
export const UNSENT_MAX_BYTES = 16 * 1024 * 1024;

/** The same limit for an `onLog` line: half of it. Log lines hold whole
 *  prompts and share the reply with the events the caller shows, so on a
 *  slow connection the log is what is lost first. */
export const UNSENT_LOG_MAX_BYTES = UNSENT_MAX_BYTES / 2;

/** The outcome a run is given for an interrupt its caller did not answer
 *  because it left. */
export const CALLER_DID_NOT_ANSWER = "The caller did not answer.";

const TOO_LARGE: ResultLine = {
  type: "result",
  reply: { success: false, error: REPLY_TOO_LARGE },
};

/** One served run, as its channel needs it. */
export type RunOfCaller = {
  connectionId: string;
  /** Writes one line of the reply. */
  writeLine: (line: unknown) => void;
  /** How many bytes of the reply are written and not yet sent. */
  unsentBytes?: () => number;
  /** Aborted when the caller's request closes. It is what ends a wait for
   *  a decision from a caller that has gone: a wait has no time limit. */
  signal: AbortSignal;
  /** The only callbacks to write, or undefined for every one but `onLog`. */
  callbacks?: string[];
};

export type CallerChannel = {
  /** What the run is given as its parent. */
  parent: ParentChannel;
  /** The run's abort signal: aborted when the caller's request closes,
   *  and when a line the caller must be sent could not be. */
  signal: AbortSignal;
  /** The reply that ends the stream with this line. When the line is too
   *  large to send, or an earlier `interrupt` line was, the reply is a
   *  failure that says so. */
  end: (line: ResultLine | InterruptedLine) => AgentReply;
  /** Ends the channel. An interrupt that still waits for a decision is
   *  rejected with `CALLER_DID_NOT_ANSWER`, and so is one the run sends
   *  later, so the code that sent it never waits for a caller that can no
   *  longer answer. Anything else the run sends later is dropped. */
  close: () => void;
};

export type CallerChannels = {
  /** The `parent` of one served run: `send` writes a line, and
   *  `onMessage` hears that run's decisions. */
  forRun: (run: RunOfCaller) => CallerChannel;
  /** A decision from a caller. False when no run of that connection
   *  waits for it. */
  decide: (connectionId: string, interruptId: string, outcome: WireHandlerChainOutcome) => boolean;
};

/** The reply that ends a stream with `line`, or with the failure a caller
 *  is sent when the line is over the limit. */
export function streamEnd(line: ResultLine | InterruptedLine): AgentReply {
  return lastLine(fitsALine(line) ? line : TOO_LARGE);
}

/** Whether `line` is JSON of at most `STREAM_LINE_MAX_BYTES`. */
export function fitsALine(line: unknown): boolean {
  const size = serializedByteLength(line);
  return size.ok && size.byteLength <= STREAM_LINE_MAX_BYTES;
}

type Decide = (outcome: WireHandlerChainOutcome) => void;

export function createCallerChannels(logger: Logger): CallerChannels {
  // Each connection's interrupts that wait for a decision, by interrupt
  // id. Keyed by connection first, so a decision only ever reaches a run
  // of the connection that sent it. No prototype: a caller picks the ids.
  const waiting: Record<string, Record<string, Decide>> = Object.create(null);

  function forRun(run: RunOfCaller): CallerChannel {
    const { connectionId } = run;
    const stopRun = new AbortController();
    let listeners: ((message: unknown) => void)[] = [];
    let asked: string[] = [];
    let closed = false;
    let tooLarge = false;
    let droppedForBacklog = false;

    const forget = (interruptId: string) => {
      asked = asked.filter((each) => each !== interruptId);
      delete waiting[connectionId]?.[interruptId];
      if (waiting[connectionId] && Object.keys(waiting[connectionId]).length === 0) {
        delete waiting[connectionId];
      }
    };

    /** Hands the run its parent's outcome for one interrupt. */
    const deliver = (interruptId: string, outcome: WireHandlerChainOutcome) => {
      forget(interruptId);
      const decision = { type: "decision", interruptId, outcome };
      [...listeners].forEach((listener) => listener(decision));
    };

    const rejectAll = () => {
      [...asked].forEach((interruptId) =>
        deliver(interruptId, { kind: "rejected", value: CALLER_DID_NOT_ANSWER }),
      );
    };

    const awaitDecision = (interruptId: string) => {
      asked = [...asked, interruptId];
      waiting[connectionId] ??= Object.create(null);
      waiting[connectionId][interruptId] = (outcome) => deliver(interruptId, outcome);
    };

    function sendInterrupt(message: unknown): void {
      // Through the schema, so the line holds the fields the schema names
      // and no others. That cuts `from` to its names: the groups and
      // addresses this agent gave its own connections are not sent on.
      const line = interruptLineSchema.safeParse(message);
      const interruptId = (message as { interruptId?: unknown }).interruptId;
      if (!line.success || !fitsALine(line.data)) {
        // The run is waiting for an answer to this, so it gets a
        // rejection. A line that was too large also ends the call: the
        // run is stopped, and `end` gives the caller the reason.
        tooLarge = line.success;
        logger.error(`an interrupt of a served run could not be sent to its caller`);
        if (typeof interruptId === "string") {
          deliver(interruptId, { kind: "rejected", value: REPLY_TOO_LARGE });
        }
        if (tooLarge) {
          stopRun.abort();
        }
        return;
      }
      if (run.signal.aborted) {
        deliver(line.data.interruptId, { kind: "rejected", value: CALLER_DID_NOT_ANSWER });
        return;
      }
      awaitDecision(line.data.interruptId);
      run.writeLine(line.data);
    }

    function sendCallback(message: CallbackLine): void {
      if (run.callbacks !== undefined && !run.callbacks.includes(message.name)) {
        return;
      }
      const line: CallbackLine = { type: "callback", name: message.name, data: message.data };
      if (!fitsALine(line)) {
        logger.error(`a ${message.name} event of a served run was too large to send, and dropped`);
        return;
      }
      const limit = message.name === "onLog" ? UNSENT_LOG_MAX_BYTES : UNSENT_MAX_BYTES;
      if ((run.unsentBytes?.() ?? 0) > limit) {
        if (!droppedForBacklog) {
          logger.error(`a caller reads its reply too slowly, so events of its run are dropped`);
        }
        droppedForBacklog = true;
        return;
      }
      run.writeLine(line);
    }

    function send(message: unknown): void {
      const type = (message as { type?: unknown } | null)?.type;
      if (closed) {
        // The request is over, so no line can be written. The code that
        // sent an interrupt waits for a decision all the same, and this
        // is the only one it can get.
        const interruptId = (message as { interruptId?: unknown } | null)?.interruptId;
        if (type === "interrupt" && typeof interruptId === "string") {
          deliver(interruptId, { kind: "rejected", value: CALLER_DID_NOT_ANSWER });
        }
        return;
      }
      if (type === "interrupt") {
        sendInterrupt(message);
      } else if (type === "callback") {
        sendCallback(message as CallbackLine);
      } else if (type === "invocationUsage" || type === "invocationUsageIncomplete") {
        run.writeLine(message);
      } else {
        // `error` is what the runtime sends when an interrupt cannot be
        // serialized. It has already rejected that interrupt in the run,
        // and a caller has no line for it.
        const error = (message as { error?: unknown } | null)?.error;
        logger.error(`a served run sent its caller ${String(type)}: ${String(error ?? "")}`);
      }
    }

    run.signal.addEventListener("abort", rejectAll, { once: true });

    return {
      parent: {
        // Only by name: a caller that names no callbacks gets every other
        // one, and its run's whole log would be a surprise.
        wantsLog: run.callbacks?.includes("onLog") ?? false,
        send,
        onMessage: (listener) => {
          listeners = [...listeners, listener];
          return () => {
            listeners = listeners.filter((each) => each !== listener);
          };
        },
      },
      signal: AbortSignal.any([run.signal, stopRun.signal]),
      end: (line) => (tooLarge ? lastLine(TOO_LARGE) : streamEnd(line)),
      close: () => {
        closed = true;
        run.signal.removeEventListener("abort", rejectAll);
        // The listeners are kept: they are how an interrupt sent after
        // this is given its rejection. Each one is removed by the code
        // that added it.
        rejectAll();
      },
    };
  }

  function decide(
    connectionId: string,
    interruptId: string,
    outcome: WireHandlerChainOutcome,
  ): boolean {
    const deliver = waiting[connectionId]?.[interruptId];
    if (deliver === undefined) {
      return false;
    }
    deliver(outcome);
    return true;
  }

  return { forRun, decide };
}
