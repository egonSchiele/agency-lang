// The TypeScript side of `connect` and `tool` in std::connect. The
// requests themselves are in lib/runtime/connections/agentClient.ts. This
// file gives them the run's network and signal, and keeps the run's list
// of held connections. See docs/dev/hosting/agent-connections.md.
import type { AgencyFunction } from "../runtime/agencyFunction.js";
import { currentRun, type Run } from "../runtime/asyncContext.js";
import { createTool } from "../runtime/createdTool.js";
import { describedCallerTools, lentFunctions } from "./callerTools.js";
import { hasScope, type HeldConnection } from "../runtime/connections/heldConnections.js";
import { canRunRemote, runRemote } from "../runtime/connections/remoteRun.js";
import {
  addressProblem,
  callTool,
  connectionStatus,
  describeTool,
  fetchAvatar,
  keyOverHttpProblem,
  openConnection,
  requestScopes,
  type AgentClientDeps,
  type Connection,
  type ConnectionStatus,
} from "../runtime/connections/agentClient.js";

function depsOf(run: Run): AgentClientDeps {
  return {
    fetch: (input, init) => run.ctx.host.network.fetch(input, init),
    signal: run.ctx.getAbortSignal(run.stack),
  };
}

/** Why `address` cannot be connected to, or null. Checked before the
 *  interrupt, so a bad address fails with nothing asked. */
export function _addressProblem(address: string): string | null {
  return addressProblem(address);
}

/** Why the key must not be sent to `address`, or null. Checked before the
 *  interrupt, as the address is: nobody is asked to approve a connection
 *  that would show the key to the network. */
export function _keyOverHttpProblem(
  address: string,
  key: string,
  allowHttp: boolean,
): string | null {
  return keyOverHttpProblem(address, key, allowHttp);
}

/** Connects to another agent, holds the connection on the run, and
 *  returns the plain `Connection`. Throws the one-sentence reason when the
 *  connection cannot be made, which the Agency wrapper turns into a
 *  failure. The caller raised `std::connect` before this. */
export async function _connect(
  address: string,
  name: string,
  key: string,
  callback: string,
  allowHttp: boolean = false,
  groups: string[] = [],
  callerTools: unknown[] = [],
  maxNameLength: number = Number.MAX_SAFE_INTEGER,
): Promise<Connection> {
  const run = currentRun();
  const lent = lentFunctions(callerTools, maxNameLength);
  const opened = await openConnection(depsOf(run), {
    address,
    name,
    key,
    callback,
    allowHttp,
    groups,
    callerTools: describedCallerTools(lent),
  });
  if (!opened.success) {
    throw new Error(opened.error);
  }
  // The functions stay here. The other agent was sent their descriptions.
  const held = lent.length > 0 ? { ...opened.held, callerTools: lent } : opened.held;
  run.ctx.heldConnections.push(held);
  return opened.connection;
}

/** The names of the functions `connect` was given as `callerTools`, for
 *  its interrupt. Throws the one-sentence reason when the list cannot be
 *  lent, so nobody is asked to approve a connect that would then fail. */
export function _callerToolNames(callerTools: unknown[], maxNameLength: number): string[] {
  const lent = lentFunctions(callerTools, maxNameLength);
  describedCallerTools(lent);
  return lent.map((tool) => tool.name);
}

/** Asks the other agent for scopes on a connection just made, and returns
 *  the connection with the ones it granted. The grant is kept on the
 *  run's own record, which is what a call reads. It never throws: a
 *  refusal, or a request that failed, leaves a connection that works as
 *  one with no scope does. */
export async function _requestScopes(
  connection: Connection,
  scopes: string[],
): Promise<Connection> {
  const run = currentRun();
  const held = heldBy(run, connection.id);
  // A platform that could not run a call as a parent asks for nothing: a
  // scope it was granted would only make its calls fail.
  if (held === null || !canRunRemote()) {
    return { ...connection, scopes: [] };
  }
  const asked = await requestScopes(depsOf(run), held, scopes);
  if (!asked.success) {
    await run.log.debug(`scopes were not granted by ${held.address}`, { reason: asked.error });
    return { ...connection, scopes: [] };
  }
  // Left out when none was granted, as `openConnection` leaves it.
  if (asked.scopes.length > 0) {
    held.scopes = asked.scopes;
  } else {
    delete held.scopes;
  }
  return { ...connection, scopes: asked.scopes };
}

/** The connection the run holds under this id, or null. A `Connection`
 *  value and a tool's bound arguments are in the checkpoint, which a
 *  person can edit, so only the id is taken from them. The address and
 *  the secret always come from here. */
function heldBy(run: Run, connectionId: string): HeldConnection | null {
  return run.ctx.heldConnections.find((each) => each.id === connectionId) ?? null;
}

/** The address of a connection the run holds, or null when it holds none
 *  by that id. `_callAgentTool` shows it in its interrupt. */
export function _heldAddress(connectionId: string): string | null {
  return heldBy(currentRun(), connectionId)?.address ?? null;
}

/** What the other agent says about a connection. A connection this run
 *  does not hold is `refused`: no call on it can be sent, and connecting
 *  again is the fix. See `connectionStatus`. */
export async function _checkConnection(connection: Connection): Promise<ConnectionStatus> {
  const run = currentRun();
  const held = heldBy(run, connection.id);
  if (held === null) {
    return "refused";
  }
  return connectionStatus(depsOf(run), held);
}

/** The picture of the agent behind a connection, as base64 with its type.
 *  Throws the one-sentence reason when there is none or it cannot be
 *  used. It runs nothing on the other agent, so nothing is raised. */
export async function _avatar(connection: Connection): Promise<{ type: string; base64: string }> {
  const run = currentRun();
  const held = heldBy(run, connection.id);
  if (held === null) {
    throw new Error(`This run is not connected to \`${connection.address}\`.`);
  }
  // A `Connection` from an older checkpoint has no `agent` at all.
  const expected = connection.agent?.avatar ?? null;
  if (expected === null) {
    throw new Error(`The agent at \`${held.address}\` has no picture.`);
  }
  const fetched = await fetchAvatar(depsOf(run), held, expected);
  if (!fetched.success) {
    throw new Error(fetched.error);
  }
  return { type: fetched.type, base64: fetched.base64 };
}

/** Builds a callable for one tool the other agent offers. `callAgentTool`
 *  is `_callAgentTool` from std::connect, which becomes the callable's
 *  body with the connection and the tool's name bound. Throws the
 *  one-sentence reason when the tool cannot be had. */
export async function _tool(
  connection: Connection,
  name: string,
  callAgentTool: AgencyFunction,
  maxNameLength: number,
): Promise<AgencyFunction> {
  const run = currentRun();
  const held = heldBy(run, connection.id);
  if (held === null) {
    throw new Error(`This run is not connected to \`${connection.address}\`.`);
  }
  const described = await describeTool(depsOf(run), held, name, maxNameLength);
  if (!described.success) {
    throw new Error(described.error);
  }
  try {
    return createTool(
      described.definition,
      callAgentTool.partial({ connectionId: held.id, toolName: name }),
    );
  } catch (error) {
    // The other agent wrote the schema, and the tool builder refuses some.
    await run.log.debug(`tool ${name} from ${held.address} could not be built`, {
      reason: String(error),
    });
    throw new Error(
      `The agent at \`${held.address}\` sent a tool description this version cannot read.`,
    );
  }
}

/** Sends one call and returns its value. Throws the one-sentence reason
 *  when the call fails. The caller raised `std::agentCall` before this.
 *
 *  Over a connection that holds `parent`, the call is run as `run()` runs
 *  a child (`runRemote`). It can then return the interrupts the other
 *  agent's run paused on, which the call site halts on, and a resume calls
 *  this again with the same arguments. */
export async function _sendAgentCall(
  connectionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  // Taken before the first `await`: `runRemote` needs the run of the
  // calling step, for its frame and its stack.
  const run = currentRun();
  const held = heldBy(run, connectionId);
  if (held === null) {
    throw new Error("This run is not connected to that agent.");
  }
  if (hasScope(held, "parent")) {
    return runRemote(run, held, { tool: toolName, args });
  }
  const called = await callTool(depsOf(run), held, toolName, args);
  if (!called.success) {
    throw new Error(called.error);
  }
  return called.value;
}
