// The TypeScript side of `connect` and `tool` in std::connect. The
// requests themselves are in lib/runtime/connections/agentClient.ts. This
// file gives them the run's network and signal, and keeps the run's list
// of held connections. See docs/dev/hosting/agent-connections.md.
import { currentRun, type Run } from "../runtime/asyncContext.js";
import {
  addressProblem,
  openConnection,
  type AgentClientDeps,
  type Connection,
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

/** Connects to another agent, holds the connection on the run, and
 *  returns the plain `Connection`. Throws the one-sentence reason when the
 *  connection cannot be made, which the Agency wrapper turns into a
 *  failure. The caller raised `std::connect` before this. */
export async function _connect(
  address: string,
  name: string,
  key: string,
  callback: string,
): Promise<Connection> {
  const run = currentRun();
  const opened = await openConnection(depsOf(run), { address, name, key, callback });
  if (!opened.success) {
    throw new Error(opened.error);
  }
  run.ctx.heldConnections.push(opened.held);
  return opened.connection;
}
