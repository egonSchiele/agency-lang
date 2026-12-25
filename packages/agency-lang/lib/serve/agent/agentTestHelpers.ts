// Shared by the agent handler's integration tests: compile a fixture
// program and build a handler on it.
import * as fs from "node:fs";
import * as path from "node:path";
import { ToolCall } from "smoltalk";
import { compile, resetCompilationCache } from "@/compiler/defaultSession.js";
import type { AgencyConfig } from "@/config/config.js";
import { memoryHost } from "../../host/memoryHost.js";
import { createLogger } from "../../logger.js";
import type { Policy } from "../../runtime/policy.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import {
  fileConnectionStore,
  type ConnectionCredentials,
  type ConnectionStore,
  type ConnectionStoreOptions,
} from "./connectionStore.js";
import { loadCompiledModule } from "../loadCompiledModule.js";
import {
  DEFAULT_VERSION,
  createAgentHandler,
  type AgentHandlerOptions,
} from "./createAgentHandler.js";
import type { AgentHandle, AgentHandler, AgentReply, AgentRequest } from "./agentHandler.js";
import type { OnPausedCallEnded, OnUnansweredInterrupts } from "./pausedCalls.js";

const TMP_ROOT = path.resolve(__dirname, "../../../.agency-tmp");

/** The signal of a caller that never leaves, for a request a test sends
 *  with no signal of its own. */
const neverLeaves = (): AbortSignal => new AbortController().signal;

/** Approves every incoming connection, and nothing else. */
export const OPEN_DOOR: Policy = { "std::incomingConnection": [{ action: "approve" }] };

export type Fixture = { dir: string; compiledPath: (name: string) => string };

/** Writes and compiles each source into a folder of its own. */
export function compileFixtures(
  folder: string,
  sources: Record<string, string>,
  config: AgencyConfig = {},
): Fixture {
  const dir = path.join(TMP_ROOT, folder);
  fs.mkdirSync(dir, { recursive: true });
  resetCompilationCache();
  for (const [name, source] of Object.entries(sources)) {
    const file = path.join(dir, `${name}.agency`);
    fs.writeFileSync(file, source);
    compile(config, file);
  }
  return { dir, compiledPath: (name) => path.join(dir, `${name}.js`) };
}

export function removeFixtures(fixture: Fixture): void {
  safeDeleteDirectoryWithin(TMP_ROOT, fixture.dir);
}

/** One reply from the scripted model: text, or the tools it calls. */
export type ModelStep = string | { name: string; args: Record<string, unknown> }[];

export type ScriptedModel = {
  /** The messages of each request the model was sent, as JSON text. */
  requests: string[];
};

const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };

/** Gives the compiled program a model that answers from `next`, so no test
 *  calls a real one. The handler loads the program at this same URL, so
 *  this is the module instance it runs. */
export async function scriptModel(
  compiledPath: string,
  next: (request: string) => ModelStep | Promise<ModelStep>,
): Promise<ScriptedModel> {
  const loaded = await loadCompiledModule(compiledPath, DEFAULT_VERSION, "scriptModel");
  const program = loaded as { __setLLMClient: (client: unknown) => void };
  const requests: string[] = [];
  const client = {
    async text(config: { messages: { toJSON(): unknown }[] }) {
      const request = JSON.stringify(config.messages.map((message) => message.toJSON()));
      requests.push(request);
      const step = await next(request);
      const calls = typeof step === "string" ? [] : step;
      const toolCalls = calls.map(
        (call, index) => new ToolCall(`call-${requests.length}-${index}`, call.name, call.args),
      );
      const output = typeof step === "string" ? step : null;
      return {
        success: true,
        value: { output, toolCalls, model: "test", usage: USAGE, cost: COST },
      };
    },
    async *textStream(config: { messages: { toJSON(): unknown }[] }) {
      const result = await client.text(config);
      yield { type: "done", result: result.value };
    },
    async embed() {
      return { success: false, error: "not implemented" };
    },
  };
  program.__setLLMClient(client);
  return { requests };
}

type TestReply = { status: number; body: any; bytes?: AgentReply["bytes"] };
type ConnectExtras = { key?: string; callback?: string; address?: string };
type ConnectResult = TestReply & { connection?: ConnectionCredentials };

export type TestAgent = {
  agent: AgentHandle;
  handler: AgentHandler;
  logged: string[];
  connect: (name: string, extra?: ConnectExtras) => Promise<ConnectResult>;
  send: (
    method: string,
    route: string,
    connection?: ConnectionCredentials,
    body?: unknown,
    signal?: AbortSignal,
  ) => Promise<TestReply>;
  /** Sends a POST the way a listener that can stream does. `lines` fills
   *  as the run writes, and ends with the reply's last line when the
   *  reply is a stream. */
  open: (
    route: string,
    connection: ConnectionCredentials | undefined,
    body: unknown,
    extra?: StreamExtras,
  ) => { lines: any[]; reply: Promise<AgentReply> };
};

type StreamExtras = {
  signal?: AbortSignal;
  callbacks?: string;
  trace?: string;
  /** Called with each line as it is written, for a scripted caller. */
  onLine?: (line: any) => void;
};

/** A store in memory. Two agents given the same one stand for one server
 *  before and after a restart. */
export function memoryStore(options: ConnectionStoreOptions = {}): ConnectionStore {
  const host = memoryHost({ variables: { AGENCY_HOME: "/home/me/.agency" }, files: {} });
  return fileConnectionStore(host, options);
}

type AgentOptions = {
  policy?: Policy;
  keys?: Record<string, string>;
  keyHashes?: Record<string, string>;
  store?: ConnectionStore;
  identity?: AgentHandlerOptions["identity"];
  onUnansweredInterrupts?: OnUnansweredInterrupts;
  onPausedCallEnded?: OnPausedCallEnded;
};

export async function agentOn(
  compiledPath: string,
  options: AgentOptions = {},
): Promise<TestAgent> {
  const logged: string[] = [];
  const logger = createLogger("error");
  logger.error = (message: string) => {
    logged.push(message);
  };
  const agent = await createAgentHandler(compiledPath, {
    policy: options.policy ?? OPEN_DOOR,
    keys: options.keys,
    keyHashes: options.keyHashes,
    store: options.store ?? memoryStore(),
    identity: options.identity,
    logger,
    onUnansweredInterrupts: options.onUnansweredInterrupts,
    onPausedCallEnded: options.onPausedCallEnded,
  });
  const handler = agent.handle;
  const send: TestAgent["send"] = (method, route, connection, body, signal) => {
    const request: AgentRequest = {
      method,
      path: route,
      body,
      connection,
      address: "10.0.0.2",
      signal: signal ?? neverLeaves(),
    };
    return handler(request);
  };
  const connect: TestAgent["connect"] = async (name, extra = {}) => {
    const { address = "10.0.0.2", ...fields } = extra;
    const reply = await handler({
      method: "POST",
      path: "/connect",
      body: { name, ...fields },
      address,
      signal: neverLeaves(),
    });
    const connection =
      reply.status === 200
        ? { id: (reply.body as any).id as string, secret: (reply.body as any).secret as string }
        : undefined;
    return { ...reply, connection };
  };
  const open: TestAgent["open"] = (route, connection, body, extra = {}) => {
    const lines: any[] = [];
    const reply = handler({
      method: "POST",
      path: route,
      body,
      connection,
      address: "10.0.0.2",
      signal: extra.signal ?? neverLeaves(),
      writeLine: (line) => {
        // Through JSON, as a listener sends it.
        const sent = JSON.parse(JSON.stringify(line));
        lines.push(sent);
        extra.onLine?.(sent);
      },
      callbacks: extra.callbacks,
      trace: extra.trace,
    }).then((result) => {
      if (result.stream) {
        lines.push(JSON.parse(JSON.stringify(result.body)));
      }
      return result;
    });
    return { lines, reply };
  };
  return { agent, handler, logged, connect, send, open };
}

/** The lines of one kind. */
export function linesOf(lines: any[], type: string): any[] {
  return lines.filter((line) => line.type === type);
}
