// Shared by the agent handler's integration tests: compile a fixture
// program and build a handler on it.
import * as fs from "node:fs";
import * as path from "node:path";
import { compile, resetCompilationCache } from "@/compiler/defaultSession.js";
import { memoryHost } from "../../host/memoryHost.js";
import { createLogger } from "../../logger.js";
import type { Policy } from "../../runtime/policy.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import {
  fileConnectionStore,
  type ConnectionCredentials,
  type ConnectionStore,
} from "./connectionStore.js";
import { createAgentHandler } from "./createAgentHandler.js";
import type { AgentHandler, AgentRequest } from "./agentHandler.js";

const TMP_ROOT = path.resolve(__dirname, "../../../.agency-tmp");

/** Approves every incoming connection, and nothing else. */
export const OPEN_DOOR: Policy = { "std::incomingConnection": [{ action: "approve" }] };

export type Fixture = { dir: string; compiledPath: (name: string) => string };

/** Writes and compiles each source into a folder of its own. */
export function compileFixtures(folder: string, sources: Record<string, string>): Fixture {
  const dir = path.join(TMP_ROOT, folder);
  fs.mkdirSync(dir, { recursive: true });
  resetCompilationCache();
  for (const [name, source] of Object.entries(sources)) {
    const file = path.join(dir, `${name}.agency`);
    fs.writeFileSync(file, source);
    compile({}, file);
  }
  return { dir, compiledPath: (name) => path.join(dir, `${name}.js`) };
}

export function removeFixtures(fixture: Fixture): void {
  safeDeleteDirectoryWithin(TMP_ROOT, fixture.dir);
}

type TestReply = { status: number; body: any };
type ConnectExtras = { key?: string; callback?: string; address?: string };
type ConnectResult = TestReply & { connection?: ConnectionCredentials };

export type TestAgent = {
  handler: AgentHandler;
  logged: string[];
  connect: (name: string, extra?: ConnectExtras) => Promise<ConnectResult>;
  send: (
    method: string,
    route: string,
    connection?: ConnectionCredentials,
    body?: unknown,
  ) => Promise<TestReply>;
};

/** A store in memory. Two agents given the same one stand for one server
 *  before and after a restart. */
export function memoryStore(): ConnectionStore {
  const host = memoryHost({ variables: { AGENCY_HOME: "/home/me/.agency" }, files: {} });
  return fileConnectionStore(host);
}

type AgentOptions = { policy?: Policy; keys?: Record<string, string>; store?: ConnectionStore };

export async function agentOn(
  compiledPath: string,
  options: AgentOptions = {},
): Promise<TestAgent> {
  const logged: string[] = [];
  const logger = createLogger("error");
  logger.error = (message: string) => {
    logged.push(message);
  };
  const handler = await createAgentHandler(compiledPath, {
    policy: options.policy ?? OPEN_DOOR,
    keys: options.keys,
    store: options.store ?? memoryStore(),
    logger,
  });
  const send: TestAgent["send"] = (method, route, connection, body) => {
    const request: AgentRequest = { method, path: route, body, connection, address: "10.0.0.2" };
    return handler(request);
  };
  const connect: TestAgent["connect"] = async (name, extra = {}) => {
    const { address = "10.0.0.2", ...fields } = extra;
    const reply = await handler({
      method: "POST",
      path: "/connect",
      body: { name, ...fields },
      address,
    });
    const connection =
      reply.status === 200
        ? { id: (reply.body as any).id as string, secret: (reply.body as any).secret as string }
        : undefined;
    return { ...reply, connection };
  };
  return { handler, logged, connect, send };
}
