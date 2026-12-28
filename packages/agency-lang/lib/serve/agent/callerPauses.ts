// A served run whose caller is its parent: the options such a run is
// given, where its pause is kept, and how the caller's answers resume it.
// A pause is written to disk beside the connection and ends the reply.
// Nothing waits in memory and there is no deadline, so the answer can
// come the next day and after this server has restarted. See "A caller as
// the parent" in docs/dev/hosting/agent-connections.md.
import { nanoid } from "nanoid";
import type { Logger } from "../../logger.js";
import {
  SERVED_RUN_OWN_CHARS,
  UPDATED_WHILE_WAITING,
  answersRequestSchema,
  serializedInterruptSchema,
  servedRunId,
  type CallReply,
  type InterruptedLine,
  type ResultLine,
  type WireHeldAnswer,
  type WireSerializedInterrupt,
} from "../../runtime/connections/messages.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import { fitsALine, streamEnd, type CallerChannels } from "./callerChannel.js";
import { callerLabel } from "./callerLabel.js";
import type { ConnectionStore, ServedCall, StoredConnection } from "./connectionStore.js";
import type { CallerWait, OfferedRun, PausedCalls } from "./pausedCalls.js";
import {
  NOT_WAITING,
  STILL_ANSWERING,
  badRequest,
  issuesOf,
  reply,
  type AgentReply,
} from "./replies.js";
import { holdsScope } from "./scopes.js";

type NodeOutcome = ServedInvocationOutcome<unknown>;

/** What one served run needs to have its caller as its parent. */
export type CallerParent = {
  /** The caller's connection. */
  connectionId: string;
  /** The run's options: the handler's own, and the parent, the request's
   *  signal, and a run id that starts with the caller's trace id when it
   *  sent one. A resume is given them again. */
  invocation: InvocationOptions;
  /** The reply that ends the stream with this line. */
  end: (line: ResultLine | InterruptedLine) => AgentReply;
  /** Call when the request is over. */
  close: () => void;
};

/** The parent for a run this request starts, or null when the run has
 *  none: the connection does not hold the scope, or the listener cannot
 *  send a stream. A run with none behaves as it did before scopes. */
export type CallerParents = (connection: StoredConnection, wait: CallerWait) => CallerParent | null;

export type CallerParentsConfig = {
  channels: CallerChannels;
  /** The options every run gets: the serving policy. */
  invocation: InvocationOptions;
};

/** The callback names in an `x-agency-callbacks` header, or undefined for
 *  a request with no such header, which is sent every callback but
 *  `onLog`. */
function namedCallbacks(header: string | undefined): string[] | undefined {
  if (header === undefined) {
    return undefined;
  }
  return header
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

export function createCallerParents(config: CallerParentsConfig): CallerParents {
  return (connection, wait) => {
    const { stream } = wait;
    if (stream === undefined || !holdsScope(connection, "parent")) {
      return null;
    }
    const channel = config.channels.forRun({
      connectionId: connection.id,
      writeLine: stream.writeLine,
      unsentBytes: stream.unsentBytes,
      signal: wait.signal,
      callbacks: namedCallbacks(stream.callbacks),
    });
    const invocation: InvocationOptions = {
      ...config.invocation,
      parent: channel.parent,
      // The caller dropping its request stops the run, as a parent
      // process that goes away stops its child.
      signal: channel.signal,
    };
    // The run's id starts with the caller's trace id, so a reader finds
    // both sides from that one id. It is never the caller's id itself:
    // see `servedRunId`. Only a caller that holds the scope gets here, so
    // no other caller can name a trace. A resume keeps the id the run was
    // started with, and ignores this one.
    const runId =
      stream.trace === undefined ? null : servedRunId(stream.trace, nanoid(SERVED_RUN_OWN_CHARS));
    if (runId !== null) {
      invocation.traceId = runId;
    }
    return { connectionId: connection.id, invocation, end: channel.end, close: channel.close };
  };
}

/** The interrupts as a caller is sent them: the fields
 *  `serializedInterruptSchema` names and no others. The checkpoint holds
 *  this agent's conversation, and it stays here. `from` keeps its names. */
export function withoutCheckpoints(interrupts: Interrupt[]): WireSerializedInterrupt[] {
  return interrupts.map((interrupt) => serializedInterruptSchema.parse(interrupt));
}

/** Makes the function `pausedCalls` stores a caller's pause with: it
 *  writes the run to the connection's folder and returns the `interrupted`
 *  line that ends the reply. A line too large to send stores nothing. */
export function keepForCaller(
  store: ConnectionStore,
  logger: Logger,
): (run: OfferedRun, interrupts: Interrupt[]) => Promise<AgentReply> {
  return async (run, interrupts) => {
    if (run.parentConnection === undefined) {
      throw new Error("a run with no parent has no caller to keep its pause for");
    }
    const line: InterruptedLine = {
      type: "interrupted",
      interrupts: withoutCheckpoints(interrupts),
    };
    if (!fitsALine(line)) {
      // The caller could never be told the ids, so it could never answer.
      logger.error(`a pause for ${callerLabel(run.caller)} was too large to send, and dropped`);
      return streamEnd(line);
    }
    await store.savePausedRun(run.parentConnection, {
      id: interrupts[0].interruptId,
      call: run.call,
      interrupts,
      pausedAt: Date.now(),
    });
    return streamEnd(line);
  };
}

export type CallerAnswersConfig = {
  store: ConnectionStore;
  pausedCalls: PausedCalls;
  parents: CallerParents;
  /** What a finished run of `call` becomes on the wire, as it would have
   *  for the request that started it. */
  replyFor: (finished: {
    call: ServedCall;
    connection: StoredConnection;
    outcome: NodeOutcome;
  }) => CallReply | Promise<CallReply>;
  /** Runs `work` as the connection's one Chat, or returns null when a
   *  Chat is already running on it. */
  asOnlyChat: (connectionId: string, work: () => Promise<AgentReply>) => Promise<AgentReply> | null;
  logger: Logger;
};

export type CallerAnswers = (
  connection: StoredConnection,
  body: unknown,
  wait: CallerWait,
) => Promise<AgentReply>;

/** What is wrong with a caller's answers to a paused run, or null. They
 *  must name every one of its interrupts exactly once. */
function answersProblem(interrupts: Interrupt[], answers: WireHeldAnswer[]): string | null {
  const sent = answers.map((answer) => answer.interruptId);
  const each = interrupts.every(
    (interrupt) => sent.filter((id) => id === interrupt.interruptId).length === 1,
  );
  if (each && sent.length === interrupts.length) {
    return null;
  }
  return `the run waits on ${interrupts.length} interrupts, and each needs exactly one answer`;
}

const UPDATED_ERRORS = ["CheckpointCodeChangedError", "CheckpointFormatError"];

/** A resume fails this way when the program was compiled again, or Agency was
 *  upgraded, after the run paused. Told by name: the compiled program has its
 *  own copy of the runtime's error classes. */
function updatedSincePause(outcome: NodeOutcome): boolean {
  if (outcome.status !== "threw") {
    return false;
  }
  const name = (outcome.error as { name?: unknown } | null)?.name;
  return UPDATED_ERRORS.some((known) => known === name);
}

/** `POST /answers`: a caller answers a paused run it is the parent of. */
export function createCallerAnswers(config: CallerAnswersConfig): CallerAnswers {
  const { store, pausedCalls, parents, logger } = config;

  /** The stored run any of these answers names, left in the store. */
  async function named(connectionId: string, answers: WireHeldAnswer[]) {
    for (const answer of answers) {
      const stored = await store.readPausedRun(connectionId, answer.interruptId);
      if (stored !== null) {
        return stored;
      }
    }
    return null;
  }

  async function resume(args: {
    connection: StoredConnection;
    id: string;
    answers: WireHeldAnswer[];
    wait: CallerWait;
    parent: CallerParent;
  }): Promise<AgentReply> {
    const { connection, answers, wait, parent } = args;
    // Taken out before the resume, so a second answer finds nothing.
    const taken = await store.takePausedRun(connection.id, args.id);
    if (taken === null) {
      return reply(404, NOT_WAITING);
    }
    const responses = taken.interrupts.map(
      (interrupt) =>
        answers.find((answer) => answer.interruptId === interrupt.interruptId)
          ?.response as InterruptResponse,
    );
    wait.onRunStarted?.("stream");
    const finish = async (outcome: NodeOutcome): Promise<AgentReply> => {
      if (updatedSincePause(outcome)) {
        logger.error(
          `a paused run of ${callerLabel(connection.caller)} cannot resume: its code changed`,
        );
        return parent.end({
          type: "result",
          reply: { success: false, error: UPDATED_WHILE_WAITING },
        });
      }
      const result = await config.replyFor({ call: taken.call, connection, outcome });
      return parent.end({ type: "result", reply: result });
    };
    return pausedCalls.resumeForCaller(
      {
        ...wait,
        caller: connection.caller,
        call: taken.call,
        finish,
        // The run's own code sees a rejection, for a tool and for chat.
        dropWhenRejected: false,
        invocation: parent.invocation,
        parentConnection: connection.id,
      },
      taken.interrupts,
      responses,
    );
  }

  return async (connection, body, wait) => {
    const parsed = answersRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not an answers request", issuesOf(parsed.error));
    }
    const { answers } = parsed.data;
    // Read before it is taken: answers that cannot be used must leave
    // the run stored for ones that can.
    const stored = await named(connection.id, answers);
    // A run that waits on its caller's tools is answered on a route of
    // its own, with results and never with approvals.
    if (stored === null || stored.callerTools !== undefined) {
      return reply(404, NOT_WAITING);
    }
    const problem = answersProblem(stored.interrupts, answers);
    if (problem !== null) {
      return badRequest("Not valid answers", problem);
    }
    const parent = parents(connection, wait);
    if (parent === null) {
      logger.error(`${callerLabel(connection.caller)} sent answers, and is no run's parent`);
      return reply(404, NOT_WAITING);
    }
    const work = async () => {
      try {
        return await resume({ connection, id: stored.id, answers, wait, parent });
      } finally {
        parent.close();
      }
    };
    if (stored.call.type !== "chat") {
      return work();
    }
    // A chat turn reads the conversation and saves it, so it is the
    // connection's one Chat while it runs.
    const answered = config.asOnlyChat(connection.id, work);
    if (answered === null) {
      parent.close();
      return reply(409, STILL_ANSWERING);
    }
    return answered;
  };
}
