// The calling side of an agent connection: the requests one agent sends
// another, and what each reply becomes. Every function takes what it needs
// as arguments, so it runs under a test with a scripted network. Nothing
// here throws for a bad reply: the other agent wrote it, so a reply that
// is not the expected shape is a failure with one sentence. See
// docs/dev/hosting/agent-connections.md.
import type { z } from "zod";
import type { HostNetwork } from "../../host/host.js";
import { toolNameProblem, type CreatedToolDefinition } from "../createdTool.js";
import { avatarHash, imageTypeOf } from "./avatar.js";
import {
  AVATAR_MAX_BYTES,
  CHAT_TOOL_NAME,
  DECLINED_ERROR,
  PROTOCOL_VERSION,
  callReplySchema,
  callerToolsReplySchema,
  connectReplySchema,
  errorReplySchema,
  isConnectionId,
  checkReplySchema,
  isKnownScope,
  listReplySchema,
  scopesReplySchema,
  wireToolSchema,
  CALLBACKS_HEADER,
  STREAM_CONTENT_TYPE,
  STREAM_LINE_MAX_BYTES,
  TRACE_HEADER,
  type AgentIdentity,
  type AvatarInfo,
  type CallReply,
  type CallerToolAnswersRequest,
  type CallerToolRequest,
  type CallerToolsRequest,
  type ConnectRequest,
  type DecisionRequest,
  type OfferedTool,
  type StreamLine,
  type WireHandlerChainOutcome,
  type WireHeldAnswer,
  type WireCallerTool,
  type WireTool,
} from "./messages.js";
import type { HeldConnection } from "./heldConnections.js";
import { silenceLimit, totalLimit, type ReplyLimit } from "./replyLimit.js";
import { LineTooLong, endsTheReply, readLine, textLines } from "./streamLines.js";
import { fromWireTool } from "./wireTool.js";

export type AgentClientDeps = {
  fetch: HostNetwork["fetch"];
  /** The run's own abort signal. A request it cancels throws, as any
   *  cancelled work does. It is never turned into a failure. */
  signal: AbortSignal;
  /** How long a call's reply may be silent. Defaults to
   *  `SILENCE_LIMIT_MS`. A test passes a short one. */
  silenceLimitMs?: number;
};

/** How long Connect, List, and Describe wait. They do no work on the other
 *  side beyond running its `tools` node. */
export const HANDSHAKE_LIMIT_MS = 30_000;

/**
 * How long a call, an answer, or a scope request may go with no byte of
 * its reply: 90 seconds. These have no limit on their total time, since
 * the other agent's work, or its owner's decision, takes as long as it
 * takes. `agency listen` sends its headers once the run has started and a
 * space every 20 seconds until the reply is ready
 * (`lib/serve/agent/keptAliveReply.ts`), so 90 seconds is four missed
 * beats: an agent that died, or a network that dropped.
 *
 * Node's built-in `fetch` already gives up when a body is silent for 300
 * seconds. This makes that 90 seconds, and gives a limit at all on a host
 * whose `fetch` has none. Before the headers arrive the wait is the
 * platform's: Node gives up at 300 seconds, which is what a call to an
 * agent that does not keep its replies alive gets. Measured on Node 25.1:
 * a reply kept alive this way for 330 seconds was read correctly, and the
 * same reply with nothing before it failed after 301 seconds with
 * `UND_ERR_HEADERS_TIMEOUT`.
 *
 * An agent that is alive and stuck still sends its beat. The caller's own
 * guard, or its user's stop, ends that call, as it ends any stuck tool.
 */
export const SILENCE_LIMIT_MS = 90_000;

/** The `Connection` value Agency code holds. Plain data, with no secret. */
export type Connection = {
  address: string;
  id: string;
  offered: OfferedTool[];
  /** Whether the other agent offers chat, which `tool` gets as "chat". */
  chat: boolean;
  /** Who the other agent says it is. Null for an agent that did not say,
   *  or said it in a form this version cannot read. A `Connection` from a
   *  checkpoint made before this field has none: read a missing one as
   *  null. */
  agent: AgentIdentity | null;
  /** The scopes the other agent granted this connection. A `Connection`
   *  from a checkpoint made before scopes has none: read a missing list
   *  as empty. The runtime reads its own record, never this value. */
  scopes: string[];
  /** The caller's own labels for the agent, as `connect` was given them.
   *  Read a missing list as empty, as for `scopes`. */
  groups: string[];
};

export type ClientFailure = { success: false; error: string };
export type Opened = { success: true; connection: Connection; held: HeldConnection };

export type ConnectArgs = {
  address: string;
  name: string;
  key: string;
  callback: string;
  /** Send the key over `http://` to another machine. Left out, it is
   *  false. See `keyOverHttpProblem`. */
  allowHttp?: boolean;
  /** The caller's own labels for the agent. Kept on this side only. */
  groups?: string[];
  /** The descriptions of the tools the caller lends the agent. They are
   *  registered before List, so the agent's `tools` node already sees
   *  them when it picks what to offer. */
  callerTools?: WireCallerTool[];
};

type Answer =
  | { kind: "reply"; status: number; body: unknown }
  /** Nothing answered: no headers arrived. */
  | { kind: "unreachable" }
  /** The headers arrived, and the body broke off before it was whole. */
  | { kind: "cutOff" }
  | { kind: ReplyLimit["kind"] };

type RequestOptions = {
  method: "GET" | "POST";
  path: string;
  /** The longest the whole request may take. Left out, the reply has the
   *  silence limit instead. */
  limitMs?: number;
  held?: HeldConnection;
  body?: unknown;
  /** Headers beyond the connection's own. */
  headers?: Record<string, string>;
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
  const url = webAddress(address);
  if (url === null) {
    return `\`${address}\` is not a web address.`;
  }
  // Every message goes to a fixed route on the host, so a path here would
  // be dropped. The address a person approves must be where requests go.
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    return `\`${address}\` has a path. An agent's address is a host and a port, such as ${url.origin}.`;
  }
  return null;
}

/** The hosts that are this machine. A key sent to one of them over plain
 *  HTTP never leaves it. */
const THIS_MACHINE = ["127.0.0.1", "[::1]", "localhost"];

/** Why a key must not be sent to `address`, or null when it may be.
 *  Plain HTTP shows the key to anyone on the path, and a wrong address is
 *  handed it. So a key goes over `http://` only to this machine, or when
 *  the caller says the network itself is private. `connect` checks this
 *  before it raises, as it checks `addressProblem`. `openConnection`
 *  checks it again, so no caller can send a key without the check. */
export function keyOverHttpProblem(
  address: string,
  key: string,
  allowHttp: boolean,
): string | null {
  const url = webAddress(address);
  if (key === "" || allowHttp || url === null || url.protocol === "https:") {
    return null;
  }
  if (THIS_MACHINE.includes(url.hostname)) {
    return null;
  }
  return (
    "That would send your key unencrypted. Use an https address, or pass allowHttp: true " +
    "when the network itself is private, as a Tailscale network is."
  );
}

function headersFor(options: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.held) {
    headers["X-Agency-Connection"] = options.held.id;
    headers.Authorization = `Bearer ${options.held.secret}`;
  }
  return headers;
}

/** Sends one request, and returns the response with its body unread. */
function request(
  deps: AgentClientDeps,
  address: string,
  options: RequestOptions & { signal: AbortSignal },
): Promise<Response> {
  return deps.fetch(new URL(options.path, address).href, {
    method: options.method,
    headers: headersFor(options),
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
    // A person approved this address. Following a redirect would let the
    // other agent send the request, with the connection's id in its
    // headers, to an address nobody approved. A redirect is a failure.
    redirect: "error",
  });
}

/** The response's body as JSON, read under `limit`. A body that is not
 *  JSON comes back as `undefined`, which no schema accepts. */
async function jsonAnswer(response: Response, limit: ReplyLimit): Promise<Answer> {
  const text = response.body === null ? "" : await new Response(limit.read(response.body)).text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON, so not a reply from an agent. Left undefined on purpose.
    body = undefined;
  }
  return { kind: "reply", status: response.status, body };
}

/** What ends a request: its total limit when it has one, and otherwise
 *  the silence limit. Every request has one or the other. */
function limitFor(deps: AgentClientDeps, options: RequestOptions): ReplyLimit {
  return options.limitMs === undefined
    ? silenceLimit(deps.silenceLimitMs ?? SILENCE_LIMIT_MS)
    : totalLimit(options.limitMs);
}

/** What a request that failed, for a reason other than the run's own
 *  cancel, answers. A failure after the headers arrived is the agent
 *  stopping partway, which a model must not read as a wrong address. */
function failedAnswer(limit: ReplyLimit, headersArrived: boolean): Answer {
  if (limit.signal.aborted) {
    return { kind: limit.kind };
  }
  return headersArrived ? { kind: "cutOff" } : { kind: "unreachable" };
}

/** Sends one request and reads the reply as JSON. */
export async function send(
  deps: AgentClientDeps,
  address: string,
  options: RequestOptions,
): Promise<Answer> {
  const limit = limitFor(deps, options);
  const signal = AbortSignal.any([deps.signal, limit.signal]);
  let headersArrived = false;
  try {
    const response = await request(deps, address, { ...options, signal });
    headersArrived = true;
    return await jsonAnswer(response, limit);
  } catch (error) {
    if (deps.signal.aborted) {
      throw error;
    }
    return failedAnswer(limit, headersArrived);
  } finally {
    limit.stop();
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

/** What a refused Host name may look like before it goes in a message a
 *  model may read. It is the other agent's text, so anything else is
 *  ignored. */
const HOST_NAME = /^[A-Za-z0-9.\-[\]:]{1,100}$/;

/** The failure for a 403 reply to Connect. The serving policy's refusal
 *  carries `DECLINED_ERROR`. The agent server's other 403 is its Host
 *  check, which refuses a request addressed to a name its owner did not
 *  allow. Saying "declined" for that one would send its owner to the
 *  policy file. A server that sends the name it refused is named exactly:
 *  behind a proxy that rewrites `Host`, that name is not the address's. */
function connectRefusal(body: unknown, address: string): ClientFailure {
  const refusal = errorReplySchema.safeParse(body);
  if (refusal.success && refusal.data.error === DECLINED_ERROR) {
    return fail(`The agent at \`${address}\` declined the connection.`);
  }
  const received = refusal.success ? refusal.data.host : undefined;
  if (received !== undefined && HOST_NAME.test(received)) {
    return fail(
      `The agent at \`${address}\` does not answer to the name \`${received}\`, ` +
        `which is the name that reached it. Its owner can allow it with --allowed-host.`,
    );
  }
  const name = new URL(address).hostname;
  return fail(
    `The agent at \`${address}\` does not answer to the name \`${name}\`. ` +
      `Its owner can allow that name with --allowed-host.`,
  );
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
  const keyProblem = keyOverHttpProblem(address, args.key, args.allowHttp ?? false);
  if (keyProblem !== null) {
    return fail(keyProblem);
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
    return connectRefusal(connected.body, address);
  }
  const reply = parsed(connected, connectReplySchema);
  if (reply === null || !isConnectionId(reply.id)) {
    return fail(`\`${address}\` is not an Agency agent.`);
  }
  if (reply.agency > PROTOCOL_VERSION) {
    return fail(`The agent at \`${address}\` speaks a newer version of the agent protocol.`);
  }
  const groups = args.groups ?? [];
  const held: HeldConnection = { id: reply.id, address, secret: reply.secret };
  // Left out when there is nothing to hold, so a connection with no
  // groups and no name is held as it was before either existed.
  if (groups.length > 0) {
    held.groups = [...groups];
  }
  if (reply.agent !== undefined) {
    held.name = reply.agent.name;
  }
  const lent = args.callerTools ?? [];
  if (lent.length > 0) {
    const registered = await registerCallerTools(deps, held, lent);
    if (registered !== null) {
      return registered;
    }
  }
  const answer = await send(deps, address, {
    method: "GET",
    path: "/tools",
    limitMs: HANDSHAKE_LIMIT_MS,
    held,
  });
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  const listed = parsed(answer, listReplySchema);
  if (listed === null) {
    return fail(`The agent at \`${address}\` sent a tool list this version cannot read.`);
  }
  const connection: Connection = {
    address,
    id: reply.id,
    offered: listed.offered,
    chat: listed.chat,
    agent: reply.agent ?? null,
    scopes: [],
    groups: [...groups],
  };
  return { success: true, connection, held };
}

/** The failure of a reply that broke off after its headers arrived. */
const cutOff = (address: string): ClientFailure =>
  fail(`The agent at \`${address}\` stopped before its reply was whole.`);

/** The failure of a request its limit ended. */
function limitFailure(kind: ReplyLimit["kind"], address: string): ClientFailure {
  return kind === "timedOut"
    ? fail(`The agent at \`${address}\` did not answer in time.`)
    : fail(`The agent at \`${address}\` stopped answering.`);
}

/** The failure for an answer that every later message can get: nothing
 *  answered, the reply broke off, the time ran out, the reply went
 *  silent, or the other side no longer knows the connection. Null for any
 *  other answer. */
function commonFailure(answer: Answer, address: string): ClientFailure | null {
  if (answer.kind === "unreachable") {
    return fail(`Could not reach an agent at \`${address}\`.`);
  }
  if (answer.kind === "cutOff") {
    return cutOff(address);
  }
  if (answer.kind !== "reply") {
    return limitFailure(answer.kind, address);
  }
  if (answer.status === 401) {
    return fail(`The agent at \`${address}\` no longer accepts this connection. Connect again.`);
  }
  return null;
}

/** What the other agent says about a connection:
 *  - `accepted`: it still takes messages on it.
 *  - `refused`: it no longer does. It forgot the connection, or the
 *    caller's key or its policy changed. Connecting again is the fix.
 *  - `unreachable`: nothing answered in time, or what answered was not an
 *    agent's reply. Connecting again would not help. */
export type ConnectionStatus = "accepted" | "refused" | "unreachable";

/** Asks the other agent whether it still accepts this connection. It
 *  sends Check, which the other side answers from the connection alone,
 *  with no run. */
export async function connectionStatus(
  deps: AgentClientDeps,
  held: HeldConnection,
): Promise<ConnectionStatus> {
  const answer = await send(deps, held.address, {
    method: "GET",
    path: "/connection",
    limitMs: HANDSHAKE_LIMIT_MS,
    held,
  });
  if (answer.kind === "reply" && answer.status === 401) {
    return "refused";
  }
  return parsed(answer, checkReplySchema) === null ? "unreachable" : "accepted";
}

export type FetchedAvatar = { success: true; type: string; base64: string };

/** The reply's body, or null once it is longer than `limit` bytes. It
 *  stops reading there, so a body of any size is never held. */
async function bodyOfAtMost(response: Response, limit: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return new Uint8Array();
  }
  const bytes = new Uint8Array(limit + 1);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return bytes.subarray(0, length);
    }
    const room = bytes.length - length;
    bytes.set(value.subarray(0, room), length);
    length += Math.min(value.length, room);
    if (length > limit) {
      await reader.cancel();
      return null;
    }
  }
}

/** Sends `GET /avatar`. The answer's body is the picture's bytes, or null
 *  for a reply that is not a 200 or is longer than a picture may be. */
async function avatarAnswer(deps: AgentClientDeps, held: HeldConnection): Promise<Answer> {
  const limit = AbortSignal.timeout(HANDSHAKE_LIMIT_MS);
  const options: RequestOptions = {
    method: "GET",
    path: "/avatar",
    limitMs: HANDSHAKE_LIMIT_MS,
    held,
  };
  try {
    const response = await deps.fetch(new URL(options.path, held.address).href, {
      method: options.method,
      headers: headersFor(options),
      signal: AbortSignal.any([deps.signal, limit]),
      // As in `send`: a redirect would take the connection's id and
      // secret to an address nobody approved.
      redirect: "error",
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return { kind: "reply", status: response.status, body: null };
    }
    const body = await bodyOfAtMost(response, AVATAR_MAX_BYTES);
    return { kind: "reply", status: 200, body };
  } catch (error) {
    if (deps.signal.aborted) {
      throw error;
    }
    return limit.aborted ? { kind: "timedOut" } : { kind: "unreachable" };
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/** Fetches the other agent's picture and checks it against what Connect
 *  said about it. The other agent sent both, so the bytes are untrusted:
 *  they must be within the size limit, be the type Connect named, told
 *  from the bytes themselves, and have the hash Connect gave. A caller
 *  draws the result with an image decoder, never a web view. */
export async function fetchAvatar(
  deps: AgentClientDeps,
  held: HeldConnection,
  expected: AvatarInfo,
): Promise<FetchedAvatar | ClientFailure> {
  const { address } = held;
  const answer = await avatarAnswer(deps, held);
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  if (answer.kind === "reply" && answer.status === 404) {
    return fail(`The agent at \`${address}\` has no picture.`);
  }
  const bytes = answer.kind === "reply" ? answer.body : null;
  if (!(bytes instanceof Uint8Array) || imageTypeOf(bytes) !== expected.type) {
    return fail(
      `The agent at \`${address}\` sent a picture that is too large, or is not a PNG or a JPEG.`,
    );
  }
  if ((await avatarHash(bytes)) !== expected.hash) {
    return fail(`The agent at \`${address}\` sent a picture that is not the one it described.`);
  }
  return { success: true, type: expected.type, base64: toBase64(bytes) };
}

const notOffered = (address: string, name: string): ClientFailure =>
  fail(`The agent at \`${address}\` does not offer a tool named \`${name}\`.`);

export type Described = { success: true; definition: CreatedToolDefinition };

/** Whether a description the other agent sent can become a tool. The
 *  other agent wrote it, so it is checked before a tool is built from it:
 *  the name must be the one asked for and a name a tool may have, and no
 *  two parameters may share a name. */
function isUsable(tool: WireTool, asked: string, maxNameLength: number): boolean {
  const names = tool.params.map((param) => param.name);
  const repeated = names.some((name, index) => names.indexOf(name) !== index);
  return tool.name === asked && !repeated && toolNameProblem(tool.name, maxNameLength) === null;
}

/** Asks the other agent for one tool's full description. */
export async function describeTool(
  deps: AgentClientDeps,
  held: HeldConnection,
  name: string,
  maxNameLength: number,
): Promise<Described | ClientFailure> {
  const { address } = held;
  const answer = await send(deps, address, {
    method: "GET",
    path: `/tools/${encodeURIComponent(name)}`,
    limitMs: HANDSHAKE_LIMIT_MS,
    held,
  });
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  if (answer.kind === "reply" && answer.status === 404) {
    return notOffered(address, name);
  }
  const tool = parsed(answer, wireToolSchema);
  if (tool === null || !isUsable(tool, name, maxNameLength)) {
    return fail(`The agent at \`${address}\` sent a tool description this version cannot read.`);
  }
  return { success: true, definition: fromWireTool(tool) };
}

export type Called = { success: true; value: unknown };

/** The request a call sends. The chat endpoint has a route of its own. A
 *  call has no total limit: its reply has the silence limit. */
function callRequest(toolName: string, args: Record<string, unknown>): RequestOptions {
  if (toolName === CHAT_TOOL_NAME) {
    return { method: "POST", path: "/chat", body: args };
  }
  const path = `/call/${encodeURIComponent(toolName)}`;
  return { method: "POST", path, body: { args } };
}

/** The error text of a reply that refused the request itself, such as
 *  arguments of the wrong type. The calling model can act on it. */
function refusalText(answer: Answer): string | null {
  if (answer.kind !== "reply" || answer.status === 200) {
    return null;
  }
  const refused = errorReplySchema.safeParse(answer.body);
  return refused.success ? refused.data.error : null;
}

const unreadableReply = (address: string): ClientFailure =>
  fail(`The agent at \`${address}\` sent a reply this version cannot read.`);

/** The other agent's reply to a call, when it sent one. A failure when
 *  the request did not get that far. */
type ReplyRead = { reply: CallReply } | ClientFailure;

/** What a plain JSON answer to a call says. */
function replyToCall(answer: Answer, address: string, toolName: string): ReplyRead {
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  if (answer.kind === "reply" && answer.status === 404 && toolName !== CHAT_TOOL_NAME) {
    return notOffered(address, toolName);
  }
  const refused = refusalText(answer);
  if (refused !== null) {
    return fail(refused);
  }
  const reply = parsed(answer, callReplySchema);
  return reply === null ? unreadableReply(address) : { reply };
}

/** Calls one of the other agent's tools, or sends it a chat message. */
export async function callTool(
  deps: AgentClientDeps,
  held: HeldConnection,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Called | ClientFailure> {
  const { address } = held;
  const answer = await send(deps, address, { ...callRequest(toolName, args), held });
  const read = replyToCall(answer, address, toolName);
  if ("success" in read) {
    return read;
  }
  const { reply } = read;
  return reply.success ? { success: true, value: reply.value } : fail(reply.error);
}

/** Tells the other agent which tools this program lends it. Null when it
 *  took them. An agent built before caller tools has no such route and
 *  answers 404, which is a failure here: the program asked to lend tools,
 *  and a connection that silently lent none would mislead it. */
async function registerCallerTools(
  deps: AgentClientDeps,
  held: HeldConnection,
  tools: WireCallerTool[],
): Promise<ClientFailure | null> {
  const { address } = held;
  const body: CallerToolsRequest = { tools };
  const answer = await send(deps, address, {
    method: "POST",
    path: "/caller-tools",
    limitMs: HANDSHAKE_LIMIT_MS,
    held,
    body,
  });
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  if (answer.kind === "reply" && answer.status === 204) {
    return null;
  }
  if (answer.kind === "reply" && answer.status === 404) {
    return fail(`The agent at \`${address}\` does not take caller tools.`);
  }
  return fail(refusalText(answer) ?? `The agent at \`${address}\` did not take the caller tools.`);
}

/** How a call that may ask for caller tools stands after one reply: it
 *  ended with a value, or the other agent's run paused and asks this
 *  program to run some of the tools it lends. */
export type CallStep =
  | { success: true; done: true; value: unknown }
  | { success: true; done: false; call: string; requests: CallerToolRequest[] };

/** What one reply of such a call says. */
function stepOf(read: ReplyRead, answer: Answer, address: string): CallStep | ClientFailure {
  // The request for tools is looked for first, and only in a reply the
  // ordinary schema does not read: a tool's own value is always under
  // `value`, so it cannot be taken for one.
  const asking = parsed(answer, callerToolsReplySchema);
  if (asking !== null && !("reply" in read)) {
    const { call, requests } = asking.callerTools;
    const ids = requests.map((request) => request.id);
    if (ids.some((id, index) => ids.indexOf(id) !== index)) {
      return fail(`The agent at \`${address}\` asked for two caller tools under one id.`);
    }
    return { success: true, done: false, call, requests };
  }
  if ("success" in read) {
    return read;
  }
  const { reply } = read;
  return reply.success ? { success: true, done: true, value: reply.value } : fail(reply.error);
}

/** Calls one of the other agent's tools over a connection this program
 *  lends tools on. */
export async function startCall(
  deps: AgentClientDeps,
  held: HeldConnection,
  toolName: string,
  args: Record<string, unknown>,
): Promise<CallStep | ClientFailure> {
  const { address } = held;
  const answer = await send(deps, address, { ...callRequest(toolName, args), held });
  return stepOf(replyToCall(answer, address, toolName), answer, address);
}

/** Posts the results of the caller tools a reply asked for, and reads the
 *  call's next reply. Like a call, it has no limit on its total time. */
export async function answerCallerTools(
  deps: AgentClientDeps,
  held: HeldConnection,
  body: CallerToolAnswersRequest,
): Promise<CallStep | ClientFailure> {
  const { address } = held;
  const answer = await send(deps, address, {
    method: "POST",
    path: "/caller-tool-answers",
    held,
    body,
  });
  if (answer.kind === "reply" && answer.status === 404) {
    return fail(`The agent at \`${address}\` is no longer waiting for that answer. Ask again.`);
  }
  // A reply that broke off, or never came, leaves the outcome unknown:
  // the other agent may have carried on. Nothing is sent again.
  return stepOf(replyToCall(answer, address, CHAT_TOOL_NAME), answer, address);
}

/** Asks the other agent for scopes on this connection, and returns the
 *  ones it granted. Its policy or its owner decides, so this has no total
 *  limit, as a call has none. An agent built before scopes answers 404,
 *  which grants none and is no failure. A scope that was not asked for, or
 *  that this version does not know, is never taken from the reply. */
export async function requestScopes(
  deps: AgentClientDeps,
  held: HeldConnection,
  scopes: string[],
): Promise<{ success: true; scopes: string[] } | ClientFailure> {
  const { address } = held;
  const answer = await send(deps, address, {
    method: "POST",
    path: "/scopes",
    held,
    body: { scopes },
  });
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  if (answer.kind === "reply" && answer.status === 404) {
    return { success: true, scopes: [] };
  }
  const reply = parsed(answer, scopesReplySchema);
  if (reply === null) {
    return unreadableReply(address);
  }
  const granted = reply.scopes.filter((scope) => scopes.includes(scope) && isKnownScope(scope));
  return { success: true, scopes: granted };
}

/** Sends the other agent this run's chain outcome for one interrupt it
 *  asked about. Returns whether the other agent took it, which it says
 *  with a 204. False for any other reply, such as the 404 of a run that
 *  no longer waits, and when nothing answered. It never throws. */
export async function sendDecision(
  deps: AgentClientDeps,
  held: HeldConnection,
  decision: DecisionRequest,
): Promise<boolean> {
  try {
    const answer = await send(deps, held.address, {
      method: "POST",
      path: "/decisions",
      limitMs: HANDSHAKE_LIMIT_MS,
      held,
      body: decision,
    });
    return answer.kind === "reply" && answer.status === 204;
  } catch {
    // The run was cancelled while this was sent. Its call is dropped too,
    // which tells the other agent that no decision is coming.
    return false;
  }
}

// ── A call whose reply is a stream ──
// A connection that holds `parent` is answered with lines: what the other
// agent's run does as it does it, and then how the call ended.

/** What a call over a connection that holds `parent` adds to its request. */
export type ParentHeaders = {
  /** The callbacks this run has registered, so only those events are
   *  sent. Undefined asks for every one but `onLog`, and an empty list
   *  for none. */
  callbacks?: string[];
  /** This run's trace id. The other agent's run takes an id that starts
   *  with it (`servedRunId`), so its logs are found from this one. */
  trace?: string;
};

export type CallToOpen = ParentHeaders & { tool: string; args: Record<string, unknown> };
export type AnswersToOpen = ParentHeaders & { answers: WireHeldAnswer[] };

/** How a reply ended: its `result` or `interrupted` line, or why it had
 *  neither. */
export type CallEnding = StreamLine | ClientFailure;

/** Whether a reply ended with neither of the two lines that end one. */
export function isCallFailure(ending: CallEnding): ending is ClientFailure {
  return !("type" in ending);
}

export type OpenCall = {
  /** Each line that is not the last, in order, as it arrives. A
   *  `callback` or usage line that cannot be read is skipped. Keep
   *  reading: the silence limit counts from the last chunk read, so a
   *  reader that waits on a line for longer than the limit fails the call
   *  (`replyLimit.ts`). */
  lines: AsyncIterable<StreamLine>;
  /** The `result` or `interrupted` line, or a failure when the reply
   *  ended with neither. It settles once `lines` has been read to its
   *  end. It rejects only when the run itself was cancelled. */
  end: Promise<CallEnding>;
  /** Drops the request, which stops the other agent's run. */
  drop: () => void;
};

/** The rejection the other run is sent for an `interrupt` line whose id
 *  could be read and whose body could not. */
export const UNREADABLE_INTERRUPT = "The caller could not read this interrupt.";

function parentHeaders(headers: ParentHeaders): Record<string, string> {
  const sent: Record<string, string> = {};
  if (headers.callbacks !== undefined) {
    sent[CALLBACKS_HEADER] = headers.callbacks.join(",");
  }
  if (headers.trace !== undefined) {
    sent[TRACE_HEADER] = headers.trace;
  }
  return sent;
}

/** One request whose reply may be a stream, while it is read. */
type OpenRequest = {
  deps: AgentClientDeps;
  held: HeldConnection;
  /** Ends the wait. */
  limit: ReplyLimit;
  /** Aborted by `drop`, and when the reply has been read. */
  dropped: AbortController;
};

/** Why reading stopped, for an error that is not the run's own cancel. */
function brokenOff(open: OpenRequest, error: unknown): ClientFailure {
  const { address } = open.held;
  if (error instanceof LineTooLong) {
    return fail(`The agent at \`${address}\` sent a reply that is too large to read.`);
  }
  if (open.dropped.signal.aborted) {
    return fail(`The call to the agent at \`${address}\` was dropped.`);
  }
  if (open.limit.signal.aborted) {
    return limitFailure(open.limit.kind, address);
  }
  return cutOff(address);
}

/** Reads the lines of a streamed reply. Returns how the reply ended once
 *  it has, having yielded every line before that. */
async function* readStream(
  open: OpenRequest,
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<StreamLine, CallEnding> {
  const { deps, held } = open;
  for await (const text of textLines(body, STREAM_LINE_MAX_BYTES)) {
    const read = readLine(text);
    if (read.kind === "unreadableInterrupt") {
      // The other run waits on this interrupt. Skipping the line would
      // leave it waiting until the request closed.
      const outcome: WireHandlerChainOutcome = { kind: "rejected", value: UNREADABLE_INTERRUPT };
      void sendDecision(deps, held, { interruptId: read.interruptId, outcome });
    } else if (read.kind === "unreadable") {
      return read.what === "reply"
        ? unreadableReply(held.address)
        : fail(`The agent at \`${held.address}\` sent an interrupt this version cannot read.`);
    } else if (read.kind === "line" && endsTheReply(read.line)) {
      return read.line;
    } else if (read.kind === "line") {
      yield read.line;
    }
  }
  return cutOff(held.address);
}

function streamedCall(open: OpenRequest, body: ReadableStream<Uint8Array>): OpenCall {
  let settle: (ending: CallEnding) => void = () => {};
  let refuse: (error: unknown) => void = () => {};
  let settled = false;
  const end = new Promise<CallEnding>((resolve, reject) => {
    settle = (ending) => {
      settled = true;
      resolve(ending);
    };
    refuse = reject;
  });
  // A reader that stops at the first failure never awaits `end`. Its
  // rejection must not count as unhandled.
  end.catch(() => {});

  async function* lines(): AsyncGenerator<StreamLine> {
    try {
      settle(yield* readStream(open, body));
    } catch (error) {
      if (open.deps.signal.aborted) {
        settled = true;
        refuse(error);
      } else {
        settle(brokenOff(open, error));
      }
    } finally {
      // The reader stopped early, which drops the call.
      if (!settled) {
        open.dropped.abort();
        settle(brokenOff(open, null));
      }
      // Nothing more is read, so the request is closed.
      open.dropped.abort();
      open.limit.stop();
    }
  }
  const drop = () => {
    open.dropped.abort();
    open.limit.stop();
  };
  return { lines: lines(), end, drop };
}

/** A reply that was plain JSON, as an `OpenCall` with no lines. */
function plainCall(read: ReplyRead): OpenCall | ClientFailure {
  if ("success" in read) {
    return read;
  }
  const result: StreamLine = { type: "result", reply: read.reply };
  return { lines: (async function* () {})(), end: Promise.resolve(result), drop: () => {} };
}

function isStream(response: Response): boolean {
  const type = response.headers.get("Content-Type") ?? "";
  return response.status === 200 && type.startsWith(STREAM_CONTENT_TYPE) && response.body !== null;
}

/** Sends a request whose reply may be a stream. `plain` reads a reply
 *  that is not one: an agent built before scopes, or one that gave this
 *  connection none, answers with plain JSON. */
async function openStream(
  deps: AgentClientDeps,
  options: RequestOptions & { held: HeldConnection },
  plain: (answer: Answer) => ReplyRead,
): Promise<OpenCall | ClientFailure> {
  const { held } = options;
  const limit = limitFor(deps, options);
  const dropped = new AbortController();
  const signal = AbortSignal.any([deps.signal, limit.signal, dropped.signal]);
  let streams = false;
  let headersArrived = false;
  try {
    const response = await request(deps, held.address, { ...options, signal });
    headersArrived = true;
    if (isStream(response) && response.body !== null) {
      streams = true;
      return streamedCall({ deps, held, limit, dropped }, limit.read(response.body));
    }
    return plainCall(plain(await jsonAnswer(response, limit)));
  } catch (error) {
    if (deps.signal.aborted) {
      throw error;
    }
    return plainCall(plain(failedAnswer(limit, headersArrived)));
  } finally {
    // A stream is still being read. Its reader stops the limit when done.
    if (!streams) {
      limit.stop();
    }
  }
}

/** Calls a tool, or sends a chat message, and returns the reply as it
 *  arrives. For a connection that holds `parent`. */
export async function openCall(
  deps: AgentClientDeps,
  held: HeldConnection,
  call: CallToOpen,
): Promise<OpenCall | ClientFailure> {
  const options = { ...callRequest(call.tool, call.args), held };
  return openStream(deps, { ...options, headers: parentHeaders(call) }, (answer) =>
    replyToCall(answer, held.address, call.tool),
  );
}

/** What a plain JSON answer to `POST /answers` says. */
function replyToAnswers(answer: Answer, address: string): ReplyRead {
  const common = commonFailure(answer, address);
  if (common !== null) {
    return common;
  }
  // The run was answered already, was displaced by a later one, or its
  // program was restarted without it.
  if (answer.kind === "reply" && answer.status === 404) {
    return fail(`The agent at \`${address}\` is no longer waiting for that answer. Ask again.`);
  }
  const refused = refusalText(answer);
  if (refused !== null) {
    return fail(refused);
  }
  const reply = parsed(answer, callReplySchema);
  return reply === null ? unreadableReply(address) : { reply };
}

/** Answers every interrupt of a run that paused, and returns the reply as
 *  the run carries on. */
export async function openAnswers(
  deps: AgentClientDeps,
  held: HeldConnection,
  sent: AnswersToOpen,
): Promise<OpenCall | ClientFailure> {
  const options: RequestOptions & { held: HeldConnection } = {
    method: "POST",
    path: "/answers",
    held,
    body: { answers: sent.answers },
    headers: parentHeaders(sent),
  };
  return openStream(deps, options, (answer) => replyToAnswers(answer, held.address));
}
