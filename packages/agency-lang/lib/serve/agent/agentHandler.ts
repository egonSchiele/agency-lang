// Serves a program's `public` nodes to other agents: Connect, List,
// Describe, and Call. Each message is a fresh run. The caller is never
// sent an interrupt or a checkpoint. A failure a tool returns is sent as
// written, and an exception a tool's body threw is such a failure. See
// docs/dev/hosting/agent-connections.md.
import type { z } from "zod";
import type { AgencyFunction } from "../../runtime/agencyFunction.js";
import type {
  InvocationOptions,
  OwnerAnswer,
  UnsettledInterrupt,
} from "../../runtime/invocationOptions.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import { checkPolicyExplicit, type Policy, type PolicyDirs } from "../../runtime/policy.js";
import { isFailure, isSuccess } from "../../runtime/result.js";
import { _describeLearnedFunctions } from "../../stdlib/learnFunctions.js";
import type { Logger } from "../../logger.js";
import { constantTimeStringEqual } from "../http/auth.js";
import type {
  ConnectionCredentials,
  ConnectionStore,
  StoredConnection,
} from "./connectionStore.js";
import {
  CHAT_TOOL_NAME,
  PROTOCOL_VERSION,
  callRequestSchema,
  connectRequestSchema,
  type CallReply,
  type Caller,
  type ConnectReply,
  type ErrorReply,
  type ListReply,
  type WireTool,
} from "../../runtime/connections/messages.js";
import { toWireTool } from "../../runtime/connections/wireTool.js";
import { CHAT_AS_A_TOOL, createChat } from "./agentChat.js";
import { checkOffered } from "./offeredTools.js";
import { heldKeyHash, provesName } from "./provesName.js";
import {
  NOT_APPROVED,
  badRequest,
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
  runFunction: (
    fn: AgencyFunction,
    namedArgs: Record<string, unknown>,
    invocation: InvocationOptions,
  ) => Promise<ServedInvocationOutcome<unknown>>;
  hasInterrupts: (data: unknown) => boolean;
};

export type AgentHandlerConfig = {
  program: AgentProgram;
  /** Checks incoming connections, and is the root policy of every run. */
  policy: Policy;
  /** One key per known caller, by name. */
  keys: Record<string, string>;
  store: ConnectionStore;
  logger: Logger;
  dirs: PolicyDirs;
  /** Shows the owner one interrupt nothing settled and returns their
   *  answer. Absent means nobody can be asked, and it is refused. */
  askOwner?: (question: OwnerQuestion) => Promise<OwnerAnswer>;
};

/** One interrupt as the owner of the offering agent is shown it, with
 *  the caller whose call raised it. */
export type OwnerQuestion = UnsettledInterrupt & { caller: Caller };

type Route =
  | { kind: "list" }
  | { kind: "chat" }
  | { kind: "describe"; tool: string }
  | { kind: "call"; tool: string };

const TOOLS_NODE = "tools";
const DESCRIBE_ROUTE = /^\/tools\/([^/]+)$/;
const CALL_ROUTE = /^\/call\/([^/]+)$/;

const DECLINED: ErrorReply = { error: "The agent declined the connection." };
const NO_CONNECTION: ErrorReply = { error: "This request has no valid connection." };
const UNREADABLE_TOOLS: ErrorReply = { error: "This agent's tool list could not be read." };
const NOT_FOUND: ErrorReply = { error: "Not found" };
const TOOL_FAILED = "The tool failed.";
const OWNER_DECLINED = "The agent's owner declined this call.";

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

function routeOf(method: string, path: string): Route | null {
  if (method === "GET" && path === "/tools") {
    return { kind: "list" };
  }
  if (method === "POST" && path === "/chat") {
    return { kind: "chat" };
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
  const value = outcome.value;
  if (program.hasInterrupts(value)) {
    // A served function call rejects what nobody answered, so this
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

export function createAgentRequestHandler(config: AgentHandlerConfig): AgentHandler {
  const { program, policy, keys, store, logger, dirs, askOwner } = config;
  const invocation: InvocationOptions = { policy };
  const offersChat = program.publicNodes.includes(CHAT_TOOL_NAME);
  const chat = createChat({ program, store, logger, invocation });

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
   *  change in between. A caller verified by a key that is gone or
   *  changed, and a caller the policy no longer approves, must connect
   *  again. */
  function stillWelcome(connection: StoredConnection): boolean {
    const { caller, keyHash } = connection;
    if (caller.verified) {
      const current = heldKeyHash(keys, caller.name);
      if (current === null || keyHash === null || !constantTimeStringEqual(current, keyHash)) {
        return false;
      }
    }
    return admits(caller);
  }

  async function connect(request: AgentRequest): Promise<AgentReply> {
    const parsed = connectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest("Not a connect request", issuesOf(parsed.error));
    }
    const { name, key, callback } = parsed.data;
    const verified = provesName(keys, name, key);
    const caller: Caller = {
      name,
      verified,
      address: request.address,
      callback: callback ?? null,
    };
    if (!admits(caller)) {
      return reply(403, DECLINED);
    }
    const made = await store.create(caller, verified ? heldKeyHash(keys, name) : null);
    const body: ConnectReply = { agency: PROTOCOL_VERSION, id: made.id, secret: made.secret };
    return reply(200, body);
  }

  /** The functions the `tools` node offers this caller, or null when the
   *  list cannot be used. The reason goes to the log, never to the caller. */
  async function offeredTo(caller: Caller): Promise<AgencyFunction[] | null> {
    const outcome = await program.runNode(TOOLS_NODE, { caller }, invocation);
    if (outcome.status === "threw") {
      logger.error(`tools node threw: ${String(outcome.error)}`);
      return null;
    }
    const data = (outcome.value as { data?: unknown } | undefined)?.data;
    if (program.hasInterrupts(data)) {
      // A node pauses on an interrupt nobody answered and returns its
      // checkpoint. Nobody here can answer it, so the checkpoint is dropped.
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

  async function call(tool: AgencyFunction, body: unknown, caller: Caller): Promise<AgentReply> {
    const parsed = callRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a call request", issuesOf(parsed.error));
    }
    const checked = checkedArgs(tool, parsed.data.args);
    if ("problem" in checked) {
      return badRequest(`Not valid arguments for ${tool.name}`, checked.problem);
    }
    // The owner is asked from inside the run, about what its handler chain
    // left unsettled. `declined` records that they said no, so the caller
    // is told it was the owner and not a rule.
    let declined = false;
    const asking: InvocationOptions = { ...invocation };
    if (askOwner) {
      asking.askOwner = async (interrupt) => {
        const answer = await askOwner({ caller, ...interrupt });
        declined = declined || answer.type === "reject";
        return answer;
      };
    }
    const outcome = await program.runFunction(tool, checked.args, asking);
    const result = callReplyFor(tool.name, outcome, program, logger);
    const ownerSaidNo = declined && !result.success && result.error === NOT_APPROVED;
    return reply(200, ownerSaidNo ? { success: false, error: OWNER_DECLINED } : result);
  }

  /** The connection a request names, when it is known, its secret is
   *  right, and it would still be made today. */
  async function connectionOf(request: AgentRequest): Promise<StoredConnection | null> {
    if (!request.connection) {
      return null;
    }
    const connection = await store.open(request.connection.id, request.connection.secret);
    return connection !== null && stillWelcome(connection) ? connection : null;
  }

  return async (request) => {
    if (request.method === "POST" && request.path === "/connect") {
      return connect(request);
    }
    const route = routeOf(request.method, request.path);
    if (route === null) {
      return reply(404, NOT_FOUND);
    }
    const connection = await connectionOf(request);
    if (connection === null) {
      return reply(401, NO_CONNECTION);
    }
    if (route.kind === "chat") {
      return chat(connection, request.body);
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
    if (route.kind === "describe") {
      return describe(tool);
    }
    return call(tool, request.body, connection.caller);
  };
}
