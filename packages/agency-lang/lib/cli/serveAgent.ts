// `agency serve agent <file>`: serves a program's `public` nodes to other
// agents. See docs/dev/hosting/agent-connections.md.
import fs from "fs";
import process from "process";
import { z } from "zod";
import { compile } from "@/compiler/defaultSession.js";
import { createLogger } from "../logger.js";
import { buildDecider } from "../runtime/interruptResolution.js";
import type { AgentHandle } from "../serve/agent/agentHandler.js";
import { createAgentHandler } from "../serve/agent/createAgentHandler.js";
import { ownerPrompt } from "../serve/agent/ownerPrompt.js";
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
  interactive?: boolean;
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

/** Refuses `--interactive` with no terminal. The prompt rejects every
 *  question when it cannot read an answer, and the owner asked to be
 *  asked. */
export function interactiveProblem(
  interactive: boolean | undefined,
  terminal: { input: boolean; output: boolean },
): string | null {
  if (!interactive || (terminal.input && terminal.output)) {
    return null;
  }
  return "--interactive needs a terminal to ask at, and this command has none.";
}

export async function serveAgent(file: string, options: ServeAgentOptions): Promise<void> {
  const problem = interactiveProblem(options.interactive, {
    input: process.stdin.isTTY === true,
    output: process.stderr.isTTY === true,
  });
  if (problem !== null) {
    throw new Error(problem);
  }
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
  // The prompt needs the handle, and the handle is made with the prompt.
  let agent: AgentHandle | null = null;
  const onUnansweredInterrupts = options.interactive
    ? ownerPrompt({
        agent: () => agent as AgentHandle,
        newDecider: () => buildDecider({ interactive: true }),
        print: (line) => process.stderr.write(`${line}\n`),
      })
    : undefined;
  agent = await createAgentHandler(compiledPath, {
    policy,
    keys,
    logger,
    onUnansweredInterrupts,
  });
  const server = startAgentServer({
    handler: agent.handle,
    port,
    host: options.host,
    allowedHosts: options.allowedHost,
    logger,
  });
  exitOnShutdownSignal(server);
}
