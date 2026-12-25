// A served run that asks its caller to run a tool the caller lends. The
// program raises `std::callerTool`, nobody answers it, and the run
// pauses. This file sorts the pause into what the caller is asked and
// what the owner is asked, stores it beside the connection, and resumes
// it when the caller posts the tools' results. See "Caller tools" in
// docs/dev/hosting/agent-connections.md.
import { nanoid } from "nanoid";
import type { Logger } from "../../logger.js";
import {
  CALLER_TOOL_BATCH_MAX,
  CALLER_TOOL_CALL_MAX,
  CALLER_TOOL_EFFECT,
  callerToolAnswersRequestSchema,
  callerToolsRequestSchema,
  type CallReply,
  type CallerToolRequest,
  type CallerToolResult,
  type CallerToolsReply,
} from "../../runtime/connections/messages.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import { callerLabel } from "./callerLabel.js";
import type {
  CallerToolsPause,
  ConnectionStore,
  ServedCall,
  StoredConnection,
} from "./connectionStore.js";
import type { CallerToolsPauseToKeep, CallerWait, OfferedRun, PausedCalls } from "./pausedCalls.js";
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

/** What a run that may ask its caller for tools carries. */
export type CallerToolsOfRun = {
  /** The caller's connection, where a pause is stored. */
  connectionId: string;
  /** The call's id. Every reply that asks, and every answer, names it. */
  call: string;
  /** The names of the tools the caller registered. */
  names: string[];
  /** How many requests the call has made so far. */
  asked: number;
};

/** What a new call of `connection` carries, or undefined when the
 *  connection lends no tools. */
export function callerToolsFor(connection: StoredConnection): CallerToolsOfRun | undefined {
  if (connection.callerTools.length === 0) {
    return undefined;
  }
  return {
    connectionId: connection.id,
    call: nanoid(),
    names: connection.callerTools.map((tool) => tool.name),
    asked: 0,
  };
}

/** A paused run's interrupts, sorted by who answers each. */
export type SortedPause = {
  /** What the caller is asked to run. */
  requests: CallerToolRequest[];
  /** Answers given here, by interrupt id: a request that cannot be sent
   *  is answered with a failure. */
  settled: Record<string, InterruptResponse>;
  /** The interrupts the owner is asked about, as before caller tools. */
  others: Interrupt[];
};

/** The answer to a request that was not sent to the caller. It is an
 *  approval, because the program asked for a value: the value says the
 *  tool failed. A rejection would also drop a chat turn. */
function refused(error: string): InterruptResponse {
  const result: CallerToolResult = { ok: false, error, rejected: false };
  return { type: "approve", value: result };
}

/** The tool and arguments a `std::callerTool` raise names, or null when
 *  its data is not what the proxy in std::connect raises. */
function requestIn(data: unknown): Pick<CallerToolRequest, "tool" | "args"> | null {
  const { tool, args } = (data ?? {}) as { tool?: unknown; args?: unknown };
  const isRecord = typeof args === "object" && args !== null && !Array.isArray(args);
  if (typeof tool !== "string" || !isRecord) {
    return null;
  }
  return { tool, args: args as Record<string, unknown> };
}

/**
 * Sorts a paused run's interrupts, or returns null when none of them asks
 * the caller for a tool, which is every pause of a run with no caller
 * tools.
 *
 * An interrupt asks the caller when its effect is `std::callerTool` and
 * this program's own code raised it. Two marks say it did not:
 *
 * - `from`: another agent raised it, or an agent a child process called.
 * - `fromChildProcess`: a child process this program started handed it
 *   back. A child's own raise has no `from`, so this mark is the only
 *   thing that tells it from the program's own.
 *
 * Sent on, either would let that program run the caller's tools, and the
 * caller lent them to this one only. Both go to the owner, like any other
 * interrupt.
 */
export function sortPause(
  callerTools: CallerToolsOfRun | undefined,
  interrupts: Interrupt[],
): SortedPause | null {
  const asks = (interrupt: Interrupt) =>
    interrupt.effect === CALLER_TOOL_EFFECT &&
    interrupt.from === undefined &&
    interrupt.fromChildProcess !== true;
  if (callerTools === undefined || !interrupts.some(asks)) {
    return null;
  }
  const sorted: SortedPause = { requests: [], settled: {}, others: [] };
  for (const interrupt of interrupts) {
    if (!asks(interrupt)) {
      sorted.others.push(interrupt);
      continue;
    }
    const id = interrupt.interruptId;
    const request = requestIn(interrupt.data);
    if (request === null || !callerTools.names.includes(request.tool)) {
      sorted.settled[id] = refused("The caller lends no tool by that name.");
    } else if (sorted.requests.length >= CALLER_TOOL_BATCH_MAX) {
      sorted.settled[id] = refused(
        `A caller is asked for at most ${CALLER_TOOL_BATCH_MAX} tools at once.`,
      );
    } else if (callerTools.asked + sorted.requests.length >= CALLER_TOOL_CALL_MAX) {
      sorted.settled[id] = refused(
        `One call asks its caller for at most ${CALLER_TOOL_CALL_MAX} tools.`,
      );
    } else {
      sorted.requests.push({ id, ...request });
    }
  }
  return sorted;
}

/** The responses for a resume, in the order of the run's interrupts.
 *  Null when one has no answer. */
export function responsesInOrder(
  interrupts: Interrupt[],
  answers: Record<string, InterruptResponse>,
): InterruptResponse[] | null {
  const responses = interrupts.map((interrupt) =>
    Object.hasOwn(answers, interrupt.interruptId) ? answers[interrupt.interruptId] : null,
  );
  return responses.every((response) => response !== null)
    ? (responses as InterruptResponse[])
    : null;
}

/** Makes the function `pausedCalls` stores such a pause with: it writes
 *  the run to the connection's folder and returns the reply that asks the
 *  caller. */
export function keepForCallerTools(
  store: ConnectionStore,
  now: () => number,
): (run: OfferedRun, pause: CallerToolsPauseToKeep) => Promise<AgentReply> {
  return async (run, pause) => {
    const callerTools = run.callerTools;
    if (callerTools === undefined) {
      throw new Error("a run with no caller tools has no request to keep a pause for");
    }
    const { interrupts, requests, settled } = pause;
    const asked = callerTools.asked + requests.length;
    await store.savePausedRun(callerTools.connectionId, {
      id: requests[0].id,
      call: run.call,
      interrupts,
      pausedAt: now(),
      callerTools: {
        call: callerTools.call,
        requests: requests.map((request) => request.id),
        settled,
        asked,
      },
    });
    const body: CallerToolsReply = { callerTools: { call: callerTools.call, requests } };
    return reply(200, body);
  };
}

export type CallerToolRoutesConfig = {
  store: ConnectionStore;
  pausedCalls: PausedCalls;
  /** What a finished run of `call` becomes on the wire. */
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

export type CallerToolRoute = "callerTools" | "callerToolAnswers";

export type CallerToolRoutes = (
  route: CallerToolRoute,
  connection: StoredConnection,
  body: unknown,
  wait: CallerWait,
) => Promise<AgentReply>;

const ALREADY_REGISTERED = { error: "This connection has already registered its caller tools." };
const NOT_WITH_PARENT = {
  error: "This agent takes no caller tools on a connection that holds the parent scope.",
};

/** What is wrong with the names of the tools a caller registers, or null. */
function namesProblem(names: string[]): string | null {
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  return twice === undefined ? null : `two tools are named ${twice}`;
}

/** What is wrong with a caller's answers to a pause, or null. They must
 *  name every waiting request exactly once, and nothing else. */
function answersProblem(pause: CallerToolsPause, ids: string[]): string | null {
  const each = pause.requests.every((id) => ids.filter((sent) => sent === id).length === 1);
  if (each && ids.length === pause.requests.length) {
    return null;
  }
  return `the call waits on ${pause.requests.length} tools, and each needs exactly one answer`;
}

export function createCallerToolRoutes(config: CallerToolRoutesConfig): CallerToolRoutes {
  const { store, pausedCalls, logger } = config;

  /** `POST /caller-tools`: the caller says which tools it lends. */
  async function register(connection: StoredConnection, body: unknown): Promise<AgentReply> {
    const parsed = callerToolsRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a caller tools request", issuesOf(parsed.error));
    }
    const { tools } = parsed.data;
    const problem = namesProblem(tools.map((tool) => tool.name));
    if (problem !== null) {
      return badRequest("Not valid caller tools", problem);
    }
    // A caller that is the parent of its runs answers their interrupts.
    // The two are kept apart until a pause can hold both kinds.
    if (holdsScope(connection, "parent")) {
      return reply(409, NOT_WITH_PARENT);
    }
    const saved = await store.saveCallerTools(connection.id, tools);
    if (saved === "saved") {
      return reply(204, null);
    }
    return reply(409, saved === "holdsScope" ? NOT_WITH_PARENT : ALREADY_REGISTERED);
  }

  /** The stored pause any of these ids names, left in the store. */
  async function named(connectionId: string, ids: string[]) {
    for (const id of ids) {
      const stored = await store.readPausedRun(connectionId, id);
      if (stored !== null) {
        return stored;
      }
    }
    return null;
  }

  /** `POST /caller-tool-answers`: the results of the tools a reply asked
   *  for. Resumes the run once, to its next reply. */
  async function answers(
    connection: StoredConnection,
    body: unknown,
    wait: CallerWait,
  ): Promise<AgentReply> {
    const parsed = callerToolAnswersRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a caller tool answers request", issuesOf(parsed.error));
    }
    const sent = parsed.data;
    const ids = sent.answers.map((answer) => answer.id);
    // Read before it is taken: answers that cannot be used must leave the
    // run stored for ones that can.
    const stored = await named(connection.id, ids);
    const pause = stored?.callerTools;
    if (stored === null || pause === undefined || pause.call !== sent.call) {
      return reply(404, NOT_WAITING);
    }
    const problem = answersProblem(pause, ids);
    if (problem !== null) {
      return badRequest("Not valid answers", problem);
    }
    const work = async (): Promise<AgentReply> => {
      // Taken out before the resume, so a second answer finds nothing.
      const taken = await store.takePausedRun(connection.id, stored.id);
      if (taken === null) {
        return reply(404, NOT_WAITING);
      }
      const given: Record<string, InterruptResponse> = { ...pause.settled };
      for (const answer of sent.answers) {
        given[answer.id] = { type: "approve", value: answer.result };
      }
      const responses = responsesInOrder(taken.interrupts, given);
      if (responses === null) {
        logger.error(
          `a paused call of ${callerLabel(connection.caller)} had an unanswered interrupt`,
        );
        return reply(404, NOT_WAITING);
      }
      wait.onRunStarted?.();
      const { call } = taken;
      return pausedCalls.resumeForCaller(
        {
          ...wait,
          caller: connection.caller,
          call,
          finish: async (outcome) =>
            reply(200, await config.replyFor({ call, connection, outcome })),
          // As the call began: an owner's rejection drops a chat turn.
          dropWhenRejected: call.type === "chat",
          callerTools: {
            connectionId: connection.id,
            call: pause.call,
            names: connection.callerTools.map((tool) => tool.name),
            asked: pause.asked,
          },
        },
        taken.interrupts,
        responses,
      );
    };
    if (stored.call.type !== "chat") {
      return work();
    }
    // A chat turn reads the conversation and saves it, so it is the
    // connection's one Chat while it runs.
    return config.asOnlyChat(connection.id, work) ?? reply(409, STILL_ANSWERING);
  }

  return (route, connection, body, wait) =>
    route === "callerTools" ? register(connection, body) : answers(connection, body, wait);
}
