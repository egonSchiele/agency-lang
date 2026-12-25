// A connection's scopes: what a caller may do beyond calling tools. There
// is one, `parent`. A caller asks with `POST /scopes`, the request is
// raised as `std::connectionScope` in a run of the served program, and
// the serving policy or the agent's owner answers. See "Scopes" in
// docs/dev/hosting/agent-connections.md.
import type { AgencyFunction } from "../../runtime/agencyFunction.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import type { Policy } from "../../runtime/policy.js";
import { OFFERED_CALL_NODE } from "../../runtime/blockNames.js";
import type { Logger } from "../../logger.js";
import {
  isKnownScope,
  scopesRequestSchema,
  type Scope,
  type ScopesReply,
} from "../../runtime/connections/messages.js";
import type { AgentProgram } from "./agentHandler.js";
import { callerLabel } from "./callerLabel.js";
import type { ConnectionStore, StoredConnection } from "./connectionStore.js";
import type { CallerWait, PausedCalls } from "./pausedCalls.js";
import { badRequest, issuesOf, reply, type AgentReply } from "./replies.js";

/** Where the function that raises `std::connectionScope` is in a compiled
 *  program's registry: the prelude, which every program loads. */
export const GRANT_SCOPES_KEY = "stdlib/index.agency:_grantScopes";

/**
 * Whether a connection holds a scope now. Every check of a scope goes
 * through here.
 *
 * A scope is given only to a caller whose identity is proven, and the
 * same check is made each time the scope is read. So a scope written into
 * a connection's file by hand does nothing for a caller that proved no
 * name.
 */
export function holdsScope(connection: StoredConnection, scope: Scope): boolean {
  const proven = connection.caller.verified || connection.caller.sameUser;
  return proven && connection.scopes.includes(scope);
}

/** The policy with no `"*"` rules. An approve-all policy approves what the
 *  agent does. It does not hand the agent to a caller: only a rule under
 *  `std::connectionScope` does, or the owner. */
export function withoutStarRules(policy: Policy): Policy {
  const { "*": _star, ...named } = policy;
  return named;
}

export type ScopeRequestsConfig = {
  program: AgentProgram;
  store: ConnectionStore;
  pausedCalls: PausedCalls;
  /** The options every run gets: the serving policy. */
  invocation: InvocationOptions;
  logger: Logger;
};

export type ScopeRequests = (
  connection: StoredConnection,
  body: unknown,
  wait: CallerWait,
) => Promise<AgentReply>;

const NO_SCOPES: ScopesReply = { scopes: [] };
const NOT_OFFERED = { error: "This agent gives no scopes." };

/** The known scopes in `names`, each once. */
function knownScopes(names: string[]): Scope[] {
  const known = names.filter(isKnownScope);
  return known.filter((scope, index) => known.indexOf(scope) === index);
}

/** The scopes a finished request run approved. Anything but a list from
 *  the run is no scopes: it threw, or it was left paused. */
function grantedBy(outcome: ServedInvocationOutcome<unknown>, requested: Scope[]): Scope[] {
  if (outcome.status === "threw") {
    return [];
  }
  const data = (outcome.value as { data?: unknown } | undefined)?.data;
  const approved = Array.isArray(data) ? data : [];
  return requested.filter((scope) => approved.includes(scope));
}

export function createScopeRequests(config: ScopeRequestsConfig): ScopeRequests {
  const { program, store, pausedCalls, logger } = config;
  // No parent, whatever the connection holds: a caller must never answer
  // its own request. And no `"*"` rules.
  const invocation: InvocationOptions = {
    ...config.invocation,
    policy: withoutStarRules(config.invocation.policy ?? {}),
  };

  /** Saves what a request ended with, and answers it. */
  async function granted(request: {
    connection: StoredConnection;
    requested: Scope[];
    scopes: Scope[];
  }): Promise<AgentReply> {
    const { connection, requested } = request;
    // What the store kept: none, when the caller registered caller tools
    // while this request waited on the owner.
    const scopes = await store.saveScopes(connection.id, request.scopes);
    const who = callerLabel(connection.caller);
    logger.info(
      `${who} asked for [${requested.join(", ")}] and was granted [${scopes.join(", ")}]`,
    );
    const body: ScopesReply = { scopes };
    return reply(200, body);
  }

  /** Raises the request in a run of the program, the way a tool is run,
   *  so the serving policy answers it and a pause is an ordinary pause. */
  async function ask(request: {
    grantScopes: AgencyFunction;
    connection: StoredConnection;
    requested: Scope[];
    wait: CallerWait;
  }): Promise<AgentReply> {
    const { grantScopes, connection, requested, wait } = request;
    const { name, verified, sameUser, address } = connection.caller;
    // Asking again replaces what the connection holds, from now: when
    // nobody answers in time the caller is told it holds none, and that
    // must be true.
    await store.saveScopes(connection.id, []);
    wait.onRunStarted?.();
    const first = await program.runNode(
      OFFERED_CALL_NODE,
      { tool: grantScopes, args: { caller: { name, verified, sameUser, address }, requested } },
      invocation,
    );
    return pausedCalls.settle(
      {
        ...wait,
        // This run is never a stream, and never has its caller as parent.
        stream: undefined,
        caller: connection.caller,
        call: { type: "scopes" },
        finish: (outcome) =>
          granted({ connection, requested, scopes: grantedBy(outcome, requested) }),
        dropWhenRejected: false,
        whenUnanswered: reply(200, NO_SCOPES),
        invocation,
      },
      first,
    );
  }

  return async (connection, body, wait) => {
    const grantScopes = program.grantScopes;
    if (grantScopes === undefined) {
      // The program loaded a standard library from before scopes.
      return reply(404, NOT_OFFERED);
    }
    const parsed = scopesRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a scopes request", issuesOf(parsed.error));
    }
    const { caller } = connection;
    if (!caller.verified && !caller.sameUser) {
      // Before any rule or person sees it: a name nobody proved is not
      // an identity to hand the agent to.
      logger.info(`${callerLabel(caller)} asked for scopes, and has proved no name`);
      return reply(200, NO_SCOPES);
    }
    if (connection.callerTools.length > 0) {
      // A caller that is the parent of its runs answers their interrupts,
      // and one that lends tools is asked to run them. A pause cannot yet
      // hold both, so a connection has one or the other.
      logger.info(`${callerLabel(caller)} asked for scopes, and lends caller tools`);
      return reply(200, NO_SCOPES);
    }
    const requested = knownScopes(parsed.data.scopes);
    if (requested.length === 0) {
      return granted({ connection, requested, scopes: [] });
    }
    return ask({ grantScopes, connection, requested, wait });
  };
}
