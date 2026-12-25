// The Chat message: one message from another agent to the program's
// `public node chat`. The offering side keeps each connection's
// conversation, and the caller sends only the new message, so a caller
// cannot change what was said before. See
// docs/dev/hosting/agent-connections.md.
import type { MessageJSON } from "smoltalk";
import type { Logger } from "../../logger.js";
import {
  CHAT_TOOL_NAME,
  chatRequestSchema,
  type CallReply,
  type ErrorReply,
  type WireTool,
} from "../../runtime/connections/messages.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import { isFailure, isSuccess } from "../../runtime/result.js";
import { firstThreadMessages } from "../../runtime/seedMessages.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import type { AgentProgram } from "./agentHandler.js";
import type { CallerParent, CallerParents } from "./callerPauses.js";
import { callerToolsFor } from "./callerToolPauses.js";
import type { CallerWait, PausedCalls } from "./pausedCalls.js";
import { servedCaller, type ConnectionStore, type StoredConnection } from "./connectionStore.js";
import {
  NOT_APPROVED,
  STILL_ANSWERING,
  badRequest,
  errorText,
  issuesOf,
  reply,
  type AgentReply,
} from "./replies.js";

const NO_CHAT: ErrorReply = { error: "This agent does not offer chat." };
const CHAT_FAILED = "The agent could not answer.";

/** How the chat endpoint is described when a caller asks for it as a tool.
 *  Fixed: the `chat` node's own parameters are the caller, which the
 *  server supplies, and the message. */
export const CHAT_AS_A_TOOL: WireTool = {
  name: CHAT_TOOL_NAME,
  description: "Send this agent a message and get its reply. It remembers the conversation.",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
    additionalProperties: false,
  },
  params: [{ name: "message", hasDefault: false, variadic: false }],
  destructive: false,
  idempotent: false,
};

export type ChatConfig = {
  program: AgentProgram;
  store: ConnectionStore;
  logger: Logger;
  /** The options every run gets: the serving policy. */
  invocation: InvocationOptions;
  /** Holds a turn that paused, and asks the host about it. */
  pausedCalls: PausedCalls;
  /** Makes the caller the parent of a turn, when its connection holds
   *  the scope. */
  parents: CallerParents;
};

export type Chat = {
  /** Answers one Chat message. */
  message: (connection: StoredConnection, body: unknown, wait: CallerWait) => Promise<AgentReply>;
  /** What a `chat` run that did not pause becomes on the wire. Saves the
   *  new conversation for a turn that finished. */
  finished: (
    connection: StoredConnection,
    outcome: ServedInvocationOutcome<unknown>,
  ) => Promise<CallReply>;
  /** Runs `work` as the connection's one Chat, or returns null when a
   *  Chat is already running on it. A paused turn that its caller's
   *  answer resumes goes through here too. */
  asOnlyChat: (connectionId: string, work: () => Promise<AgentReply>) => Promise<AgentReply> | null;
};

type NodeResult = { data?: unknown; messages?: unknown };

/** The conversation as it is saved: without system messages. Each turn's
 *  run adds its own system prompt, which can change from turn to turn, for
 *  example when it holds the time. Saved, every turn would add one more. */
export function withoutSystemMessages(messages: MessageJSON[]): MessageJSON[] {
  return messages.filter((message) => message.role !== "system");
}

export function createChat(config: ChatConfig): Chat {
  const { program, store, logger, invocation, pausedCalls } = config;
  // The connections with a Chat in progress. A Chat reads the saved
  // conversation, runs, and saves. Two that overlapped on one connection
  // would both read the same history, and the second save would erase the
  // first one's turn. A model can cause that by calling the chat tool twice
  // in one reply. No prototype: the keys are connection ids.
  const answering: Record<string, boolean> = Object.create(null);

  /** What a `chat` run that did not pause becomes on the wire. Saves the
   *  new conversation only for a turn that finished. */
  async function finished(
    connection: StoredConnection,
    outcome: ServedInvocationOutcome<unknown>,
  ): Promise<CallReply> {
    if (outcome.status === "threw") {
      logger.error(`chat node threw: ${String(outcome.error)}`);
      return { success: false, error: CHAT_FAILED };
    }
    const result = (outcome.value ?? {}) as NodeResult;
    if (isFailure(result.data)) {
      if (result.data.rejected) {
        logger.error(`chat was not approved: ${errorText(result.data.error)}`);
        return { success: false, error: NOT_APPROVED };
      }
      return { success: false, error: errorText(result.data.error) };
    }
    const conversation = firstThreadMessages(result.messages);
    if (conversation === null) {
      // Nothing to read back, so the saved conversation is left as it was.
      logger.error("chat node returned no thread to save");
    } else {
      await store.saveMessages(connection.id, withoutSystemMessages(conversation));
    }
    const value = isSuccess(result.data) ? result.data.value : result.data;
    return { success: true, value };
  }

  /** Runs the `chat` node on the saved conversation. A turn that pauses
   *  on an interrupt nobody settled waits for the owner. A turn that is
   *  not approved is dropped, and the saved conversation stays as it was. */
  async function turn(
    connection: StoredConnection,
    message: string,
    wait: CallerWait,
  ): Promise<AgentReply> {
    wait.onRunStarted?.();
    const first = await program.runNode(
      CHAT_TOOL_NAME,
      { caller: servedCaller(connection), message },
      // From this server's own store, never from the request.
      { ...invocation, messages: connection.messages },
    );
    return pausedCalls.settle(
      {
        ...wait,
        caller: connection.caller,
        call: { type: "chat" },
        finish: async (outcome) => reply(200, await finished(connection, outcome)),
        dropWhenRejected: true,
        callerTools: callerToolsFor(connection),
      },
      first,
    );
  }

  /** The same turn with its caller as parent. The reply is a stream. A
   *  pause is stored for the caller and ends the reply. A rejection
   *  resumes the turn, so the model is told and carries on, as it does
   *  anywhere else. */
  async function turnWithParent(args: {
    connection: StoredConnection;
    message: string;
    wait: CallerWait;
    parent: CallerParent;
  }): Promise<AgentReply> {
    const { connection, message, wait, parent } = args;
    wait.onRunStarted?.("stream");
    try {
      const first = await program.runNode(
        CHAT_TOOL_NAME,
        { caller: servedCaller(connection), message },
        { ...parent.invocation, messages: connection.messages },
      );
      return await pausedCalls.settle(
        {
          ...wait,
          caller: connection.caller,
          call: { type: "chat" },
          finish: async (outcome) =>
            parent.end({ type: "result", reply: await finished(connection, outcome) }),
          dropWhenRejected: false,
          invocation: parent.invocation,
          parentConnection: connection.id,
        },
        first,
      );
    } finally {
      parent.close();
    }
  }

  const asOnlyChat: Chat["asOnlyChat"] = (connectionId, work) => {
    if (answering[connectionId]) {
      return null;
    }
    answering[connectionId] = true;
    // The connection stays marked while a turn waits for the owner: the
    // turn has not finished, and its conversation is not saved yet.
    return work().finally(() => {
      delete answering[connectionId];
    });
  };

  async function message(
    connection: StoredConnection,
    body: unknown,
    wait: CallerWait,
  ): Promise<AgentReply> {
    if (!program.publicNodes.includes(CHAT_TOOL_NAME)) {
      return reply(404, NO_CHAT);
    }
    const parsed = chatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a chat request", issuesOf(parsed.error));
    }
    const text = parsed.data.message;
    const answered = asOnlyChat(connection.id, async () => {
      // A paused turn would resume from its checkpoint, which holds the
      // conversation as it was, and its save would erase this turn. So
      // this turn takes its place, and its answer finds nothing.
      await store.removePausedRuns(connection.id, "chat");
      const parent = config.parents(connection, wait);
      return parent === null
        ? turn(connection, text, wait)
        : turnWithParent({ connection, message: text, wait, parent });
    });
    return answered ?? reply(409, STILL_ANSWERING);
  }

  return { message, finished, asOnlyChat };
}
