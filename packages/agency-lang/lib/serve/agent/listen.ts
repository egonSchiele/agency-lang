// `listen`: serve a compiled program to other agents on this machine, and
// add it to the list in `<agency home>/agents/`, where they find it. See
// docs/dev/agents/agent-listening.md.
import * as fs from "fs";
import type http from "http";
import * as path from "path";
import { fileURLToPath } from "url";

import type { Host } from "../../host/host.js";
import { nodeHost } from "../../host/node/nodeHost.js";
import { createLogger, type Logger } from "../../logger.js";
import { rulesFor, type Policy, type PolicyRule } from "../../runtime/policy.js";
import type { AgentHandle } from "./agentHandler.js";
import { startListener } from "./agentServer.js";
import { createAgentHandlerWith } from "./createAgentHandler.js";
import { loadIdentity, type IdentityOptions, type ServedIdentity } from "./identity.js";
import type { OnPausedCallEnded, OnUnansweredInterrupts } from "./pausedCalls.js";
import {
  claimEntry,
  entryDescription,
  newKey,
  removeEntry,
  servingName,
  usableServingDir,
} from "./servingRegistry.js";

export type ListenOptions = {
  /** What other agents call this program: "bmo" makes
   *  `<agency home>/agents/bmo.json`. Lower-cased, with anything but
   *  letters, digits and dashes turned into dashes. */
  name: string;
  /** What the program is for, in one line. The caller's model reads it. */
  description: string;
  /** The folder the entry names. Defaults to the current folder. */
  folder?: string;
  /** The port on 127.0.0.1. Defaults to 0: any free port. */
  port?: number;
  /** Keep the key in `<agency home>/agents/<name>.key`, so it is the same
   *  after a restart and a caller's saved connection still works. Defaults
   *  to false: a new key each start. */
  keepKey?: boolean;
  /** The serving policy, as `createAgentHandler` takes it. `listen` adds
   *  one rule after its own `std::incomingConnection` rules: approve a
   *  caller that sent the list key. */
  policy?: Policy;
  /** As `createAgentHandler` takes them. The list key never proves a name
   *  that has a key here. */
  keys?: Record<string, string>;
  keyHashes?: Record<string, string>;
  /** How many paused runs one connection may have waiting, as
   *  `createAgentHandler` takes it. Defaults to 100. */
  pausedRunLimit?: number;
  /** Who the program says it is to a caller that connects, as
   *  `createAgentHandler` takes it. The name defaults to the name the
   *  list gave the program, and the description to the one above. */
  identity?: IdentityOptions;
  /** As `startListener` takes them. */
  allowedHosts?: string[];
  onUnansweredInterrupts?: OnUnansweredInterrupts;
  onPausedCallEnded?: OnPausedCallEnded;
  logger?: Logger;
};

/** What `listen` returns: the handler, the name the program got, its
 *  port, and `close`, which stops the listener and removes the entry. */
export type Listening = AgentHandle & {
  /** `name`, or `name-2` and on when a running program already has it. */
  name: string;
  port: number;
  close: () => void;
};

/** What only Agency's own callers pass. */
export type InternalListenOptions = {
  /** Where the agency home and the policy's folders are read. Defaults to
   *  the node host. */
  host?: Host;
};

/** Approves a caller that sent the list key. It goes after the policy's
 *  own rules, and the first rule that matches wins, so a rule the program
 *  wrote, such as one that rejects a name, still applies. */
const LIST_RULE: PolicyRule = { match: { sameUser: "true" }, action: "approve" };

/** `policy` with the list rule added after its own
 *  `std::incomingConnection` rules. In memory: no file is written. */
export function withListRule(policy: Policy = {}): Policy {
  return {
    ...policy,
    "std::incomingConnection": [...rulesFor(policy, "std::incomingConnection"), LIST_RULE],
  };
}

/** What `newKey` makes: 48 hex digits. */
const KEY = /^[0-9a-f]{48}$/;

/** The key kept in `file`, or null when there is none or it is not a key.
 *  A link is refused: the folder is private, and nothing should point out
 *  of it. */
function readKeptKey(file: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    // No file yet: the first start.
    return null;
  }
  if (!stat.isFile()) {
    throw new Error(`${file} is not a plain file. Remove it, and listen again.`);
  }
  const text = fs.readFileSync(file, "utf8").trim();
  return KEY.test(text) ? text : null;
}

/** The key in `<dir>/<name>.key`, made and saved with mode 0600 when there
 *  is none. A copy started at the same time that finds the file already
 *  made uses the key in it. */
function keptKey(dir: string, name: string): string {
  const file = path.join(dir, `${name}.key`);
  const kept = readKeptKey(file);
  if (kept !== null) {
    return kept;
  }
  const key = newKey();
  const draft = `${file}.${process.pid}.draft`;
  fs.rmSync(draft, { force: true });
  fs.writeFileSync(draft, `${key}\n`, { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(draft, file);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    // Made by another copy just now, or a file that holds no key.
    const other = readKeptKey(file);
    if (other !== null) {
      return other;
    }
    fs.renameSync(draft, file);
    return key;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/** The port the listener got, once it listens. Rejects when it cannot,
 *  for example because the port is taken. */
export function listeningPort(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const bound = server.address();
      resolve(typeof bound === "object" && bound !== null ? bound.port : 0);
    });
  });
}

/** The identity a listed program serves: what `options.identity` says,
 *  and for what it leaves out, the list's name and description. Throws
 *  when the picture cannot be served. */
function listedIdentity(options: ListenOptions, listName: string): ServedIdentity {
  const loaded = loadIdentity({
    name: options.identity?.name ?? listName,
    description: options.identity?.description ?? entryDescription(options.description),
    avatarFile: options.identity?.avatarFile,
  });
  if (!loaded.success) {
    throw new Error(`listen: ${loaded.error}`);
  }
  return loaded.value;
}

/** `listen`, and the listener it started, for Agency's own callers: the
 *  CLI keeps the process alive with it, and `agency agent --listen` lets
 *  it go. */
export async function startListening(
  compiled: string | URL,
  options: ListenOptions,
  internal: InternalListenOptions = {},
): Promise<{ listening: Listening; server: http.Server }> {
  const host = internal.host ?? nodeHost();
  const usable = usableServingDir(host);
  if ("refused" in usable) {
    throw new Error(`listen: ${usable.refused}`);
  }
  const { dir } = usable;
  const wanted = servingName(options.name);
  const key = options.keepKey ? keptKey(dir, wanted) : newKey();
  const logger = options.logger ?? createLogger("info");
  const compiledPath = typeof compiled === "string" ? compiled : fileURLToPath(compiled);
  const identity = listedIdentity(options, wanted);

  const agent = await createAgentHandlerWith(
    compiledPath,
    {
      policy: withListRule(options.policy),
      keys: options.keys,
      keyHashes: options.keyHashes,
      pausedRunLimit: options.pausedRunLimit,
      onUnansweredInterrupts: options.onUnansweredInterrupts,
      onPausedCallEnded: options.onPausedCallEnded,
      logger,
      host,
    },
    { listKey: key, identity },
  );
  // Loopback only: the key is in a file on this machine, so it proves
  // nothing about a caller on another one.
  const server = startListener({
    handler: agent.handle,
    port: options.port ?? 0,
    allowedHosts: options.allowedHosts,
    logger,
  });
  const port = await listeningPort(server);

  const folder = options.folder ?? host.system.cwd();
  const description = entryDescription(options.description);
  const pid = process.pid;
  let name: string;
  try {
    name = claimEntry(dir, wanted, (each) => ({
      name: each,
      description,
      port,
      pid,
      folder,
      key,
    })).name;
  } catch (error) {
    // No entry, so nobody can find the listener. Do not leave it open.
    server.close();
    throw error;
  }
  // The list gives a second copy the name `bmo-2`, and that is known only
  // now. The handler reads this object at every Connect, so a caller is
  // told the name it can find the program by.
  if (options.identity?.name === undefined) {
    identity.identity = { ...identity.identity, name };
  }
  // Runs once. A second `close()`, or the exit hook after `close()`, does
  // nothing, so it cannot remove an entry a later `listen` in this process
  // wrote under the same name. The host cannot remove an exit hook, so
  // each `listen` leaves one small hook behind after `close()`.
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    removeEntry(dir, name, pid);
    server.close();
  };
  host.system.onExit(() => {
    if (!closed) {
      closed = true;
      removeEntry(dir, name, pid);
    }
  });
  return { listening: { ...agent, name, port, close }, server };
}

/**
 * Serve a compiled program's `public` nodes to other agents on this
 * machine, on 127.0.0.1, and add it to the list in `<agency home>/agents/`.
 * Another program finds it there with `listAgents` and `connectByName`
 * from `std::connect`. A caller that sends the key from the list arrives
 * as `sameUser: true`, and the list rule approves it.
 *
 * The entry is removed when the process exits and by `close()`. Throws
 * when the listener cannot start, for example because the port is taken.
 */
export async function listen(compiled: string | URL, options: ListenOptions): Promise<Listening> {
  return (await startListening(compiled, options)).listening;
}
