// The connections a run holds to other agents. The list is on the run's
// context and saved in every checkpoint, so a pause, a resume in another
// process, or a parallel branch never loses a connection. See
// docs/dev/hosting/agent-connections.md.
import { z } from "zod";
import type { AgencyFunction } from "../agencyFunction.js";
import type { InterruptSource } from "../interrupts.js";
import { isConnectionId, type Scope } from "./messages.js";

/** One connection, with the secret that lets this run use it. The secret
 *  is kept here and not on the `Connection` value, which Agency code sees.
 *  It holds no tool descriptions: `tool` asks for the one it needs.
 *
 *  The last four fields are left out when they are empty, so a
 *  connection with no scope is held exactly as it was before scopes, and
 *  one from an older checkpoint reads the same way. */
export type HeldConnection = {
  id: string;
  address: string;
  secret: string;
  /** The scopes the other agent granted. A call over a connection that
   *  holds `parent` is run as `run()` runs a child (`remoteRun.ts`). */
  scopes?: string[];
  /** This program's own labels for the agent, which its policy matches
   *  with `from.group`. They are never sent to the other agent. */
  groups?: string[];
  /** What the agent calls itself, from its identity. For display. */
  name?: string | null;
  /** The functions this program lends the other agent for the length of
   *  a call, with any arguments it bound. The other agent was sent their
   *  descriptions and asks for one by name. In a checkpoint each is a
   *  function reference, as a function in a local variable is. */
  callerTools?: AgencyFunction[];
};

/** A held connection as a checkpoint stores it. The id is not checked
 *  here: a checkpoint with one bad entry still loads, and
 *  `mergeHeldConnections` drops the entry. */
export const heldConnectionSchema = z.object({
  id: z.string(),
  address: z.string(),
  secret: z.string(),
  scopes: z.array(z.string()).optional(),
  groups: z.array(z.string()).optional(),
  name: z.string().nullable().optional(),
  // Function references, which the reviver checks when it rebuilds them.
  callerTools: z.array(z.custom<AgencyFunction>()).optional(),
});

export function copyHeldConnection(connection: HeldConnection): HeldConnection {
  const copy: HeldConnection = {
    id: connection.id,
    address: connection.address,
    secret: connection.secret,
  };
  if (connection.scopes !== undefined) {
    copy.scopes = [...connection.scopes];
  }
  if (connection.groups !== undefined) {
    copy.groups = [...connection.groups];
  }
  if (connection.name !== undefined) {
    copy.name = connection.name;
  }
  if (connection.callerTools !== undefined) {
    copy.callerTools = [...connection.callerTools];
  }
  return copy;
}

/** Whether the other agent granted this connection the scope. */
export function hasScope(connection: HeldConnection, scope: Scope): boolean {
  return (connection.scopes ?? []).includes(scope);
}

/** Where an interrupt that arrives over this connection came from: the
 *  address this run connected to, its own groups for the agent, and the
 *  connection's id. A rule matches those three. The name is the agent's
 *  own word, for display, and the address stands in when it gave none. */
export function sourceOfConnection(connection: HeldConnection): InterruptSource {
  return {
    address: connection.address,
    groups: [...(connection.groups ?? [])],
    connection: connection.id,
    name: connection.name ?? connection.address,
    via: [],
  };
}

/** The connections a run holds after it applies a checkpoint: every one
 *  it held already, and every one the checkpoint names. A connection is
 *  real state on another machine, so applying an older checkpoint never
 *  forgets one. For a connection in both, the run's own entry stays: it
 *  came from the other agent's Connect reply, and a checkpoint is a file a
 *  person can edit. An entry whose id is not a connection id is dropped. */
export function mergeHeldConnections(
  current: HeldConnection[],
  saved: HeldConnection[] | undefined,
): HeldConnection[] {
  const merged = current.map(copyHeldConnection);
  for (const connection of saved ?? []) {
    const known = merged.some((each) => each.id === connection.id);
    if (isConnectionId(connection.id) && !known) {
      merged.push(copyHeldConnection(connection));
    }
  }
  return merged;
}
