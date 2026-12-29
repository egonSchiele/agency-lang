// One call to a connected agent that granted the `parent` scope, run the
// way `run()` runs a child process. The other agent's run sends what a
// child sends: its interrupts, its events and its spend. This file hands
// each to the handlers `run()` uses (`ChildSession` in ../ipc.ts), so the
// calling run's handler chain answers the interrupts, its callbacks fire,
// and its guards count the spend. See "The calling side" in
// docs/dev/hosting/agent-connections.md.
//
// Those handlers are in ../ipc.ts, which is Node-only, and this file is in
// a browser bundle of the runtime. So it reaches them through "#platform".
// A browser has none, and a program there is given no scope to begin with
// (`canRunRemote`).
import { childSessions } from "#platform";
import type { Run } from "../asyncContext.js";
import { hasCallbackConsumer } from "../hooks.js";
import type { Interrupt } from "../interrupts.js";
import type { ChildSession } from "../ipc.js";
import { logReceivers } from "../logReceivers.js";
import type { ChildSessions } from "../platform.js";
import { runBatch } from "../runBatch.js";
import { parentOf } from "../runParent.js";
import type { RuntimeContext } from "../state/context.js";
import type { State, StateStack } from "../state/stateStack.js";
import {
  isCallFailure,
  openAnswers,
  openCall,
  sendDecision,
  type AgentClientDeps,
  type CallEnding,
  type OpenCall,
  type ParentHeaders,
} from "./agentClient.js";
import { REMOTE_PAUSE_KEY } from "../state/runtimeRecords.js";
import { sourceOfConnection, type HeldConnection } from "./heldConnections.js";
import type {
  DecisionRequest,
  InterruptedLine,
  ResultLine,
  StreamLine,
  WireHeldAnswer,
  WireSerializedInterrupt,
} from "./messages.js";

export type RemoteCall = { tool: string; args: Record<string, unknown> };

/** What the calling frame keeps while the other agent's run is paused:
 *  the interrupts it waits on, in the order they came. The paused run
 *  itself stays with the other agent, and an answer names it by these
 *  ids. */
type RemotePause = { interrupts: WaitingInterrupt[] };
type WaitingInterrupt = Pick<WireSerializedInterrupt, "interruptId" | "effect">;

// The pause is a local of the calling frame, under a constant key, as
// `run()` keeps its own. A constant is safe because `_callAgentTool` calls
// `_sendAgentCall` once: every call has a frame of its own. A second call
// site in one frame would need a key for each.
const REMOTE_BRANCH_KEY = "remote_0";

function loadPause(frame: State): RemotePause | undefined {
  return frame.locals[REMOTE_PAUSE_KEY] as RemotePause | undefined;
}

function savePause(frame: State, pause: RemotePause): void {
  frame.locals[REMOTE_PAUSE_KEY] = pause;
}

function clearPause(frame: State): void {
  delete frame.locals[REMOTE_PAUSE_KEY];
}

/**
 * The callbacks to ask the other agent for: the ones this run would fire.
 * An event nobody listens for is never sent, and a conversation's events
 * can be megabytes. Undefined asks for every one but `onLog`: a run that
 * has a parent of its own passes each event on to it, whatever it listens
 * for itself. `onLog` is sent only to a caller that names it, so when this
 * run has anyone to give a log line to, every name is listed.
 */
export function callbacksToAskFor(ctx: RuntimeContext<any>): string[] | undefined {
  const names = childSessions()?.forwardableCallbackNames() ?? [];
  if (parentOf(ctx) !== null) {
    return logReceivers(ctx).length > 0 ? names : undefined;
  }
  // The same walk a forwarded event's fire makes (`handleChildCallback`):
  // global hooks, callbacks on the run's whole stack, top-level ones, and
  // the one TypeScript passed.
  return names.filter((name) => hasCallbackConsumer(ctx, name));
}

/** Whether this platform can run a call as `run()` runs a child. A
 *  program on one that cannot asks an agent for no scope. */
export function canRunRemote(): boolean {
  return childSessions() !== null;
}

/**
 * What is wrong with the ids of a pause the other agent sent, or null.
 * This run keeps the other agent's ids, and a resume answers by id. An id
 * sent twice makes the whole batch impossible to answer. An id this run
 * has an answer for already would be given that answer without anyone
 * being asked.
 */
export function pauseProblem(
  sent: { interruptId: string }[],
  alreadyHeld: (interruptId: string) => boolean,
): string | null {
  const ids = sent.map((interrupt) => interrupt.interruptId);
  if (ids.some((id, index) => ids.indexOf(id) !== index)) {
    return "paused on two interrupts with one id";
  }
  if (ids.some(alreadyHeld)) {
    return "paused on an interrupt with an id it used before";
  }
  return null;
}

/** One segment of a call: from the request to the line that ends its
 *  reply. A call that pauses has one segment before each pause and one
 *  after the last. */
type Segment = {
  /** The run that made the call. Callbacks fire under it. */
  store: Run;
  /** The run of the batch's one branch. The handler chain runs under it. */
  branchRun: Run;
  /** The calling frame, which keeps the pause. */
  frame: State;
  held: HeldConnection;
  call: RemoteCall;
  deps: AgentClientDeps;
  /** The handlers `run()` uses for a child process. */
  sessions: ChildSessions;
};

/** The saved pause's answers, in the order of its interrupts. Throws when
 *  one is missing, as a paused `run()` child does. */
function answersFor(segment: Segment, pause: RemotePause): WireHeldAnswer[] {
  const responses = segment.sessions.collectSubprocessResponses(segment.store.ctx, pause);
  return pause.interrupts.map((interrupt, index) => ({
    interruptId: interrupt.interruptId,
    response: responses[index],
  }));
}

/** One turn of the event loop. A forwarded event's callbacks are fired
 *  without being waited for, so this lets the ones fired for a reply's
 *  last lines run before the call returns. */
const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Sends the other agent's run this run's outcome for one interrupt. When
 * the other agent does not take it, this sends it once more, and when
 * that fails too it ends the call with a failure.
 *
 * The other run waits for the decision until the call ends, with no time
 * limit. Without this, one lost request would leave the call waiting
 * until a person stopped it, with this side reading the stream the whole
 * time and nothing to say why.
 *
 * Nothing is done for a call that has already ended or been cancelled:
 * no run waits for the decision then.
 */
async function deliverDecision(
  segment: Segment,
  session: ChildSession,
  decision: DecisionRequest,
): Promise<void> {
  const { deps, held, frame } = segment;
  const over = () => session.settled || deps.signal.aborted;
  if ((await sendDecision(deps, held, decision)) || over()) {
    return;
  }
  if ((await sendDecision(deps, held, decision)) || over()) {
    return;
  }
  // The call has failed, so the frame keeps no pause to answer later.
  clearPause(frame);
  session.abort(
    new Error(
      `The agent at \`${held.address}\` could not be told this program's answer to its interrupt.`,
    ),
  );
}

/**
 * Reads an open reply to its end, giving each line to the handlers a
 * `run()` child's messages go to. Returns how the reply ended. Throws what
 * stopped the call when a guard tripped on the other agent's spend, a
 * callback of this run cancelled it, or the other agent did not take a
 * decision (`deliverDecision`): the request is dropped then, which stops
 * the other agent's run.
 */
async function follow(segment: Segment, opened: OpenCall): Promise<CallEnding> {
  const { store, branchRun, held, deps, sessions } = segment;
  let stop: (error: unknown) => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = reject;
  });
  // Nothing races it until the read below starts.
  stopped.catch(() => {});
  const session: ChildSession = {
    ctx: store.ctx,
    // The slice the call was made on, as `_runFor` passes its own.
    stateStack: store.stack,
    parentStore: store,
    branchRun,
    settled: false,
    sendDecision: (interruptId, outcome) => {
      void deliverDecision(segment, session, { interruptId, outcome });
    },
    abort: (error) => {
      session.settled = true;
      opened.drop();
      stop(error);
    },
    // Every interrupt of this call is stamped with it. What a line says
    // of its own origin is kept as names only (`sourceOfChildInterrupt`).
    source: sourceOfConnection(held),
  };
  const read = async (): Promise<CallEnding> => {
    for await (const line of opened.lines) {
      // Not awaited: an interrupt's chain can take as long as a handler
      // does, and the lines behind it must be acted on as they arrive.
      sessions.handleChildSessionMessage(session, line).catch(stop);
    }
    const ending = await opened.end;
    await nextTurn();
    return ending;
  };
  const reading = read();
  // When the call is stopped, the read ends later and nobody awaits it.
  reading.catch(() => {});
  try {
    return await Promise.race([reading, stopped]);
  } finally {
    session.settled = true;
  }
}

/** The other agent's interrupts as this run surfaces them: each keeps its
 *  id, effect, message and data, and gains where it came from. `runBatch`
 *  adds this run's own checkpoint. */
function surfaced(segment: Segment, earlier: RemotePause | undefined, line: InterruptedLine) {
  const { store, frame, held, sessions } = segment;
  const { ctx } = store;
  const heldBefore = (earlier?.interrupts ?? []).map((interrupt) => interrupt.interruptId);
  const problem = pauseProblem(
    line.interrupts,
    (id) => heldBefore.includes(id) || ctx.getInterruptResponse(id) !== undefined,
  );
  if (problem !== null) {
    clearPause(frame);
    throw new Error(`The agent at \`${held.address}\` ${problem}.`);
  }
  savePause(frame, {
    interrupts: line.interrupts.map(({ interruptId, effect }) => ({ interruptId, effect })),
  });
  const source = sourceOfConnection(held);
  return line.interrupts.map((sent: WireSerializedInterrupt): Interrupt => ({
    ...sent,
    // This run's own id: a resume reads the run to carry on from it.
    runId: ctx.getRunId(),
    from: sessions.sourceOfChildInterrupt(source, sent.from),
  }));
}

const isPause = (line: StreamLine): line is InterruptedLine => line.type === "interrupted";
const isResult = (line: StreamLine): line is ResultLine => line.type === "result";

/** Sends the call, or the answers to its saved pause, and acts on the
 *  reply. Returns the call's value, or the interrupts it paused on. */
async function runSegment(segment: Segment): Promise<unknown> {
  const { store, frame, held, call, deps } = segment;
  const { ctx } = store;
  const pause = loadPause(frame);
  const headers: ParentHeaders = { callbacks: callbacksToAskFor(ctx), trace: ctx.getRunId() };
  const opened =
    pause === undefined
      ? await openCall(deps, held, { ...call, ...headers })
      : await openAnswers(deps, held, { answers: answersFor(segment, pause), ...headers });
  if ("success" in opened) {
    clearPause(frame);
    throw new Error(opened.error);
  }
  const ending = await follow(segment, opened);
  if (isCallFailure(ending)) {
    clearPause(frame);
    throw new Error(ending.error);
  }
  if (isPause(ending)) {
    return surfaced(segment, pause, ending);
  }
  clearPause(frame);
  if (!isResult(ending)) {
    throw new Error(`The agent at \`${held.address}\` sent a reply this version cannot read.`);
  }
  const { reply } = ending;
  if (reply.success) {
    return reply.value;
  }
  throw new Error(reply.error);
}

/**
 * One call to a connected agent that holds `parent`, run the way `_runFor`
 * runs a child process: a `runBatch` adopter with one child. Returns the
 * call's value, or the interrupts the other agent's run paused on, which
 * the call site halts on as it does for any callee. Throws the
 * one-sentence reason when the call fails.
 *
 * `store` is the run of the calling step, taken with `currentRun()`
 * before the caller's first `await`. Its stack is the slice `runBatch`
 * needs, and its last frame is the calling function's.
 */
export async function runRemote(
  store: Run,
  held: HeldConnection,
  call: RemoteCall,
): Promise<unknown> {
  const { ctx, stack } = store;
  const sessions = childSessions();
  if (sessions === null) {
    throw new Error(
      `A call to the agent at \`${held.address}\`, which granted this program a scope, cannot be run on this platform.`,
    );
  }
  const frame = stack.lastFrame();
  const batch = await runBatch<unknown>({
    run: store,
    ctx,
    parentStack: stack, // the local slice: the slice rule
    parentFrame: frame,
    checkpointLocation: store.callsite ?? {
      moduleId: "",
      scopeName: "_sendAgentCall",
      stepPath: "remote",
    },
    mode: "all",
    // One child, so nothing races for the globals. A handler that answers
    // the other agent's interrupt runs under the branch, and what it
    // writes to a global must be there when the call returns, as it is
    // for an interrupt of the program's own code.
    shareGlobals: true,
    children: [
      {
        key: REMOTE_BRANCH_KEY,
        invoke: (branchRun: Run, childStack: StateStack) =>
          runSegment({
            store,
            branchRun,
            frame,
            held,
            call,
            sessions,
            deps: {
              fetch: (input, init) => ctx.host.network.fetch(input, init),
              // A cancelled caller, a lost race and a time guard all abort
              // this, which drops the request.
              signal: ctx.getAbortSignal(childStack),
            },
          }),
      },
    ],
  });
  return batch.kind === "interrupts" ? batch.interrupts : batch.values[0];
}
