import { nodeHost } from "../../host/node/nodeHost.js";
import type { Host } from "../../host/host.js";
import { createLogger, type Logger } from "../../logger.js";
import type { Policy } from "../../runtime/policy.js";
import { resolvePolicyDirs } from "../../runtime/policyDirs.js";
import { loadCompiledModule } from "../loadCompiledModule.js";
import {
  createAgentRequestHandler,
  type AgentHandler,
  type AgentHandlerConfig,
  type AgentProgram,
  type OwnerQuestion,
} from "./agentHandler.js";
import { fileConnectionStore, type ConnectionStore } from "./connectionStore.js";

export type AgentHandlerOptions = {
  /** The serving policy. It checks incoming connections and is the root
   *  policy of every run the handler starts. */
  policy: Policy;
  /** One key per known caller, by name. A caller that sends its key is
   *  verified. */
  keys?: Record<string, string>;
  /** Where connections are kept. Defaults to the agency home. */
  store?: ConnectionStore;
  /** Cache-bust token for the compiled file. See `loadCompiledModule`. */
  version?: string;
  /** Where the reason for a refusal goes. The caller is never sent it. */
  logger?: Logger;
  /** The host the default store and the policy's folders are read from. */
  host?: Host;
  /** Shows the owner one interrupt nothing settled and returns their
   *  answer. It shows a question to a person and decides nothing itself:
   *  rules stay in the policy. Absent means nobody can be asked, and what
   *  no rule settles is refused. */
  askOwner?: AgentHandlerConfig["askOwner"];
};

export type { OwnerQuestion };

const RECOMPILE = "Recompile it with the current Agency.";

/** The cache-bust token used when a host names none. */
export const DEFAULT_VERSION = "0";

/**
 * Builds the handler that serves a compiled program's `public` nodes to
 * other agents. The public node names are read from the compiled file,
 * which the compiler wrote, so a host cannot serve a node that has no
 * `public` in front.
 */
export async function createAgentHandler(
  compiledPath: string,
  options: AgentHandlerOptions,
): Promise<AgentHandler> {
  const moduleExports = await loadCompiledModule(
    compiledPath,
    options.version ?? DEFAULT_VERSION,
    "createAgentHandler",
  );
  const publicNodes = moduleExports.__publicNodes;
  const runNode = moduleExports.__invokeNodeForServe;
  const runFunction = moduleExports.__invokeFunctionForServe;
  if (
    !Array.isArray(publicNodes) ||
    typeof runNode !== "function" ||
    typeof runFunction !== "function"
  ) {
    throw new Error(
      `createAgentHandler: ${compiledPath} was compiled before agents could be served. ${RECOMPILE}`,
    );
  }
  if (!publicNodes.includes("tools")) {
    throw new Error("This program has no public `tools` node.");
  }
  const host = options.host ?? nodeHost();
  const program: AgentProgram = {
    publicNodes: publicNodes as string[],
    runNode: runNode as AgentProgram["runNode"],
    runFunction: runFunction as AgentProgram["runFunction"],
    hasInterrupts: moduleExports.hasInterrupts as AgentProgram["hasInterrupts"],
  };
  return createAgentRequestHandler({
    program,
    policy: options.policy,
    keys: options.keys ?? {},
    store: options.store ?? fileConnectionStore(host),
    logger: options.logger ?? createLogger("info"),
    dirs: resolvePolicyDirs(host),
    askOwner: options.askOwner,
  });
}
