import { nodeHost } from "../../host/node/nodeHost.js";
import type { Host } from "../../host/host.js";
import { createLogger, type Logger } from "../../logger.js";
import type { Policy } from "../../runtime/policy.js";
import { resolvePolicyDirs } from "../../runtime/policyDirs.js";
import { loadCompiledModule } from "../loadCompiledModule.js";
import { OFFERED_CALL_NODE } from "../../runtime/blockNames.js";
import { createAgentRequestHandler, type AgentHandle, type AgentProgram } from "./agentHandler.js";
import type { OnPausedCallEnded, OnUnansweredInterrupts } from "./pausedCalls.js";
import { fileConnectionStore, type ConnectionStore } from "./connectionStore.js";
import { loadIdentity, type IdentityOptions, type ServedIdentity } from "./identity.js";
import { namesHeldTwice, namesWithoutAHash } from "./provesName.js";
import { GRANT_SCOPES_KEY } from "./scopes.js";

export type AgentHandlerOptions = {
  /** The serving policy. It checks incoming connections and is the root
   *  policy of every run the handler starts. */
  policy: Policy;
  /** One key per known caller, by name. A caller that sends its key is
   *  verified. */
  keys?: Record<string, string>;
  /** The same, for a host that does not want to store the keys
   *  themselves: `hashKey(key)` for each known caller, by name. Use it
   *  only for keys the host made at random. The handler reads both
   *  objects on every message, so a host adds and removes entries while
   *  it runs.
   *
   *  Two things are checked when the handler is made, and not again:
   *  every value here must be a hash as `hashKey` writes one, and no name
   *  may be in both objects. An entry added later is not checked. A name
   *  later added to both uses its key. */
  keyHashes?: Record<string, string>;
  /** Who the agent says it is to a caller that connects: a name, a line
   *  about itself, and a PNG or JPEG file for its picture. Each is
   *  optional. The picture is read once, when the handler is made, and a
   *  file that is too large or of another type throws then. With no
   *  identity, Connect's reply names no agent. */
  identity?: IdentityOptions;
  /** Where connections are kept. Defaults to the agency home. */
  store?: ConnectionStore;
  /** How many paused runs the default store keeps for one connection.
   *  Defaults to 100. One more takes the place of the oldest. Each is a
   *  file that holds a checkpoint, and a call that waits on a caller tool
   *  is one of them. Not read when `store` is given. */
  pausedRunLimit?: number;
  /** Cache-bust token for the compiled file. See `loadCompiledModule`. */
  version?: string;
  /** Where the reason for a refusal goes. The caller is never sent it. */
  logger?: Logger;
  /** The host the default store and the policy's folders are read from. */
  host?: Host;
  /**
   * Called when a tool or a chat turn another agent started pauses on an
   * interrupt that no handler and no policy rule settled. Show the
   * interrupts to the agent's owner, then give them back to
   * `respondToInterrupts` with one response each. The caller's request
   * stays open until then, and the caller never sees the interrupts.
   *
   * The handler does not wait for this function. With none, such an
   * interrupt is rejected.
   */
  onUnansweredInterrupts?: OnUnansweredInterrupts;
  /** Called when a paused call that `onUnansweredInterrupts` was told about
   *  ends with no answer: the caller closed its request (`"callerLeft"`).
   *  A host takes down what it showed its owner. The handler does not wait
   *  for it. A paused call has no time limit: it waits for as long as its
   *  caller does. */
  onPausedCallEnded?: OnPausedCallEnded;
};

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
): Promise<AgentHandle> {
  return createAgentHandlerWith(compiledPath, options, {});
}

/** What only Agency's own callers pass, kept out of the exported options. */
export type InternalHandlerOptions = {
  /** The key in the program's entry in `<agency home>/agents/`. `listen`
   *  passes it. A caller that sends it arrives as `sameUser`. */
  listKey?: string;
  /** The identity `listen` built, in place of `options.identity`. `listen`
   *  keeps the object, and sets its name once the list has given it one. */
  identity?: ServedIdentity;
};

/** The identity the host's options describe, or undefined when they
 *  describe none. Throws when the picture cannot be served. */
function identityFrom(options: IdentityOptions | undefined): ServedIdentity | undefined {
  if (options === undefined) {
    return undefined;
  }
  const loaded = loadIdentity({
    name: options.name ?? "",
    description: options.description ?? "",
    avatarFile: options.avatarFile,
  });
  if (!loaded.success) {
    throw new Error(`createAgentHandler: ${loaded.error}`);
  }
  return loaded.value;
}

/** `createAgentHandler`, with the options only `listen` passes. */
export async function createAgentHandlerWith(
  compiledPath: string,
  options: AgentHandlerOptions,
  internal: InternalHandlerOptions,
): Promise<AgentHandle> {
  const moduleExports = await loadCompiledModule(
    compiledPath,
    options.version ?? DEFAULT_VERSION,
    "createAgentHandler",
  );
  const publicNodes = moduleExports.__publicNodes;
  const runNode = moduleExports.__invokeNodeForServe;
  const respondToInterrupts = moduleExports.__respondToInterruptsForServe;
  if (
    !Array.isArray(publicNodes) ||
    typeof runNode !== "function" ||
    typeof respondToInterrupts !== "function"
  ) {
    throw new Error(
      `createAgentHandler: ${compiledPath} was compiled before agents could be served. ${RECOMPILE}`,
    );
  }
  if (!publicNodes.includes("tools")) {
    throw new Error("This program has no public `tools` node.");
  }
  // The node a tool is called in. A file compiled before the compiler
  // added it has none, and every call would fail on an unknown node.
  if (moduleExports.__offeredCallNode !== OFFERED_CALL_NODE) {
    throw new Error(
      `createAgentHandler: ${compiledPath} was compiled before a tool call could pause. ${RECOMPILE}`,
    );
  }
  const keys = options.keys ?? {};
  const keyHashes = options.keyHashes ?? {};
  const notHashes = namesWithoutAHash(keyHashes);
  if (notHashes.length > 0) {
    throw new Error(
      `createAgentHandler: the key hash for ${notHashes.join(", ")} is not a hash. Store hashKey(key), not the key.`,
    );
  }
  const twice = namesHeldTwice({ keys, keyHashes });
  if (twice.length > 0) {
    throw new Error(
      `createAgentHandler: ${twice.join(", ")} has both a key and a key hash. Give one of the two.`,
    );
  }
  const identity = internal.identity ?? identityFrom(options.identity);
  const host = options.host ?? nodeHost();
  const program: AgentProgram = {
    publicNodes: publicNodes as string[],
    runNode: runNode as AgentProgram["runNode"],
    respondToInterrupts: respondToInterrupts as AgentProgram["respondToInterrupts"],
    hasInterrupts: moduleExports.hasInterrupts as AgentProgram["hasInterrupts"],
    // Read from the program's own registry, with no import: the prelude
    // is loaded by every program, so a run paused in this function can
    // resume after a restart.
    grantScopes: (moduleExports.__toolRegistry as Record<string, unknown> | undefined)?.[
      GRANT_SCOPES_KEY
    ] as AgentProgram["grantScopes"],
  };
  return createAgentRequestHandler({
    program,
    policy: options.policy,
    heldKeys: { keys, keyHashes, listKey: internal.listKey },
    store: options.store ?? fileConnectionStore(host, { pausedRunLimit: options.pausedRunLimit }),
    identity,
    logger: options.logger ?? createLogger("info"),
    dirs: resolvePolicyDirs(host),
    onUnansweredInterrupts: options.onUnansweredInterrupts,
    onPausedCallEnded: options.onPausedCallEnded,
  });
}
