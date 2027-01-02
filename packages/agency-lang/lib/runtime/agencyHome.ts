import path from "#path";
import type { Host } from "../host/host.js";

/** The parts of a host that say where the Agency home is. */
export type HomeLookup = {
  settings: Pick<Host["settings"], "read">;
  system: Pick<Host["system"], "cwd" | "homeDir">;
};

/** Agency's own per-user directory: `AGENCY_HOME`, or `~/.agency`. This
 *  is where Agency keeps what belongs to the user rather than to a project
 *  or to the built-in agent (`agentHomeDir` is the agent's). An empty
 *  variable counts as unset, and a relative override is resolved against
 *  the working directory, as `agentHomeDir` does. Reads the variable and
 *  the directories through the host, so a test points it at a temporary
 *  directory and no test touches the real home. */
export function agencyHomeDir(host: HomeLookup): string {
  const override = host.settings.read("AGENCY_HOME");
  if (override !== null && override !== "") {
    return path.resolve(host.system.cwd(), override);
  }
  return path.join(host.system.homeDir(), ".agency");
}

/** The folder of the keys Agency signs with. Only this user can open it,
 *  and the file functions of the standard library refuse what is in it
 *  (`resolveUnder` in lib/host/node/nodeFiles.ts). */
export function signingKeyDir(host: HomeLookup): string {
  return signingKeysIn(agencyHomeDir(host));
}

/** The same folder in `home`, an Agency home that is not this process's. */
export function signingKeysIn(home: string): string {
  return path.join(home, "keys");
}
