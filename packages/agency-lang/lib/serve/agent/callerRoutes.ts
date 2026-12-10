// The three routes a caller uses to be the parent of the runs it starts:
// it asks for the scope, sends its handler chain's outcome for an
// interrupt a run asked it about, and answers a run that paused. See
// "A caller as the parent" in docs/dev/hosting/agent-connections.md.
import type { Logger } from "../../logger.js";
import { decisionRequestSchema } from "../../runtime/connections/messages.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { AgentProgram } from "./agentHandler.js";
import type { CallerChannels } from "./callerChannel.js";
import { callerLabel } from "./callerLabel.js";
import {
  createCallerAnswers,
  type CallerAnswersConfig,
  type CallerParents,
} from "./callerPauses.js";
import type { ConnectionStore, StoredConnection } from "./connectionStore.js";
import type { CallerWait, PausedCalls } from "./pausedCalls.js";
import { NOT_WAITING, badRequest, issuesOf, reply, type AgentReply } from "./replies.js";
import { createScopeRequests, holdsScope } from "./scopes.js";

export type CallerRoute = "scopes" | "decisions" | "answers";

export type CallerRoutesConfig = {
  program: AgentProgram;
  store: ConnectionStore;
  pausedCalls: PausedCalls;
  channels: CallerChannels;
  parents: CallerParents;
  /** The options every run gets: the serving policy. */
  invocation: InvocationOptions;
  logger: Logger;
  replyFor: CallerAnswersConfig["replyFor"];
  asOnlyChat: CallerAnswersConfig["asOnlyChat"];
};

export type CallerRoutes = (
  route: CallerRoute,
  connection: StoredConnection,
  body: unknown,
  wait: CallerWait,
) => Promise<AgentReply>;

export function createCallerRoutes(config: CallerRoutesConfig): CallerRoutes {
  const { program, store, pausedCalls, channels, parents, invocation, logger } = config;
  const scopes = createScopeRequests({ program, store, pausedCalls, invocation, logger });
  const answers = createCallerAnswers({
    store,
    pausedCalls,
    parents,
    replyFor: config.replyFor,
    asOnlyChat: config.asOnlyChat,
    logger,
  });

  /** `POST /decisions`: 204 when a run of this connection waited for it. */
  function decision(connection: StoredConnection, body: unknown): AgentReply {
    const parsed = decisionRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a decision", issuesOf(parsed.error));
    }
    const { interruptId, outcome } = parsed.data;
    const taken = channels.decide(connection.id, interruptId, outcome);
    return taken ? reply(204, null) : reply(404, NOT_WAITING);
  }

  return async (route, connection, body, wait) => {
    if (route === "scopes") {
      return scopes(connection, body, wait);
    }
    // Checked when the request arrives, and not only when the run began:
    // a caller can ask for scopes again and be given none while a run of
    // its own still waits.
    if (!holdsScope(connection, "parent")) {
      logger.error(`${callerLabel(connection.caller)} sent ${route} without the parent scope`);
      return reply(404, NOT_WAITING);
    }
    return route === "decisions" ? decision(connection, body) : answers(connection, body, wait);
  };
}
