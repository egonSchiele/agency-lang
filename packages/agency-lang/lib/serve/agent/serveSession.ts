// `agency agent --listen`: the listener a session opens so that other agents
// on this machine can ask about its folder. See
// docs/dev/agents/agent-listening.md.
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import type { Logger } from "../../logger.js";
import { currentHost } from "../../runtime/currentHost.js";
import { processSlot } from "../../runtime/processSlot.js";
import { startListening } from "./listen.js";
import { usableServingDir } from "./servingRegistry.js";

/** What every answering run is given: the model the session resolved when
 *  it started, and the user's instructions. An answering run is a run of
 *  its own and sees none of the session's state. */
export type ServedSettings = { model: string; provider: string; context: string };

const NO_SETTINGS: ServedSettings = { model: "", provider: "", context: "" };

/** One per process, as the listener is. An answering run is started by the
 *  handler, which gives a node only the caller and the message, so the
 *  settings reach it through here. */
const served = processSlot<ServedSettings>("agency.agentServing.settings", () => NO_SETTINGS);

/** The compiled program that answers, which ships beside the agent. */
function servedProgram(): string {
  return fileURLToPath(new URL("../../agents/agency-agent/served.js", import.meta.url));
}

/** Where every serving session's errors go, in the serving directory. It
 *  outlives the session, so a failed answer can be looked into after the
 *  session has ended. */
const ERROR_LOG = "errors.log";

/** A logger that prints nothing: the session's terminal belongs to the
 *  person using it. Errors go to `ERROR_LOG`, each line naming the folder
 *  and the process it came from. */
function quietLogger(errorFile: string, source: string): Logger {
  const nothing = () => {};
  return {
    debug: nothing,
    info: nothing,
    warn: nothing,
    error: (message: string) => {
      try {
        const line = `${new Date().toISOString()} ${source} ${message}\n`;
        fs.appendFileSync(errorFile, line, { mode: 0o600 });
      } catch {
        // Nowhere left to report it, and the session must not fail for it.
      }
    },
  };
}

/**
 * Start answering other agents, and return the name this session is
 * reached by. `wanted` is the name the user asked for, or "" for the
 * folder's name. Throws with the reason when the session cannot serve.
 */
export async function _startServing(wanted: string, settings: ServedSettings): Promise<string> {
  const host = currentHost();
  const usable = usableServingDir(host);
  if ("refused" in usable) {
    throw new Error(usable.refused);
  }
  const folder = host.system.cwd();
  const logger = quietLogger(path.join(usable.dir, ERROR_LOG), `${folder} (pid ${process.pid})`);
  served.set(settings);

  // No policy of its own: only the list rule, so only a caller that read
  // the list's key may connect. A new key each start, and any free port.
  const { listening, server } = await startListening(
    servedProgram(),
    {
      name: wanted === "" ? path.basename(folder) : wanted,
      description: `An agent in ${folder}. It can read that folder and cannot change it.`,
      folder,
      logger,
    },
    { host },
  );
  // The listener must not keep a finished session's process alive.
  server.unref();
  return listening.name;
}

/** What an answering run in this process is given. For `served.agency`. */
export function _servedSettings(): ServedSettings {
  return served.get();
}
