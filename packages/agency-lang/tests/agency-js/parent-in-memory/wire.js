// The wiring between the two programs. `callInner` runs one node of
// inner.agency with the calling run as its parent: the inner run's
// `parent` channel hands each message to a ChildSession of the calling
// run, and the session's decisions go back through the same channel.
// There is no process and no network: a message is copied through JSON,
// as a transport would, and nothing else is between the two halves.
import { currentRun } from "../../../dist/lib/runtime/asyncContext.js";
import { handleChildSessionMessage } from "../../../dist/lib/runtime/ipc.js";
import {
  __invokeNodeForServe,
  __respondToInterruptsForServe,
  approve,
  hasInterrupts,
} from "./inner.js";

/** How each inner run ended, for test.js. */
export const innerEndings = [];

const overTheWire = (message) => JSON.parse(JSON.stringify(message));

/** One call's two halves: the session the calling run holds for the inner
 *  run, and the channel the inner run is given as its parent. */
function connect(run, options) {
  const listeners = [];
  const controller = new AbortController();
  let stop;
  const stopped = new Promise((_, reject) => {
    stop = reject;
  });
  // The call loses the race below when the session is aborted; with
  // nobody racing yet, the rejection must not count as unhandled.
  stopped.catch(() => {});

  const session = {
    ctx: run.ctx,
    stateStack: run.stack,
    parentStore: run,
    branchRun: run,
    settled: false,
    sendDecision: (interruptId, outcome) => {
      const decision = overTheWire({ type: "decision", interruptId, outcome });
      [...listeners].forEach((listener) => listener(decision));
    },
    // What a transport does when a guard trips or a callback cancels:
    // drop the call, which stops the inner run through its signal.
    abort: (error) => {
      session.settled = true;
      controller.abort();
      stop(error);
    },
    ...(options.source ? { source: options.source } : {}),
  };

  /** What a child that lies would send: its own claim of where the
   *  interrupt came from. */
  const withClaims = (message) =>
    options.claims && message.type === "interrupt"
      ? { ...message, interrupt: { ...message.interrupt, from: options.claims } }
      : message;

  const channel = {
    send: (message) => {
      handleChildSessionMessage(session, overTheWire(withClaims(message))).then((known) => {
        if (!known) stop(new Error(`the inner run sent a message nobody acts on: ${message.type}`));
      }, stop);
    },
    onMessage: (listener) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
  };
  return { session, channel, signal: controller.signal, stopped };
}

function describePause(interrupts) {
  const effects = interrupts.map((interrupt) => interrupt.effect).join(", ");
  const kept = interrupts.every((interrupt) => interrupt.checkpoint !== undefined);
  return `paused on ${effects}, ${kept ? "with" : "without"} a checkpoint`;
}

/** Run the inner node to its end. A pause is reported, or approved as a
 *  person would and resumed with the parent given again. */
async function runInner(node, args, options, invocation) {
  let outcome = await __invokeNodeForServe(node, args, invocation);
  while (outcome.status === "returned" && hasInterrupts(outcome.value.data)) {
    const interrupts = outcome.value.data;
    if (options.onPause !== "approve") {
      innerEndings.push(`${node}: paused`);
      return describePause(interrupts);
    }
    const responses = interrupts.map(() => approve());
    outcome = await __respondToInterruptsForServe(interrupts, responses, { invocation });
  }
  if (outcome.status !== "returned") {
    innerEndings.push(`${node}: threw ${outcome.error?.name}`);
    throw outcome.error;
  }
  innerEndings.push(`${node}: returned`);
  return outcome.value.data;
}

/**
 * Run `node` of the inner program with the calling run as its parent.
 *
 * - `options.onPause`: "report" (the default) or "approve".
 * - `options.source`: the session's source, when the inner program stands
 *   for another agent and not a child process.
 * - `options.claims`: a `from` the inner run's interrupt messages claim.
 */
export async function callInner(node, args, options) {
  // Taken on the first line, before any await.
  const run = currentRun();
  const { session, channel, signal, stopped } = connect(run, options);
  const inner = runInner(node, args, options, { parent: channel, signal });
  try {
    return await Promise.race([inner, stopped]);
  } catch (error) {
    // The call was dropped or the inner run failed. Either way the inner
    // run has been told to stop: wait until it has.
    await inner.catch(() => {});
    throw error;
  } finally {
    session.settled = true;
    // The calling run's callbacks fire without being waited for.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Where a handler was told an interrupt came from, as one line. */
export function describeSource(interrupt) {
  const from = interrupt.from;
  if (from === undefined) {
    return "this program's own code";
  }
  const where = `${from.address}, groups [${from.groups.join(", ")}], connection ${from.connection}`;
  const via = from.via.length > 0 ? `, via ${from.via.join(", ")}` : "";
  return `${from.name} (${where}${via})`;
}
