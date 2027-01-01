// The UI side of the channel: turns each request from the run into the
// matching call on a real `DebuggerIO`, the terminal UI or a scripted one
// in a test, and sends the reply. The three messages that are not
// methods go to the `events` callbacks.
import type { PendingPreview } from "../edits/rows.js";
import { checkpointIO } from "../../runtime/checkpointIO.js";
import type { Checkpoint } from "../../runtime/state/checkpointStore.js";
import { isBusyEntry } from "../../runtime/waits.js";
import { RequestWithdrawn, type BusyEntry, type DebuggerIO } from "../types.js";
import type { Channel } from "./channel.js";
import { parseAttachMessage, type Hello } from "./protocol.js";

export type ServeEvents = {
  hello?: (hello: Hello) => void;
  /** The program ended, with `value`, or by throwing `error`. */
  finished?: (value: unknown, error?: string) => void;
  refused?: (reason: string) => void;
  /** A message that is not one of ours; the sender is a bug. */
  malformed?: (message: unknown) => void;
};

/** A checkpoint as the run sent it. Its values stay in the tagged form a
 *  checkpoint stores: the debugger's process loads no program, so it has no
 *  functions to revive them to. */
export async function checkpointFromWire(wire: unknown): Promise<Checkpoint> {
  return checkpointIO().read(wire);
}

export async function checkpointsFromWire(wire: unknown): Promise<Checkpoint[]> {
  if (!Array.isArray(wire)) {
    throw new Error("Expected a checkpoint list.");
  }
  return Promise.all(wire.map(checkpointFromWire));
}

/** Answer the run's requests with `io` until the channel closes. Returns
 *  the function that stops listening. */
export function serveDebuggerIO(channel: Channel, io: DebuggerIO, events: ServeEvents = {}) {
  // A terminal's connection is its session: the run sees it as one party
  // that stays until it closes.
  channel.send({ type: "client", kind: "terminal" });
  // The one message the UI sends unprompted: the person asked the
  // running program to stop at its next statement.
  io.onPause(() => channel.send({ type: "pause" }));
  // A reconnect can deliver the previous render and a pending command
  // together. Finish decoding the stop before asking for its command.
  let rendering = Promise.resolve();
  const answer = async (id: number, method: string, args: unknown[]): Promise<unknown> => {
    if (method === "render") {
      rendering = rendering.then(async () => {
        const checkpoint = args[0] == null ? undefined : await checkpointFromWire(args[0]);
        await io.render(checkpoint, args[1] as never, args[2] as never);
      });
      return rendering;
    }
    await rendering;
    switch (method) {
      case "waitForCommand":
        return await io.waitForCommand();
      case "showRewindSelector":
        return await io.showRewindSelector(await checkpointsFromWire(args[0]));
      case "answerGuardTrip":
        return await io.answerGuardTrip(args[0] as never);
      case "showCheckpointsPanel":
        return await io.showCheckpointsPanel(await checkpointsFromWire(args[0]));
      case "promptForNodeArgs":
        return await io.promptForNodeArgs(args[0] as never);
      case "promptForInput":
        return await io.promptForInput(args[0] as string);
      default:
        throw new Error(`unknown request ${method} (id ${id})`);
    }
  };
  // The requests being answered, by id, and the ones another party
  // answered first, whose reply is not sent.
  const inFlight: Record<number, true> = {};
  const withdrawn: Record<number, true> = {};
  const notice = (method: string, args: unknown[]): void => {
    switch (method) {
      case "log":
        io.log(args[0] as string);
        return;
      case "setMode":
        io.setMode(args[0] as never);
        return;
      case "setPending":
        io.setPending(args[0] as PendingPreview);
        return;
      case "setBusy": {
        // The sender is the other half of this package, so a bad entry
        // is a bug; it is dropped here rather than thrown on in the UI.
        const entries: BusyEntry[] = Array.isArray(args[0]) ? args[0].filter(isBusyEntry) : [];
        io.setBusy(entries);
        return;
      }
      case "appendStdout":
        io.appendStdout(args[0] as string);
        return;
      case "renderActivityOnly":
        io.renderActivityOnly();
        return;
      case "startSpinner":
        io.startSpinner();
        return;
      case "stopSpinner":
        io.stopSpinner();
        return;
    }
  };
  return channel.onMessage((raw) => {
    const message = parseAttachMessage(raw);
    if (message === null) {
      events.malformed?.(raw);
      return;
    }
    switch (message.type) {
      case "hello":
        events.hello?.(message);
        return;
      case "finished":
        events.finished?.(message.value, message.error);
        return;
      case "refused":
        events.refused?.(message.reason);
        return;
      case "notice":
        notice(message.method, message.args);
        return;
      case "request":
        inFlight[message.id] = true;
        void answer(message.id, message.method, message.args).then(
          (result) => {
            delete inFlight[message.id];
            if (withdrawn[message.id] === undefined) {
              channel.send({ type: "reply", id: message.id, result });
            }
          },
          (error: unknown) => {
            delete inFlight[message.id];
            if (withdrawn[message.id] !== undefined || error instanceof RequestWithdrawn) {
              return;
            }
            channel.send({
              type: "reply",
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
        return;
      case "answered":
        // The activity line has already said who answered; what is left
        // is to stop the read this UI is inside for that request.
        if (inFlight[message.id] !== undefined) {
          withdrawn[message.id] = true;
          io.withdraw?.();
        }
        return;
      case "parties":
        io.setParties?.({ terminal: message.terminal, cli: message.cli });
        return;
      case "reply":
      case "pause":
      case "detach":
      case "client":
      case "status":
        return;
    }
  });
}
