// `agency agent --serve`: the listener a session opens so that other agents
// on this machine can ask about its folder, and the calls another session
// makes to find it. See docs/dev/agents/agent-serving.md.
import * as fs from "fs";
import type http from "http";
import * as path from "path";
import { fileURLToPath } from "url";

import type { Logger } from "../../logger.js";
import { currentHost } from "../../runtime/currentHost.js";
import type { Policy } from "../../runtime/policy.js";
import { startAgentServer } from "./agentServer.js";
import { createAgentHandler } from "./createAgentHandler.js";
import {
  SERVED_CALLER,
  freeName,
  liveEntries,
  newKey,
  removeEntry,
  servingName,
  usableServingDir,
  writeEntry,
} from "./servingRegistry.js";

/** Only a caller that sent the registry's key may connect. */
const SERVING_POLICY: Policy = {
  "std::incomingConnection": [{ match: { verified: "true" }, action: "approve" }],
};

/** The compiled program that answers, which ships beside this file. */
function servedProgram(): string {
  return fileURLToPath(new URL("../../agents/agency-agent/served.js", import.meta.url));
}

/** A logger that prints nothing: the session's terminal belongs to the
 *  person using it. Errors go to a file beside the registry entry. */
function quietLogger(errorFile: string): Logger {
  const nothing = () => {};
  return {
    debug: nothing,
    info: nothing,
    warn: nothing,
    error: (message: string) => {
      try {
        fs.appendFileSync(errorFile, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
      } catch {
        // Nowhere left to report it, and the session must not fail for it.
      }
    },
  };
}

function listening(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const bound = server.address();
      resolve(typeof bound === "object" && bound !== null ? bound.port : 0);
    });
  });
}

/**
 * Start answering other agents, and return the name this session is
 * reached by. `wanted` is the name the user asked for, or "" for the
 * folder's name. Throws with the reason when the session cannot serve.
 */
export async function _startServing(wanted: string): Promise<string> {
  const host = currentHost();
  const usable = usableServingDir(host);
  if ("refused" in usable) {
    throw new Error(`Cannot serve: ${usable.refused}`);
  }
  const { dir } = usable;
  const folder = host.system.cwd();
  const taken = liveEntries(dir).map((entry) => entry.name);
  const name = freeName(servingName(wanted === "" ? path.basename(folder) : wanted), taken);
  const key = newKey();
  const logger = quietLogger(path.join(dir, `${name}.log`));

  const agent = await createAgentHandler(servedProgram(), {
    policy: SERVING_POLICY,
    keys: { [SERVED_CALLER]: key },
    logger,
    host,
  });
  // Port 0: the system picks a free one. Loopback only.
  const server = startAgentServer({ handler: agent.handle, port: 0, logger });
  const port = await listening(server);
  // The listener must not keep a finished session's process alive.
  server.unref();

  const pid = process.pid;
  writeEntry(dir, { name, port, pid, folder, key });
  host.system.onExit(() => removeEntry(dir, name, pid));
  return name;
}
