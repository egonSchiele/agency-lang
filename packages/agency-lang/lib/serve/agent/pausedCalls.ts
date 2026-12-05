// The calls another agent made that have paused on an interrupt nobody
// settled. The handler keeps each one while the host asks its owner, and
// resumes it with the host's answers. The caller's request stays open the
// whole time, and the caller is never sent the interrupts. See "Asking
// the owner" in docs/dev/hosting/agent-connections.md.
import type { Logger } from "../../logger.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import type { Caller } from "../../runtime/connections/messages.js";
import { NOT_APPROVED, reply, type AgentReply } from "./replies.js";

/** What a host is told about a paused call. */
export type PausedCall = {
  caller: Caller;
  /** What was called. A tool is named, and chat has no name. */
  call: { type: "tool"; name: string } | { type: "chat" };
  /** The array the paused run returned, unchanged. Give it back to
   *  `respondToInterrupts` with one response for each interrupt. */
  interrupts: Interrupt[];
};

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

/** One call from another agent, from its first run to its reply. */
export type OfferedRun = {
  caller: Caller;
  call: PausedCall["call"];
  /** Aborted when the caller's connection closes. */
  signal: AbortSignal | undefined;
  /** What a run that did not pause becomes on the wire. */
  finish: (outcome: NodeOutcome) => AgentReply | Promise<AgentReply>;
  /** When true, a rejection ends the call here and the run is not
   *  resumed. A chat turn is dropped this way, as it was before the owner
   *  could be asked. A tool is resumed, so its own code sees the failure. */
  dropWhenRejected: boolean;
};

type WaitingCall = {
  run: OfferedRun;
  /** The handler's own copy. A resume starts from these, never from what
   *  the host passed back. */
  interrupts: Interrupt[];
  answerCaller: (result: AgentReply) => void;
  /** When the handler stops waiting for an answer. */
  deadline: number;
  stopWaiting: () => void;
};

export type PausedCallsConfig = {
  hasInterrupts: (data: unknown) => boolean;
  /** Resumes a paused run under the serving policy. */
  resume: (interrupts: Interrupt[], responses: InterruptResponse[]) => Promise<NodeOutcome>;
  onUnansweredInterrupts: OnUnansweredInterrupts | undefined;
  /** How long a paused call is kept. The caller stops waiting after this
   *  long, so an entry older than this has nobody to answer. */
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
};

const NOT_APPROVED_REPLY = reply(200, { success: false, error: NOT_APPROVED });

const rejections = (interrupts: Interrupt[]): InterruptResponse[] =>
  interrupts.map(() => ({ type: "reject" }));

export function createPausedCalls(config: PausedCallsConfig): PausedCalls {
  const { hasInterrupts, resume, onUnansweredInterrupts, waitLimitMs, logger } = config;
  // Keyed by the first interrupt's id. No prototype: the keys are ids.
  const waiting: Record<string, WaitingCall> = Object.create(null);

  function pausedOn(outcome: NodeOutcome): Interrupt[] | null {
    if (outcome.status === "threw") {
      return null;
    }
    const data = (outcome.value as { data?: unknown } | undefined)?.data;
    return hasInterrupts(data) ? (data as Interrupt[]) : null;
  }

  function describe(run: OfferedRun): string {
    return run.call.type === "chat" ? "chat" : `tool ${run.call.name}`;
  }

  /** Takes an entry out, so nothing else can answer it. */
  function take(id: string): WaitingCall | null {
    const entry = waiting[id] ?? null;
    if (entry !== null) {
      delete waiting[id];
      entry.stopWaiting();
    }
    return entry;
  }

  /** Keeps a paused call, and tells the host about it. */
  function hold(
    run: OfferedRun,
    interrupts: Interrupt[],
    answerCaller: (result: AgentReply) => void,
    deadline: number,
  ): void {
    const id = interrupts[0].interruptId;
    const giveUp = () => {
      if (take(id) !== null) {
        logger.info(`${describe(run)}: nobody answered in time for ${run.caller.name}`);
        answerCaller(NOT_APPROVED_REPLY);
      }
    };
    const timer = setTimeout(giveUp, Math.max(0, deadline - Date.now()));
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
    tellHost(id, { caller: run.caller, call: run.call, interrupts });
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
      logger.info(`${describe(run)} was not approved for ${run.caller.name}`);
      answerCaller(NOT_APPROVED_REPLY);
      return { type: "finished" };
    }
    let outcome: NodeOutcome;
    try {
      outcome = await resume(interrupts, responses);
    } catch (error) {
      outcome = { status: "threw", error } as NodeOutcome;
    }
    const again = pausedOn(outcome);
    if (again !== null && onUnansweredInterrupts) {
      hold(run, again, answerCaller, deadline);
      return { type: "pausedAgain" };
    }
    if (again !== null) {
      return answer({ ...entry, interrupts: again }, rejections(again));
    }
    answerCaller(await run.finish(outcome));
    return { type: "finished" };
  }

  async function settle(run: OfferedRun, first: NodeOutcome): Promise<AgentReply> {
    const interrupts = pausedOn(first);
    if (interrupts === null) {
      return run.finish(first);
    }
    // The effect's name goes to the log and never to the caller.
    const effects = interrupts.map((each) => each.effect).join(", ");
    return new Promise<AgentReply>((answerCaller) => {
      const deadline = Date.now() + waitLimitMs;
      if (onUnansweredInterrupts) {
        logger.info(`${describe(run)} paused on ${effects} for ${run.caller.name}`);
        hold(run, interrupts, answerCaller, deadline);
        return;
      }
      logger.error(`${describe(run)} raised an interrupt nobody answered: ${effects}`);
      const entry: WaitingCall = {
        run,
        interrupts,
        answerCaller,
        deadline,
        stopWaiting: () => {},
      };
      void answer(entry, rejections(interrupts));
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
    // Checked before the entry is taken: a wrong count must leave the call
    // waiting for a right answer.
    if (responses.length !== held.interrupts.length) {
      throw new Error(
        `respondToInterrupts: ${held.interrupts.length} interrupts need ${held.interrupts.length} responses, and ${responses.length} were given.`,
      );
    }
    const entry = take(id) as WaitingCall;
    return answer(entry, responses);
  }

  function isWaiting(interrupts: Interrupt[]): boolean {
    const id = interrupts[0]?.interruptId;
    return id !== undefined && id in waiting;
  }

  return { settle, respondToInterrupts, isWaiting };
}
