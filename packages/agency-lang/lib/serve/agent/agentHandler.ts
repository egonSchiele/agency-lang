// Serves a program's `public` nodes to other agents: Connect, List,
// Describe, and Call. Each message is a fresh run. The caller is never
// sent a checkpoint, and is sent an interrupt only when its connection
// holds the `parent` scope: its runs then have it as their parent
// (`callerPauses.ts`). A failure a tool returns is sent as written, and an
// exception a tool's body threw is such a failure. See
// docs/dev/hosting/agent-connections.md.
import type { z } from "zod";
import type { AgencyFunction } from "../../runtime/agencyFunction.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import { checkPolicyExplicit, type Policy, type PolicyDirs } from "../../runtime/policy.js";
import { isFailure, isSuccess } from "../../runtime/result.js";
import { _describeLearnedFunctions } from "../../stdlib/learnFunctions.js";
import type { Logger } from "../../logger.js";
import type {
  ConnectionCredentials,
  ConnectionStore,
  StoredConnection,
} from "./connectionStore.js";
import {
  CHAT_TOOL_NAME,
  DECLINED_ERROR,
  PROTOCOL_VERSION,
  callRequestSchema,
  connectRequestSchema,
  type CallReply,
  type Caller,
  type ConnectReply,
  type ErrorReply,
  type CheckReply,
  type ListReply,
  type WireTool,
} from "../../runtime/connections/messages.js";
import { toWireTool } from "../../runtime/connections/wireTool.js";
import { OFFERED_CALL_NODE } from "../../runtime/blockNames.js";
import { CALL_LIMIT_MS } from "../../runtime/connections/agentClient.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import { CHAT_AS_A_TOOL, createChat } from "./agentChat.js";
import { createCallerChannels } from "./callerChannel.js";
import { createCallerParents, keepForCaller, type CallerParent } from "./callerPauses.js";
import { createCallerRoutes } from "./callerRoutes.js";
import {
  createPausedCalls,
  type AnswerOutcome,
  type CallerWait,
  type OnPausedCallEnded,
  type OnUnansweredInterrupts,
  type PausedCalls,
} from "./pausedCalls.js";
import type { ServedIdentity } from "./identity.js";
import { checkOffered } from "./offeredTools.js";
import { keyStillHolds, misusesListKey, provesName, type HeldKeys } from "./provesName.js";
import {
  NOT_APPROVED,
  badRequest,
  bytesReply,
  errorText,
  issuesOf,
  reply,
  type AgentReply,
} from "./replies.js";

export type AgentRequest = {
  method: string;
  path: string;
  body: unknown;
  /** The connection id and secret, from the request's headers. */
  connection?: ConnectionCredentials;
  /** Where the request came from. An app behind a reverse proxy must pass
   *  the caller's own address here. If it passes the proxy's, a policy
   *  rule that matches on `address` matches the proxy. */
  address: string;
  /** Aborted when the caller's connection closes. A call that is waiting
   *  for its owner's answer is dropped then, and a later answer runs
   *  nothing. An app with its own listener passes its own signal.
   *  Required: a call waits for as long as its caller does, so this is
   *  the only thing that ends a wait for a caller that has gone. */
  signal: AbortSignal;
  /** Called when a tool or a chat turn starts to run. Every reply after
   *  that is a 200, so a listener may send its headers then and keep the
   *  reply alive while the run works or waits for its owner
   *  (`keptAliveReply.ts`). A request that is refused never calls it.
   *  Called with `"stream"` when the reply will be a stream of lines, so
   *  the headers a listener sends early name the right type. */
  onRunStarted?: (reply?: "stream") => void;
  /** Writes one line of a reply that is a stream: the line as JSON, then
   *  a newline, with `Content-Type: application/x-ndjson`. The handler
   *  calls it only for a caller that holds the `parent` scope. A listener
   *  that passes none can send no stream, so no run it starts has its
   *  caller as parent, and every reply is as it was before scopes. */
  writeLine?: (line: unknown) => void;
  /** How many bytes of the reply are written and not yet sent. With it,
   *  a caller that reads slowly loses events and the server's memory
   *  stays bounded. */
  unsentBytes?: () => number;
  /** The request's `x-agency-callbacks` header, as it was sent. */
  callbacks?: string;
  /** The request's `x-agency-trace` header, as it was sent. */
  trace?: string;
};

export type { AgentReply };
export type AgentHandler = (request: AgentRequest) => Promise<AgentReply>;

/** The compiled program, as the handler uses it. */
export type AgentProgram = {
  publicNodes: string[];
  runNode: (
    nodeName: string,
    data: Record<string, unknown>,
    invocation: InvocationOptions,
  ) => Promise<ServedInvocationOutcome<unknown>>;
  /** Resumes a run of this program that paused on interrupts. */
  respondToInterrupts: (
    interrupts: Interrupt[],
    responses: InterruptResponse[],
    options: { invocation: InvocationOptions },
  ) => Promise<ServedInvocationOutcome<unknown>>;
  hasInterrupts: (data: unknown) => boolean;
  /** The prelude's `_grantScopes`, which raises `std::connectionScope`
   *  for a caller that asks for a scope (`scopes.ts`). Absent when the
   *  program loaded a standard library from before scopes: it then gives
   *  none. */
  grantScopes?: AgencyFunction;
};

/** What `createAgentHandler` returns. */
export type AgentHandle = {
  /** Answers one request from another agent. */
  handle: AgentHandler;
  /** Answers the interrupts a paused call is waiting on, with one response
   *  for each. Pass the `interrupts` that `onUnansweredInterrupts` was
   *  given. */
  respondToInterrupts: (
    interrupts: Interrupt[],
    responses: InterruptResponse[],
  ) => Promise<AnswerOutcome>;
  /** Whether a caller is still waiting on these interrupts. False once
   *  they were answered, or the caller gave up. */
  isWaiting: (interrupts: Interrupt[]) => boolean;
};

export type AgentHandlerConfig = {
  program: AgentProgram;
  /** Checks incoming connections, and is the root policy of every run. */
  policy: Policy;
  /** Each known caller's key, or a hash of it, by name. These are the
   *  host's own two objects, not copies: they are read at every Connect
   *  and on every message, so a host adds and removes a caller's key
   *  while the handler runs. */
  heldKeys: HeldKeys;
  store: ConnectionStore;
  /** Who the agent says it is. Connect's reply carries it, and
   *  `GET /avatar` serves its picture. With none, Connect's reply is what
   *  it was before agents had identities. Read at every Connect, so
   *  `listen` can set the name once it knows which one the list gave it. */
  identity?: ServedIdentity;
  logger: Logger;
  dirs: PolicyDirs;
  /** Told when a tool or a chat turn pauses on an interrupt nobody
   *  settled. Absent means nobody can be asked, and it is rejected. */
  onUnansweredInterrupts?: OnUnansweredInterrupts;
  /** Told when a paused call the host was told about ends with no answer:
   *  the caller left, or the wait limit passed. */
  onPausedCallEnded?: OnPausedCallEnded;
  /** How long after its request arrived a paused call is kept. Defaults to
   *  the caller's own limit. */
  waitLimitMs?: number;
};

type Route =
  | { kind: "check" }
  | { kind: "avatar" }
  | { kind: "list" }
  | { kind: "chat" }
  | { kind: "scopes" }
  | { kind: "decisions" }
  | { kind: "answers" }
  | { kind: "describe"; tool: string }
  | { kind: "call"; tool: string };

const TOOLS_NODE = "tools";
const DESCRIBE_ROUTE = /^\/tools\/([^/]+)$/;
const CALL_ROUTE = /^\/call\/([^/]+)$/;

const DECLINED: ErrorReply = { error: DECLINED_ERROR };
const NO_CONNECTION: ErrorReply = { error: "This request has no valid connection." };
const UNREADABLE_TOOLS: ErrorReply = { error: "This agent's tool list could not be read." };
const NOT_FOUND: ErrorReply = { error: "Not found" };
const CONNECTED: CheckReply = { connected: true };
const CHECK_ROUTE = "/connection";
const AVATAR_ROUTE = "/avatar";
const NO_PICTURE: ErrorReply = { error: "This agent has no picture." };
const TOOL_FAILED = "The tool failed.";

const notOffered = (name: string): AgentReply =>
  reply(404, { error: `This agent does not offer a tool named ${name}.` });

/** The tool name in a route, or null when it is not valid
 *  percent-encoding. The caller wrote it, so it must not throw. */
function decodedName(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    // Not valid percent-encoding, so it names no tool.
    return null;
  }
}

/** How long this request's caller has waited, and how to learn that it
 *  left. */
function waitOf(request: AgentRequest): CallerWait {
  const { writeLine, unsentBytes, callbacks, trace } = request;
  return {
    signal: request.signal,
    receivedAt: Date.now(),
    onRunStarted: request.onRunStarted,
    stream: writeLine === undefined ? undefined : { writeLine, unsentBytes, callbacks, trace },
  };
}

/** The routes with a fixed path, by method and path. */
const FIXED_ROUTES: Record<string, Route> = {
  [`GET ${CHECK_ROUTE}`]: { kind: "check" },
  [`GET ${AVATAR_ROUTE}`]: { kind: "avatar" },
  "GET /tools": { kind: "list" },
  "POST /chat": { kind: "chat" },
  "POST /scopes": { kind: "scopes" },
  "POST /decisions": { kind: "decisions" },
  "POST /answers": { kind: "answers" },
};

function routeOf(method: string, path: string): Route | null {
  const fixed = `${method} ${path}`;
  if (Object.hasOwn(FIXED_ROUTES, fixed)) {
    return FIXED_ROUTES[fixed];
  }
  const describeMatch = method === "GET" ? path.match(DESCRIBE_ROUTE) : null;
  const callMatch = method === "POST" ? path.match(CALL_ROUTE) : null;
  const match = describeMatch ?? callMatch;
  const tool = match ? decodedName(match[1]) : null;
  if (tool === null) {
    return null;
  }
  return { kind: describeMatch ? "describe" : "call", tool };
}

type CheckedArgs = { args: Record<string, unknown> } | { problem: string };

/** The caller's arguments under each parameter's own name, or what is
 *  wrong with them. Another agent wrote them, so they are checked here,
 *  before the tool runs:
 *
 *  - An alias is renamed to its parameter, as it is for any call from
 *    outside the program.
 *  - A name the tool does not take is refused. That includes an argument
 *    the program bound with `.partial(...)`, which a caller must not set.
 *  - The values are checked against the tool's own schema. */
function checkedArgs(tool: AgencyFunction, sent: Record<string, unknown>): CheckedArgs {
  const params = tool.getUnboundParams();
  const args: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(sent)) {
    const param = params.find((each) => each.name === name || each.aliases?.includes(name));
    if (!param) {
      return { problem: `${name}: ${tool.name} takes no argument by that name` };
    }
    args[param.name] = value;
  }
  const schema = tool.toolDefinition?.schema as { safeParse?: unknown } | undefined;
  if (typeof schema?.safeParse !== "function") {
    return { args };
  }
  const checked = (schema as z.ZodType).safeParse(args);
  return checked.success ? { args } : { problem: issuesOf(checked.error) };
}

function listOf(tools: AgencyFunction[], chat: boolean): ListReply {
  return {
    offered: tools.map((tool) => ({
      name: tool.name,
      description: tool.toolDefinition?.description ?? "",
    })),
    chat,
  };
}

/** One tool's full description. Throws when the tool has no schema a
 *  model can be given. */
function describedTool(tool: AgencyFunction): WireTool {
  const definition = _describeLearnedFunctions([tool], [tool.name])[0];
  // The schema already leaves out an argument the program bound with
  // `.partial(...)`. The parameter list must leave it out too.
  const unbound = tool.getUnboundParams().map((param) => param.name);
  const params = definition.params.filter((param) => unbound.includes(param.name));
  return toWireTool({ ...definition, params });
}

/** What a finished tool run becomes on the wire. The reason for a refusal
 *  goes to the log, never to the caller. */
function callReplyFor(
  name: string,
  outcome: ServedInvocationOutcome<unknown>,
  program: AgentProgram,
  logger: Logger,
): CallReply {
  if (outcome.status === "threw") {
    logger.error(`tool ${name} threw: ${String(outcome.error)}`);
    return { success: false, error: TOOL_FAILED };
  }
  // The tool ran inside the compiler's node, so the node's result holds it.
  const value = (outcome.value as { data?: unknown } | undefined)?.data;
  if (program.hasInterrupts(value)) {
    // A paused run is held and answered before it gets here, so this
    // should not happen. If it ever does, the interrupts carry a
    // checkpoint, and they stay here.
    logger.error(`tool ${name} returned interrupts, which were not sent`);
    return { success: false, error: NOT_APPROVED };
  }
  if (!isFailure(value)) {
    return { success: true, value: isSuccess(value) ? value.value : value };
  }
  if (value.rejected) {
    // The rejection's own message can name the effect, so it stays here.
    logger.error(`tool ${name} was not approved: ${errorText(value.error)}`);
    return { success: false, error: NOT_APPROVED };
  }
  // Any other failure is sent as written. That includes the message of an
  // exception the tool's body threw: the runtime turns one into a failure
  // that nothing here can tell from `failure("no workouts")`. See "What
  // a caller is sent" in the dev doc.
  return { success: false, error: errorText(value.error) };
}

/** The functions the `tools` node offers this caller, or null when the
 *  list cannot be used. The reason goes to the log, never to the caller. */
async function offeredTools(
  caller: Caller,
  program: AgentProgram,
  invocation: InvocationOptions,
  logger: Logger,
): Promise<AgencyFunction[] | null> {
  const outcome = await program.runNode(TOOLS_NODE, { caller }, invocation);
  if (outcome.status === "threw") {
    logger.error(`tools node threw: ${String(outcome.error)}`);
    return null;
  }
  const data = (outcome.value as { data?: unknown } | undefined)?.data;
  if (program.hasInterrupts(data)) {
    // The owner is not asked here. This node runs for List and Describe as
    // well as Call, and it exists to pick tools from the caller's name. So
    // the checkpoint is dropped.
    const effects = (data as { effect?: string }[]).map((each) => each.effect).join(", ");
    logger.error(`tools node raised an interrupt nobody answered: ${effects}`);
    return null;
  }
  if (isFailure(data)) {
    logger.error(`tools node failed: ${errorText(data.error)}`);
    return null;
  }
  const checked = checkOffered(data);
  if ("problem" in checked) {
    logger.error(`tool list refused: ${checked.problem}`);
    return null;
  }
  return checked.tools;
}

/** Connect's reply for a connection just made. */
function connectReplyFor(
  made: ConnectionCredentials,
  identity: ServedIdentity | undefined,
): ConnectReply {
  const body: ConnectReply = { agency: PROTOCOL_VERSION, id: made.id, secret: made.secret };
  // Left out with no identity, so the reply is then exactly what an agent
  // built before identities sends.
  if (identity) {
    body.agent = identity.identity;
  }
  return body;
}

/** The agent's picture, as the bytes its file held when the handler was
 *  made. */
function avatarReply(identity: ServedIdentity | undefined): AgentReply {
  const picture = identity?.avatar ?? null;
  const info = identity?.identity.avatar ?? null;
  if (picture === null || info === null) {
    return reply(404, NO_PICTURE);
  }
  return bytesReply(info.type, picture);
}

/** Who may connect, and who may stay connected. */
type Door = {
  connect: (request: AgentRequest) => Promise<AgentReply>;
  stillWelcome: (connection: StoredConnection) => boolean;
};

function createDoor(config: AgentHandlerConfig): Door {
  const { policy, heldKeys: held, store, dirs } = config;

  /** Whether the serving policy approves a connection from this caller.
   *  Checked as data: no run exists when a connection is made, so there is
   *  nowhere to raise an interrupt. A `"*"` rule matches this as it
   *  matches any effect. */
  function admits(caller: Caller): boolean {
    const decision = checkPolicyExplicit(
      policy,
      {
        effect: "std::incomingConnection",
        message: `${caller.name} wants to connect.`,
        data: caller,
        origin: "",
      },
      dirs,
    );
    return decision?.type === "approve";
  }

  /** Whether a stored connection would still be made today. A connection
   *  outlives the server that made it, and the keys and the policy can
   *  change in between. A caller let in by a key that is gone or changed,
   *  and a caller the policy no longer approves, must connect again. */
  function stillWelcome(connection: StoredConnection): boolean {
    return keyStillHolds(held, connection.caller, connection.keyHash) && admits(connection.caller);
  }

  async function connect(request: AgentRequest): Promise<AgentReply> {
    const parsed = connectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest("Not a connect request", issuesOf(parsed.error));
    }
    const { name, key, callback } = parsed.data;
    if (misusesListKey(held, name, key)) {
      return reply(403, DECLINED);
    }
    const match = provesName(held, name, key);
    const caller: Caller = {
      name,
      verified: match?.by === "name",
      sameUser: match?.by === "list",
      address: request.address,
      callback: callback ?? null,
    };
    if (!admits(caller)) {
      return reply(403, DECLINED);
    }
    const made = await store.create(caller, match?.keyHash ?? null);
    return reply(200, connectReplyFor(made, config.identity));
  }

  return { connect, stillWelcome };
}

/** What runs a tool: the program, and where a run of it that pauses goes. */
type ToolRunner = {
  program: AgentProgram;
  pausedCalls: PausedCalls;
  /** The options every run gets: the serving policy. */
  invocation: InvocationOptions;
  logger: Logger;
};

/** Runs a tool another agent called, to its reply. With a `parent`, the
 *  caller is the run's parent and the reply is a stream. */
async function runTool(
  runner: ToolRunner,
  called: {
    tool: AgencyFunction;
    args: Record<string, unknown>;
    caller: Caller;
    wait: CallerWait;
    parent: CallerParent | null;
  },
): Promise<AgentReply> {
  const { program, pausedCalls, logger } = runner;
  const { tool, caller, wait, parent } = called;
  if (parent === null) {
    wait.onRunStarted?.();
  } else {
    wait.onRunStarted?.("stream");
  }
  const finish = (outcome: ServedInvocationOutcome<unknown>): AgentReply => {
    const result = callReplyFor(tool.name, outcome, program, logger);
    return parent === null ? reply(200, result) : parent.end({ type: "result", reply: result });
  };
  try {
    // Inside the compiler's node, so an interrupt nobody settled pauses
    // the run the ordinary way and the owner can be asked.
    const first = await program.runNode(
      OFFERED_CALL_NODE,
      { tool, args: called.args },
      parent?.invocation ?? runner.invocation,
    );
    return await pausedCalls.settle(
      {
        ...wait,
        caller,
        call: { type: "tool", name: tool.name },
        finish,
        dropWhenRejected: false,
        invocation: parent?.invocation,
        parentConnection: parent?.connectionId,
      },
      first,
    );
  } finally {
    parent?.close();
  }
}

/** The parts that serve a run: built once for a handler. */
function createRunners(config: AgentHandlerConfig) {
  const { program, policy, store, logger } = config;
  const invocation: InvocationOptions = { policy };
  const waitLimitMs = config.waitLimitMs ?? CALL_LIMIT_MS;
  const channels = createCallerChannels(logger);
  const parents = createCallerParents({ channels, invocation, waitLimitMs });
  const pausedCalls = createPausedCalls({
    hasInterrupts: program.hasInterrupts,
    // The policy again: a checkpoint holds no handlers, so a resume that
    // left it out would run the rest of the call under no policy. A run
    // started with options of its own is resumed with those.
    resume: (interrupts, responses, run) =>
      program.respondToInterrupts(interrupts, responses, {
        invocation: run.invocation ?? invocation,
      }),
    storeForCaller: keepForCaller(store, logger),
    onUnansweredInterrupts: config.onUnansweredInterrupts,
    onPausedCallEnded: config.onPausedCallEnded,
    waitLimitMs,
    logger,
  });
  const chat = createChat({ program, store, logger, invocation, pausedCalls, parents });
  const callerRoutes = createCallerRoutes({
    program,
    store,
    pausedCalls,
    channels,
    parents,
    invocation,
    logger,
    asOnlyChat: chat.asOnlyChat,
    replyFor: ({ call, connection, outcome }) =>
      call.type === "tool"
        ? callReplyFor(call.name, outcome, program, logger)
        : chat.finished(connection, outcome),
  });
  return { invocation, parents, pausedCalls, chat, callerRoutes };
}

export function createAgentRequestHandler(config: AgentHandlerConfig): AgentHandle {
  const { program, store, logger } = config;
  const offersChat = program.publicNodes.includes(CHAT_TOOL_NAME);
  const door = createDoor(config);
  const { invocation, parents, pausedCalls, chat, callerRoutes } = createRunners(config);

  // The `tools` node never has a parent: it runs for List and Describe as
  // well as Call, and it decides what a caller is offered.
  const offeredTo = (caller: Caller) => offeredTools(caller, program, invocation, logger);

  function describe(tool: AgencyFunction): AgentReply {
    let described: WireTool;
    try {
      described = describedTool(tool);
    } catch (error) {
      logger.error(`tool ${tool.name} cannot be described: ${String(error)}`);
      return reply(500, UNREADABLE_TOOLS);
    }
    return reply(200, described);
  }

  async function call(
    tool: AgencyFunction,
    connection: StoredConnection,
    body: unknown,
    wait: CallerWait,
  ): Promise<AgentReply> {
    const parsed = callRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a call request", issuesOf(parsed.error));
    }
    const checked = checkedArgs(tool, parsed.data.args);
    if ("problem" in checked) {
      return badRequest(`Not valid arguments for ${tool.name}`, checked.problem);
    }
    return runTool(
      { program, pausedCalls, invocation, logger },
      {
        tool,
        args: checked.args,
        caller: connection.caller,
        wait,
        parent: parents(connection, wait),
      },
    );
  }

  /** The connection a request names, when it is known, its secret is
   *  right, and it would still be made today. */
  async function connectionOf(request: AgentRequest): Promise<StoredConnection | null> {
    if (!request.connection) {
      return null;
    }
    const connection = await store.open(request.connection.id, request.connection.secret);
    if (connection === null || door.stillWelcome(connection)) {
      return connection;
    }
    // Its caller can no longer reach it, so nobody could answer its
    // paused runs.
    await store.removePausedRuns(connection.id);
    return null;
  }

  const handle: AgentHandler = async (request) => {
    const wait = waitOf(request);
    if (request.method === "POST" && request.path === "/connect") {
      return door.connect(request);
    }
    const route = routeOf(request.method, request.path);
    if (route === null) {
      return reply(404, NOT_FOUND);
    }
    const connection = await connectionOf(request);
    if (connection === null) {
      return reply(401, NO_CONNECTION);
    }
    // Check answers from the connection alone. It runs no node, so a
    // caller can ask it often, and a slow `tools` node cannot delay it.
    if (route.kind === "check") {
      return reply(200, CONNECTED);
    }
    // So does the picture: it is the same for every caller.
    if (route.kind === "avatar") {
      return avatarReply(config.identity);
    }
    if (route.kind === "chat") {
      return chat.message(connection, request.body, wait);
    }
    if (route.kind === "scopes" || route.kind === "decisions" || route.kind === "answers") {
      return callerRoutes(route.kind, connection, request.body, wait);
    }
    // The chat endpoint is reached under the name `chat`, and no tool may
    // have that name, so it is described here and never looked up.
    if (route.kind !== "list" && route.tool === CHAT_TOOL_NAME) {
      const described = route.kind === "describe" && offersChat;
      return described ? reply(200, CHAT_AS_A_TOOL) : notOffered(CHAT_TOOL_NAME);
    }
    // `tools` runs again for every message, and a tool is looked up in what
    // it returned for this caller just now. A caller can only list,
    // describe, or run what it is offered at this moment.
    const tools = await offeredTo(connection.caller);
    if (tools === null) {
      return reply(500, UNREADABLE_TOOLS);
    }
    if (route.kind === "list") {
      return reply(200, listOf(tools, offersChat));
    }
    const tool = tools.find((each) => each.name === route.tool);
    if (!tool) {
      return notOffered(route.tool);
    }
    return route.kind === "describe" ? describe(tool) : call(tool, connection, request.body, wait);
  };

  return {
    handle,
    respondToInterrupts: pausedCalls.respondToInterrupts,
    isWaiting: pausedCalls.isWaiting,
  };
}
