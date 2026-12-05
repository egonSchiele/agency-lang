// `agency serve agent <file>`: serves a program's `public` nodes to other
// agents. See docs/dev/hosting/agent-connections.md.
import fs from "fs";
import process from "process";
import { z } from "zod";
import { compile } from "@/compiler/defaultSession.js";
import { createLogger } from "../logger.js";
import { createAgentHandler } from "../serve/agent/createAgentHandler.js";
import { DEFAULT_AGENT_PORT, startAgentServer } from "../serve/agent/agentServer.js";
import { exitOnShutdownSignal } from "../serve/shutdown.js";
import { loadConfig } from "./commands.js";
import { resolveRunPolicy } from "./runPolicy.js";

export type ServeAgentOptions = {
  port?: string;
  host?: string;
  policy?: string;
  keys?: string;
  allowedHost?: string[];
};

// An empty key is refused: it would verify any caller that sent nothing.
const keysSchema = z.record(z.string(), z.string().min(1));

/** The keys file: one key per known caller, by name. */
function readKeys(file: string | undefined): Record<string, string> {
  if (file === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(`could not read the keys file ${file}: ${String(error)}`);
  }
  const keys = keysSchema.safeParse(parsed);
  if (!keys.success) {
    throw new Error(`the keys file ${file} must be a JSON object of names to keys, none empty`);
  }
  return keys.data;
}

function parsePort(text: string | undefined): number {
  const port = text === undefined ? DEFAULT_AGENT_PORT : parseInt(text, 10);
  // 0 asks the system for a free port, which the listening line then names.
  if (isNaN(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${text}`);
  }
  return port;
}

export async function serveAgent(file: string, options: ServeAgentOptions): Promise<void> {
  const port = parsePort(options.port);
  const keys = readKeys(options.keys);
  // With no policy no rule approves an incoming connection, so every
  // connection is refused.
  const policy = resolveRunPolicy({ policy: options.policy, cwd: process.cwd() })?.policy ?? {};

  const compiledPath = compile(loadConfig(), file, undefined, { quiet: true });
  if (!compiledPath) {
    throw new Error(`Compilation failed for ${file}`);
  }
  const logger = createLogger("info");
  const handler = await createAgentHandler(compiledPath, { policy, keys, logger });
  const server = startAgentServer({
    handler,
    port,
    host: options.host,
    allowedHosts: options.allowedHost,
    logger,
  });
  exitOnShutdownSignal(server);
}
