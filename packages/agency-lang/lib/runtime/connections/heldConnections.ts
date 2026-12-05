// The connections a run holds to other agents. The list is on the run's
// context and saved in every checkpoint, so a pause, a resume in another
// process, or a parallel branch never loses a connection. See
// docs/dev/hosting/agent-connections.md.
import { z } from "zod";
import { isConnectionId } from "./messages.js";

/** One connection, with the secret that lets this run use it. The secret
 *  is kept here and not on the `Connection` value, which Agency code sees.
 *  It holds no tool descriptions: `tool` asks for the one it needs. */
export type HeldConnection = { id: string; address: string; secret: string };

/** A held connection as a checkpoint stores it. The id is not checked
 *  here: a checkpoint with one bad entry still loads, and
 *  `mergeHeldConnections` drops the entry. */
export const heldConnectionSchema = z.object({
  id: z.string(),
  address: z.string(),
  secret: z.string(),
});

export function copyHeldConnection(connection: HeldConnection): HeldConnection {
  return { id: connection.id, address: connection.address, secret: connection.secret };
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
