// The calls another agent made that have paused on an interrupt nobody
// settled. The handler keeps each one while the host asks its owner, and
// resumes it with the host's answers. The caller's request stays open the
// whole time, and the caller is never sent the interrupts. See "Asking
// the owner" in docs/dev/hosting/agent-connections.md.
//
// A run whose caller is its parent is different: its pause is stored and
// ends the reply, and the caller answers it later (`callerPauses.ts`).
import type { Logger } from "../../logger.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import type { Caller } from "../../runtime/connections/messages.js";
import { callerLabel } from "./callerLabel.js";
import type { ServedCall } from "./connectionStore.js";
import { COULD_NOT_ANSWER, NOT_APPROVED, reply, type AgentReply } from "./replies.js";

/** What a host is told about a paused call. */
export type PausedCall = {
  caller: Caller;
  /** What was called. A tool is named, and chat has no name. `scopes` is
   *  the caller's request for a scope: approving its interrupt gives the
   *  caller the scope the interrupt's data names. */
  call: ServedCall;
  /** The array the paused run returned, unchanged. Give it back to
   *  `respondToInterrupts` with one response for each interrupt. */
  interrupts: Interrupt[];
  /** When the caller stops waiting, in milliseconds since the Unix epoch:
   *  the time its request arrived plus the wait limit. An answer after
   *  this runs nothing. */
  deadline: number;
};

/** Why a paused call ended with no answer. `callerLeft`: the caller closed
 *  its request. `deadline`: the wait limit passed. */
export type PausedCallEndReason = "callerLeft" | "deadline";

/** Called when a paused call ends with no answer, so a host can take down
 *  what it showed its owner. Not called for a call that was answered. */
export type OnPausedCallEnded = (
  call: PausedCall,
  reason: PausedCallEndReason,
) => void | Promise<void>;

/** Called when a run another agent started pauses. It decides nothing: the
 *  host shows the interrupts to someone and later calls
 *  `respondToInterrupts`. The handler does not wait for it. */
export type OnUnansweredInterrupts = (paused: PausedCall) => void | Promise<void>;

export type AnswerOutcome =
  /** The run finished, and the caller has its reply. */
  | { type: "finished" }
  /** The run paused again. The host has been told about the new interrupts. */
  | { type: "pausedAgain" }
  /** Nothing was run: the caller gave up, or these were answered already. */
  | { type: "nobodyWaiting" };

type NodeOutcome = ServedInvocationOutcome<unknown>;

/** What a reply that is a stream needs from its request. */
export type StreamOut = {
  /** Writes one line of the reply. */
  writeLine: (line: unknown) => void;
  /** How many bytes of the reply are written and not yet sent. */
  unsentBytes?: () => number;
  /** The request's `x-agency-callbacks` header, as it was sent. */
  callbacks?: string;
  /** The request's `x-agency-trace` header, as it was sent. */
  trace?: string;
};

/** How long a caller is waiting on its request. */
export type CallerWait = {
  /** Aborted when the caller's connection closes. */
  signal: AbortSignal | undefined;
  /** When the request arrived, from `Date.now()`. The caller's own limit
   *  started then, so the wait limit is counted from here and not from
   *  the pause. */
  receivedAt: number;
  /** Told when the run starts, so the listener can keep the reply alive.
   *  `"stream"` says the reply will be a stream of lines. */
  onRunStarted?: (reply?: "stream") => void;
  /** Present when the listener can send a reply as a stream of lines. */
  stream?: StreamOut;
};

/** One call from another agent, from its first run to its reply. */
export type OfferedRun = CallerWait & {
  caller: Caller;
  call: PausedCall["call"];
  /** What a run that did not pause becomes on the wire. */
  finish: (outcome: NodeOutcome) => AgentReply | Promise<AgentReply>;
  /** When true, a rejection ends the call here and the run is not
   *  resumed. A chat turn is dropped this way, as it was before the owner
   *  could be asked. A tool is resumed, so its own code sees the failure. */
  dropWhenRejected: boolean;
  /** What the caller is sent when nobody answered in time. Absent for a
   *  tool or a chat turn, which get the not-approved failure. */
  whenUnanswered?: AgentReply;
  /** The options the run was started with, which every resume of it is
   *  given again. Absent for a run started with the handler's own. */
  invocation?: InvocationOptions;
  /** Set when the run has its caller as parent: that caller's connection.
   *  A pause of such a run is stored for the caller to answer. The owner
   *  is not asked, and nothing waits in memory. */
  parentConnection?: string;
};

type WaitingCall = {
  run: OfferedRun;
  /** What the run returned. A resume starts from these. The array the
   *  host passes back is only used to find this entry. */
  interrupts: Interrupt[];
  answerCaller: (result: AgentReply) => void;
  /** When the handler stops waiting for an answer. */
  deadline: number;
  stopWaiting: () => void;
};

export type PausedCallsConfig = {
  hasInterrupts: (data: unknown) => boolean;
  /** Resumes a paused run with the options it was started with, or the
   *  serving policy alone for a run that has none of its own. */
  resume: (
    interrupts: Interrupt[],
    responses: InterruptResponse[],
    run: OfferedRun,
  ) => Promise<NodeOutcome>;
  /** Stores a pause of a run whose caller is its parent, and returns the
   *  reply that tells the caller. Required when any run has a
   *  `parentConnection`. */
  storeForCaller?: (run: OfferedRun, interrupts: Interrupt[]) => Promise<AgentReply>;
  onUnansweredInterrupts: OnUnansweredInterrupts | undefined;
  /** Told when a call the host was told about ends with no answer. */
  onPausedCallEnded?: OnPausedCallEnded;
  /** How long after its request arrived a paused call is kept. The caller
   *  stops waiting after this long, so a later answer has nobody to reach. */
  waitLimitMs: number;
  logger: Logger;
};

export type PausedCalls = {
  /** Runs one call to its reply, asking the host when it pauses. */
  settle: (run: OfferedRun, first: NodeOutcome) => Promise<AgentReply>;
  respondToInterrupts: (
    interrupts: Interrupt[],
    responses: InterruptResponse[],
  ) => Promise<AnswerOutcome>;
  /** Whether a caller is still waiting on these interrupts. */
  isWaiting: (interrupts: Interrupt[]) => boolean;
  /** Resumes a stored run with its caller's answers, to the reply for the
   *  request that brought them. */
  resumeForCaller: (
    run: OfferedRun,
    interrupts: Interrupt[],
    responses: InterruptResponse[],
  ) => Promise<AgentReply>;
};

const NOT_APPROVED_REPLY = reply(200, { success: false, error: NOT_APPROVED });

const rejections = (interrupts: Interrupt[]): InterruptResponse[] =>
  interrupts.map(() => ({ type: "reject" }));

function describe(run: OfferedRun): string {
  if (run.call.type === "tool") {
    return `tool ${run.call.name}`;
  }
  return run.call.type === "chat" ? "chat" : "scope request";
}

function isResponse(value: unknown): value is InterruptResponse {
  const type = (value as { type?: unknown } | null | undefined)?.type;
  return type === "approve" || type === "reject";
}

/** What is wrong with a host's answer to `count` interrupts, or null. */
function responsesProblem(count: number, responses: InterruptResponse[]): string | null {
  if (responses.length !== count) {
    return `${count} interrupts need ${count} responses, and ${responses.length} were given.`;
  }
  if (!responses.every(isResponse)) {
    return 'every response must be { type: "approve" } or { type: "reject" }.';
  }
  return null;
}

/** The reply for a run that ended after a resume. Its entry is gone by
 *  then, so a `finish` that throws must still become a reply: nothing else
 *  would answer the caller, and a chat connection would stay marked as
 *  answering. */
async function finished(
  run: OfferedRun,
  outcome: NodeOutcome,
  logger: Logger,
): Promise<AgentReply> {
  try {
    return await run.finish(outcome);
  } catch (error) {
    // A 200 with a failure, and not a 500: the listener may have sent the
    // status already, to keep a long reply alive.
    logger.error(`${describe(run)}: the reply could not be built: ${String(error)}`);
    return reply(200, COULD_NOT_ANSWER);
  }
}

/** Tells the host a call it was shown ended with no answer, and does not
 *  wait. A callback that fails is logged: the call is over either way. */
function tellEnded(args: {
  callback: OnPausedCallEnded | undefined;
  logger: Logger;
  paused: PausedCall;
  reason: PausedCallEndReason;
}): void {
  const { callback, logger, paused, reason } = args;
  if (!callback) {
    return;
  }
  const failed = (error: unknown) => logger.error(`onPausedCallEnded failed: ${String(error)}`);
  try {
    Promise.resolve(callback(paused, reason)).catch(failed);
  } catch (error) {
    failed(error);
  }
}

/** The interrupts a run paused on, or null for a run that ended. */
function interruptsOf(
  hasInterrupts: PausedCallsConfig["hasInterrupts"],
  outcome: NodeOutcome,
): Interrupt[] | null {
  if (outcome.status === "threw") {
    return null;
  }
  const data = (outcome.value as { data?: unknown } | undefined)?.data;
  return hasInterrupts(data) ? (data as Interrupt[]) : null;
}

/** A call that is answered now, with nothing waiting on it in memory. */
function notHeld(call: Omit<WaitingCall, "stopWaiting">): WaitingCall {
  return { ...call, stopWaiting: () => {} };
}

/** The reply for a pause the run's caller is to answer. The caller is the
 *  run's parent, so the owner is not told and nothing is held in memory.
 *  A pause that cannot be stored still answers the caller. */
async function storePauseForCaller(
  config: PausedCallsConfig,
  pause: { run: OfferedRun; interrupts: Interrupt[] },
): Promise<AgentReply> {
  const { logger } = config;
  const { run, interrupts } = pause;
  const effects = interrupts.map((each) => each.effect).join(", ");
  logger.info(`${describe(run)} paused on ${effects} for its caller ${callerLabel(run.caller)}`);
  try {
    if (!config.storeForCaller) {
      throw new Error("this handler stores no paused runs");
    }
    return await config.storeForCaller(run, interrupts);
  } catch (error) {
    logger.error(`${describe(run)}: its pause could not be stored: ${String(error)}`);
    return reply(200, COULD_NOT_ANSWER);
  }
}

export function createPausedCalls(config: PausedCallsConfig): PausedCalls {
  const { hasInterrupts, resume, onUnansweredInterrupts, onPausedCallEnded, waitLimitMs, logger } =
    config;
  // Keyed by the first interrupt's id. No prototype: the keys are ids.
  const waiting: Record<string, WaitingCall> = Object.create(null);

  const pausedOn = (outcome: NodeOutcome) => interruptsOf(hasInterrupts, outcome);

  const storedForCaller = (run: OfferedRun, interrupts: Interrupt[]) =>
    storePauseForCaller(config, { run, interrupts });

  /** Takes an entry out, so nothing else can answer it. */
  function take(id: string): WaitingCall | null {
    const entry = waiting[id] ?? null;
    if (entry !== null) {
      delete waiting[id];
      entry.stopWaiting();
    }
    return entry;
  }

  /** Keeps a paused call, and tells the host about it. Returns false, and
   *  keeps nothing, when the caller has already left or its wait limit has
   *  passed: the signal's listener would never fire, and the host would be
   *  asked about a call nobody is waiting for. */
  function hold(
    run: OfferedRun,
    interrupts: Interrupt[],
    answerCaller: (result: AgentReply) => void,
    deadline: number,
  ): boolean {
    if (run.signal?.aborted || Date.now() >= deadline) {
      logger.info(`${describe(run)} paused after ${callerLabel(run.caller)} stopped waiting`);
      answerCaller(run.whenUnanswered ?? NOT_APPROVED_REPLY);
      return false;
    }
    const id = interrupts[0].interruptId;
    const paused: PausedCall = { caller: run.caller, call: run.call, interrupts, deadline };
    const giveUp = () => {
      if (take(id) !== null) {
        const reason: PausedCallEndReason = run.signal?.aborted ? "callerLeft" : "deadline";
        logger.info(`${describe(run)}: nobody answered in time for ${callerLabel(run.caller)}`);
        answerCaller(run.whenUnanswered ?? NOT_APPROVED_REPLY);
        tellEnded({ callback: onPausedCallEnded, logger, paused, reason });
      }
    };
    const timer = setTimeout(giveUp, deadline - Date.now());
    run.signal?.addEventListener("abort", giveUp, { once: true });
    waiting[id] = {
      run,
      interrupts,
      answerCaller,
      deadline,
      stopWaiting: () => {
        clearTimeout(timer);
        run.signal?.removeEventListener("abort", giveUp);
      },
    };
    tellHost(id, paused);
    return true;
  }

  /** Calls the host's callback and does not wait for it. A host whose
   *  callback answers one paused call at a time would otherwise wait on
   *  itself when a run pauses twice. A callback that fails is treated as
   *  no callback: the interrupts are rejected. */
  function tellHost(id: string, paused: PausedCall): void {
    const callback = onUnansweredInterrupts;
    if (!callback) {
      return;
    }
    const failed = (error: unknown) => {
      logger.error(`onUnansweredInterrupts failed: ${String(error)}`);
      const entry = take(id);
      if (entry !== null) {
        void answer(entry, rejections(entry.interrupts));
      }
    };
    try {
      Promise.resolve(callback(paused)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /** Answers a call that was taken out of `waiting`, and either replies to
   *  the caller or holds the call again. */
  async function answer(
    entry: WaitingCall,
    responses: InterruptResponse[],
  ): Promise<AnswerOutcome> {
    const { run, interrupts, answerCaller, deadline } = entry;
    const rejected = responses.some((response) => response.type === "reject");
    if (rejected && run.dropWhenRejected) {
      logger.info(`${describe(run)} was not approved for ${callerLabel(run.caller)}`);
      answerCaller(NOT_APPROVED_REPLY);
      return { type: "finished" };
    }
    let outcome: NodeOutcome;
    try {
      outcome = await resume(interrupts, responses, run);
    } catch (error) {
      outcome = { status: "threw", error } as NodeOutcome;
    }
    const again = pausedOn(outcome);
    if (again !== null && run.parentConnection !== undefined) {
      answerCaller(await storedForCaller(run, again));
      return { type: "finished" };
    }
    if (again !== null && onUnansweredInterrupts) {
      const held = hold(run, again, answerCaller, deadline);
      return { type: held ? "pausedAgain" : "nobodyWaiting" };
    }
    if (again !== null) {
      return answer({ ...entry, interrupts: again }, rejections(again));
    }
    answerCaller(await finished(run, outcome, logger));
    return { type: "finished" };
  }

  async function settle(run: OfferedRun, first: NodeOutcome): Promise<AgentReply> {
    const interrupts = pausedOn(first);
    if (interrupts === null) {
      return run.finish(first);
    }
    if (run.parentConnection !== undefined) {
      return storedForCaller(run, interrupts);
    }
    // The effect's name goes to the log and never to the caller.
    const effects = interrupts.map((each) => each.effect).join(", ");
    return new Promise<AgentReply>((answerCaller) => {
      const deadline = run.receivedAt + waitLimitMs;
      if (onUnansweredInterrupts) {
        logger.info(`${describe(run)} paused on ${effects} for ${callerLabel(run.caller)}`);
        hold(run, interrupts, answerCaller, deadline);
        return;
      }
      logger.error(`${describe(run)} raised an interrupt nobody answered: ${effects}`);
      void answer(notHeld({ run, interrupts, answerCaller, deadline }), rejections(interrupts));
    });
  }

  async function respondToInterrupts(
    interrupts: Interrupt[],
    responses: InterruptResponse[],
  ): Promise<AnswerOutcome> {
    const id = interrupts[0]?.interruptId;
    const held = id === undefined ? undefined : waiting[id];
    if (!held) {
      return { type: "nobodyWaiting" };
    }
    // Checked before the entry is taken: an answer that cannot be used
    // must leave the call waiting for one that can.
    const problem = responsesProblem(held.interrupts.length, responses);
    if (problem !== null) {
      throw new Error(`respondToInterrupts: ${problem}`);
    }
    const entry = take(id) as WaitingCall;
    return answer(entry, responses);
  }

  function isWaiting(interrupts: Interrupt[]): boolean {
    const id = interrupts[0]?.interruptId;
    return id !== undefined && id in waiting;
  }

  const resumeForCaller: PausedCalls["resumeForCaller"] = (run, interrupts, responses) =>
    new Promise<AgentReply>((answerCaller) => {
      // No deadline: the run was on disk until now.
      void answer(notHeld({ run, interrupts, answerCaller, deadline: Infinity }), responses);
    });

  return { settle, respondToInterrupts, isWaiting, resumeForCaller };
}
