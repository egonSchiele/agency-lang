// What `std::connect` reads from the list of agents on this machine, in
// `<agency home>/agents/`. It reads through the host, so std::connect
// stays usable where there is no list. A program adds itself to the list
// with `listen` (lib/serve/agent/listen.ts). See
// docs/dev/agents/agent-listening.md.
import type { Host } from "../host/host.js";
import {
  AGENTS_DIR,
  parseEntry,
  servingDir,
  type ServingAgent,
  type ServingEntry,
} from "../runtime/connections/agentList.js";
import { agencyHomeDir } from "../runtime/agencyHome.js";
import { currentHost } from "../runtime/currentHost.js";

/** A program in the list, as `std::connect` connects to it: its name,
 *  its folder, where it listens, and the key that lets a caller in. */
export type ListEntry = {
  name: string;
  folder: string;
  pid: number;
  address: string;
  key: string;
};

/** What `askAgent` shows before it asks, and keeps while the question
 *  waits: no key. */
export type ListedAgent = { folder: string; pid: number };

/** The entries of programs that are still running. An entry whose process
 *  has gone is removed: a program ended by a signal never runs its exit
 *  hook. Empty when there is no list, or its folder is not private to this
 *  user. A reader never makes the folder. */
export async function liveListEntries(host: Host): Promise<ServingEntry[]> {
  try {
    const home = await host.files.root(agencyHomeDir(host));
    if ((await host.files.stat(home, AGENTS_DIR)) === null) {
      return [];
    }
    // The folder exists, so this only checks it: a real folder, owned by
    // this user, that nobody else can read. An entry holds a key.
    await host.files.privateDir(home, AGENTS_DIR);
    const dir = await host.files.root(servingDir(host));
    const live: ServingEntry[] = [];
    for (const file of await host.files.list(dir, "")) {
      const entry =
        file.type === "file"
          ? parseEntry(file.name, await host.files.readText(dir, file.name))
          : null;
      if (entry === null) {
        continue;
      }
      if (host.subprocess.processState(entry.pid) === "gone") {
        await host.files.remove(dir, file.name);
        continue;
      }
      live.push(entry);
    }
    return live;
  } catch {
    // No agency home, a folder that is not private, or a host with no
    // files: there is no list to read.
    return [];
  }
}

/** The programs another agent can ask, without the reading process's own
 *  and without their keys. */
export async function otherAgents(host: Host): Promise<ServingAgent[]> {
  const ownPid = host.system.processId();
  return (await liveListEntries(host))
    .filter((entry) => entry.pid !== ownPid)
    .map((entry) => ({ name: entry.name, description: entry.description, folder: entry.folder }));
}

/** The programs on this machine another agent can ask. For `listAgents`. */
export async function _servingAgents(): Promise<ServingAgent[]> {
  return otherAgents(currentHost());
}

/** The running program named `name` in the list, or null when there is
 *  none. For `connectByName` and `askAgent`, and never for a tool's
 *  result: the key is what lets a caller in. */
export async function _listEntry(name: string): Promise<ListEntry | null> {
  const entry = (await liveListEntries(currentHost())).find((each) => each.name === name);
  if (entry === undefined) {
    return null;
  }
  return {
    name: entry.name,
    folder: entry.folder,
    pid: entry.pid,
    address: `http://127.0.0.1:${entry.port}`,
    key: entry.key,
  };
}

/** The folder and the process of the running program named `name`, or
 *  null when there is none. It holds no key, so it can stay in a run's
 *  state while a question waits for an answer. */
export async function _listedAgent(name: string): Promise<ListedAgent | null> {
  const entry = (await liveListEntries(currentHost())).find((each) => each.name === name);
  return entry === undefined ? null : { folder: entry.folder, pid: entry.pid };
}
