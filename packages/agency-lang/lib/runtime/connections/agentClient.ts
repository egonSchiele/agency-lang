// The calling side of an agent connection: the requests one agent sends
// another, and what each reply becomes. Every function takes what it needs
// as arguments, so it runs under a test with a scripted network. Nothing
// here throws for a bad reply: the other agent wrote it, so a reply that
// is not the expected shape is a failure with one sentence. See
// docs/dev/hosting/agent-connections.md.
import type { z } from "zod";
import type { HostNetwork } from "../../host/host.js";
import {
  PROTOCOL_VERSION,
  connectReplySchema,
  isConnectionId,
  listReplySchema,
  type ConnectRequest,
  type OfferedTool,
} from "./messages.js";
import type { HeldConnection } from "./heldConnections.js";

export type AgentClientDeps = {
  fetch: HostNetwork["fetch"];
  /** The run's own abort signal. A request it cancels throws, as any
   *  cancelled work does. It is never turned into a failure. */
  signal: AbortSignal;
};

/** How long Connect, List, and Describe wait. They do no work on the other
 *  side beyond running its `tools` node. */
export const HANDSHAKE_LIMIT_MS = 30_000;

/** The `Connection` value Agency code holds. Plain data, with no secret. */
export type Connection = { address: string; id: string; offered: OfferedTool[] };

export type ClientFailure = { success: false; error: string };
export type Opened = { success: true; connection: Connection; held: HeldConnection };

export type ConnectArgs = { address: string; name: string; key: string; callback: string };

type Answer =
  { kind: "reply"; status: number; body: unknown } | { kind: "unreachable" } | { kind: "timedOut" };

type RequestOptions = {
  method: "GET" | "POST";
  path: string;
  limitMs: number;
  held?: HeldConnection;
  body?: unknown;
};

const fail = (error: string): ClientFailure => ({ success: false, error });

/** The address as a URL, or null when it is not an http or https one. */
function webAddress(address: string): URL | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    // Not a URL at all. The caller reports it as not a web address.
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url : null;
}

/** Why `address` cannot be connected to, or null when it can be tried.
 *  `connect` checks this before it raises, so nobody is asked to approve
 *  an address that is not one. */
export function addressProblem(address: string): string | null {
  return webAddress(address) === null ? `\`${address}\` is not a web address.` : null;
}

function headersFor(options: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.held) {
    headers["X-Agency-Connection"] = options.held.id;
    headers.Authorization = `Bearer ${options.held.secret}`;
  }
  return headers;
}

/** Sends one request and reads the reply as JSON. A body that is not JSON
 *  comes back as `undefined`, which no schema accepts. */
export async function send(
  deps: AgentClientDeps,
  address: string,
  options: RequestOptions,
): Promise<Answer> {
  const limit = AbortSignal.timeout(options.limitMs);
  const signal = AbortSignal.any([deps.signal, limit]);
  try {
    const response = await deps.fetch(new URL(options.path, address).href, {
      method: options.method,
      headers: headersFor(options),
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal,
    });
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON, so not a reply from an agent. Left undefined on purpose.
      body = undefined;
    }
    return { kind: "reply", status: response.status, body };
  } catch (error) {
    if (deps.signal.aborted) {
      throw error;
    }
    return limit.aborted ? { kind: "timedOut" } : { kind: "unreachable" };
  }
}

/** The reply's body when the request succeeded and the body has the
 *  expected shape, otherwise null. */
export function parsed<Schema extends z.ZodType>(
  answer: Answer,
  schema: Schema,
): z.infer<Schema> | null {
  if (answer.kind !== "reply" || answer.status !== 200) {
    return null;
  }
  const result = schema.safeParse(answer.body);
  return result.success ? result.data : null;
}

function connectRequest(args: ConnectArgs): ConnectRequest {
  const request: ConnectRequest = { name: args.name };
  if (args.key !== "") {
    request.key = args.key;
  }
  // Left out when empty, so the offering side sees no callback at all.
  if (args.callback !== "") {
    request.callback = args.callback;
  }
  return request;
}

/** Connects to another agent and reads the names of the tools it offers. */
export async function openConnection(
  deps: AgentClientDeps,
  args: ConnectArgs,
): Promise<Opened | ClientFailure> {
  const { address } = args;
  const problem = addressProblem(address);
  if (problem !== null) {
    return fail(problem);
  }
  const connected = await send(deps, address, {
    method: "POST",
    path: "/connect",
    limitMs: HANDSHAKE_LIMIT_MS,
    body: connectRequest(args),
  });
  if (connected.kind !== "reply") {
    return fail(`Could not reach an agent at \`${address}\`.`);
  }
  if (connected.status === 403) {
    return fail(`The agent at \`${address}\` declined the connection.`);
  }
  const reply = parsed(connected, connectReplySchema);
  if (reply === null || !isConnectionId(reply.id)) {
    return fail(`\`${address}\` is not an Agency agent.`);
  }
  if (reply.agency > PROTOCOL_VERSION) {
    return fail(`The agent at \`${address}\` speaks a newer version of the agent protocol.`);
  }
  const held: HeldConnection = { id: reply.id, address, secret: reply.secret };
  const listed = parsed(
    await send(deps, address, {
      method: "GET",
      path: "/tools",
      limitMs: HANDSHAKE_LIMIT_MS,
      held,
    }),
    listReplySchema,
  );
  if (listed === null) {
    return fail(`The agent at \`${address}\` sent a tool list this version cannot read.`);
  }
  const connection: Connection = { address, id: reply.id, offered: listed.offered };
  return { success: true, connection, held };
}
