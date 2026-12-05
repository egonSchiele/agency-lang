// Serves a program's `public` nodes to other agents: Connect, List,
// Describe, and Call. Each message is a fresh run. The caller is never
// sent an interrupt, a checkpoint, or an error's detail. See
// docs/dev/hosting/agent-connections.md.
import type { z } from "zod";
import type { AgencyFunction } from "../../runtime/agencyFunction.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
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
import { CHAT_TOOL_NAME, checkOffered } from "./offeredTools.js";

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

export type AgentReply = { status: number; body: unknown };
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
};

const TOOLS_NODE = "tools";
const DESCRIBE_ROUTE = /^\/tools\/([^/]+)$/;
const CALL_ROUTE = /^\/call\/([^/]+)$/;

const DECLINED: ErrorReply = { error: "The agent declined the connection." };
const NO_CONNECTION: ErrorReply = { error: "This request has no valid connection." };
const UNREADABLE_TOOLS: ErrorReply = { error: "This agent's tool list could not be read." };
const NOT_APPROVED = "The call needed an approval that nobody gave.";
const TOOL_FAILED = "The tool failed.";

const reply = (status: number, body: unknown): AgentReply => ({ status, body });
const notOffered = (name: string): AgentReply =>
  reply(404, { error: `This agent does not offer a tool named ${name}.` });
const badRequest = (what: string, error: z.ZodError): AgentReply =>
  reply(400, { error: `${what}: ${error.issues.map((issue) => issue.message).join("; ")}` });

/** True when `key` is the key the serving side holds for `name`. The
 *  caller picks `name`, so the lookup must not find `Object`'s own
 *  members: `keys["constructor"]` is a function. */
function provesName(keys: Record<string, string>, name: string, key: string | undefined): boolean {
  if (key === undefined || !Object.hasOwn(keys, name)) {
    return false;
  }
  const held = keys[name];
  return typeof held === "string" && constantTimeStringEqual(held, key);
}

function errorText(error: unknown): string {
  return typeof error === "string" ? error : JSON.stringify(error);
}

export function createAgentRequestHandler(config: AgentHandlerConfig): AgentHandler {
  const { program, policy, keys, store, logger, dirs } = config;
  const invocation: InvocationOptions = { policy };

  async function connect(request: AgentRequest): Promise<AgentReply> {
    const parsed = connectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest("Not a connect request", parsed.error);
    }
    const { name, key, callback } = parsed.data;
    const caller: Caller = {
      name,
      verified: provesName(keys, name, key),
      address: request.address,
      callback: callback ?? null,
    };
    // Checked as data: no run exists yet, so there is nowhere to raise an
    // interrupt. A `"*"` rule matches this as it matches any effect.
    const decision = checkPolicyExplicit(
      policy,
      {
        effect: "std::incomingConnection",
        message: `${name} wants to connect.`,
        data: caller,
        origin: "",
      },
      dirs,
    );
    if (decision?.type !== "approve") {
      return reply(403, DECLINED);
    }
    const made = await store.create(caller);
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

  async function list(connection: StoredConnection): Promise<AgentReply> {
    const tools = await offeredTo(connection.caller);
    if (tools === null) {
      return reply(500, UNREADABLE_TOOLS);
    }
    const body: ListReply = {
      offered: tools.map((tool) => ({
        name: tool.name,
        description: tool.toolDefinition?.description ?? "",
      })),
      chat: program.publicNodes.includes(CHAT_TOOL_NAME),
    };
    return reply(200, body);
  }

  async function describe(connection: StoredConnection, name: string): Promise<AgentReply> {
    const tools = await offeredTo(connection.caller);
    if (tools === null) {
      return reply(500, UNREADABLE_TOOLS);
    }
    const tool = tools.find((each) => each.name === name);
    if (!tool) {
      return notOffered(name);
    }
    let described: WireTool;
    try {
      described = toWireTool(_describeLearnedFunctions([tool], [name])[0]);
    } catch (error) {
      logger.error(`tool ${name} cannot be described: ${String(error)}`);
      return reply(500, UNREADABLE_TOOLS);
    }
    return reply(200, described);
  }

  async function call(
    connection: StoredConnection,
    name: string,
    body: unknown,
  ): Promise<AgentReply> {
    const parsed = callRequestSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Not a call request", parsed.error);
    }
    const tools = await offeredTo(connection.caller);
    if (tools === null) {
      return reply(500, UNREADABLE_TOOLS);
    }
    // Looked up in what `tools` returned for this caller just now, so a
    // caller can only run what it is offered at this moment.
    const tool = tools.find((each) => each.name === name);
    if (!tool) {
      return notOffered(name);
    }
    const outcome = await program.runFunction(tool, parsed.data.args, invocation);
    return reply(200, callReplyFor(name, outcome));
  }

  function callReplyFor(name: string, outcome: ServedInvocationOutcome<unknown>): CallReply {
    if (outcome.status === "threw") {
      logger.error(`tool ${name} threw: ${String(outcome.error)}`);
      return { success: false, error: TOOL_FAILED };
    }
    const value = outcome.value;
    if (isFailure(value)) {
      if (value.rejected) {
        // The rejection's own message can name the effect, so it stays here.
        logger.error(`tool ${name} was not approved: ${errorText(value.error)}`);
        return { success: false, error: NOT_APPROVED };
      }
      return { success: false, error: errorText(value.error) };
    }
    return { success: true, value: isSuccess(value) ? value.value : value };
  }

  return async (request) => {
    const { method, path } = request;
    if (method === "POST" && path === "/connect") {
      return connect(request);
    }
    const describeMatch = method === "GET" ? path.match(DESCRIBE_ROUTE) : null;
    const callMatch = method === "POST" ? path.match(CALL_ROUTE) : null;
    const isList = method === "GET" && path === "/tools";
    if (!isList && !describeMatch && !callMatch) {
      return reply(404, { error: "Not found" });
    }
    const connection = request.connection
      ? await store.open(request.connection.id, request.connection.secret)
      : null;
    if (connection === null) {
      return reply(401, NO_CONNECTION);
    }
    if (isList) {
      return list(connection);
    }
    if (describeMatch) {
      return describe(connection, decodeURIComponent(describeMatch[1]));
    }
    return call(connection, decodeURIComponent(callMatch![1]), request.body);
  };
}
