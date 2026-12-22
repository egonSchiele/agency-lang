// `agency listen <file>`: serves a program's `public` nodes to other
// agents. See docs/dev/hosting/agent-connections.md.
import fs from "fs";
import type http from "http";
import path from "path";
import process from "process";
import { z } from "zod";
import { compile } from "@/compiler/defaultSession.js";
import { createLogger, type Logger } from "../logger.js";
import { entryDescription } from "../runtime/connections/agentList.js";
import { buildDecider } from "../runtime/interruptResolution.js";
import type { AgentHandle } from "../serve/agent/agentHandler.js";
import { createAgentHandler } from "../serve/agent/createAgentHandler.js";
import { ownerPrompt } from "../serve/agent/ownerPrompt.js";
import { DEFAULT_AGENT_PORT, startListener } from "../serve/agent/agentServer.js";
import { startListening } from "../serve/agent/listen.js";
import type { OnUnansweredInterrupts } from "../serve/agent/pausedCalls.js";
import type { Policy } from "../runtime/policy.js";
import { DEFAULT_HOST } from "../serve/http/security.js";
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
  /** The name in the list of agents on this machine. Defaults to the
   *  file's base name. */
  name?: string;
  /** What the program is for, in the list of agents. */
  description?: string;
  /** A PNG or JPEG file: the picture a caller that connects may fetch. */
  avatar?: string;
  /** False with `--no-list`: listen on 127.0.0.1 without joining the list
   *  of agents. */
  list?: boolean;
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
  // With no policy no rule approves an incoming connection. On 127.0.0.1
  // only the list rule does, so only a caller that read the program's
  // entry in the list of agents gets in.
  const policy = resolveRunPolicy({ policy: options.policy, cwd: process.cwd() })?.policy ?? {};

  // loadConfig() reads the working directory's config.
  const compiledPath = compile(loadConfig(), file, undefined, {
    quiet: true,
    configDir: process.cwd(),
  });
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
  const started = await startServer({
    file,
    compiledPath,
    options,
    port,
    policy,
    keys,
    logger,
    onUnansweredInterrupts,
  });
  agent = started.agent;
  exitOnShutdownSignal(started.server);
}

/** Whether `agency listen` adds the program to the list of agents on this
 *  machine: when it listens on 127.0.0.1, the default, and was not given
 *  `--no-list`. A program on another address is in no list. Windows has no
 *  private files to keep the list's keys in. */
export function listsItself(options: Pick<ServeAgentOptions, "host" | "list">): boolean {
  const loopback = options.host === undefined || options.host === DEFAULT_HOST;
  return loopback && options.list !== false && process.platform !== "win32";
}

type ServerArgs = {
  file: string;
  compiledPath: string;
  options: ServeAgentOptions;
  port: number;
  policy: Policy;
  keys: Record<string, string>;
  logger: Logger;
  onUnansweredInterrupts: OnUnansweredInterrupts | undefined;
};

/** Starts the handler and its listener: through `listen` on 127.0.0.1,
 *  and on its own on any other address. */
async function startServer(args: ServerArgs): Promise<{ agent: AgentHandle; server: http.Server }> {
  const { options, port, policy, keys, logger, onUnansweredInterrupts } = args;
  const name = options.name ?? path.basename(args.file, ".agency");
  const description = options.description ?? "";
  if (listsItself(options)) {
    const { listening, server } = await startListening(args.compiledPath, {
      name,
      description,
      folder: process.cwd(),
      port,
      policy,
      keys,
      // With no --name, a caller is told the name the list gives the
      // program, which `listen` fills in.
      identity: { name: options.name, avatarFile: options.avatar },
      allowedHosts: options.allowedHost,
      onUnansweredInterrupts,
      logger,
    });
    logger.info(`Other agents on this machine can find this program as "${listening.name}".`);
    return { agent: listening, server };
  }
  const agent = await createAgentHandler(args.compiledPath, {
    policy,
    keys,
    identity: { name, description: entryDescription(description), avatarFile: options.avatar },
    logger,
    onUnansweredInterrupts,
  });
  const server = startListener({
    handler: agent.handle,
    port,
    host: options.host,
    allowedHosts: options.allowedHost,
    logger,
  });
  return { agent, server };
}
