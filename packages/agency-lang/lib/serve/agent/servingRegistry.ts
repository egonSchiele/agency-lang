// The registry of `agency agent` sessions that other agents on this
// machine can ask: `<agent home>/serving/<name>.json`, one file per
// serving session. An entry holds the port the session listens on and a
// key a caller must send, so the files are readable by their owner only.
// See docs/dev/agents/agent-serving.md.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { z } from "zod";

import { ensureSessionsDir } from "../../debugger/attach/registry.js";
import type { Host } from "../../host/host.js";
import { processState } from "../../runDirectory/lock.js";
import { agentHomeDir } from "../../runtime/agentHome.js";
import { currentHost } from "../../runtime/currentHost.js";

const SERVING_DIR = "serving";
/** The only files this module reads, writes, or removes. */
const ENTRY_FILE = /^[a-z0-9][a-z0-9-]{0,62}\.json$/;
/** What an entry's file is called while it is being written. */
const DRAFT_SUFFIX = ".draft";
const FALLBACK_NAME = "agent";

/** The name every calling agent connects under. The key in the registry
 *  proves it, and a caller that sends the key is verified. */
export const SERVED_CALLER = "agency-agent";

export const ServingEntrySchema = z
  .object({
    /** What another agent's user calls this session. */
    name: z.string(),
    port: z.number().int().positive(),
    pid: z.number().int().positive(),
    /** The folder the session was started in. */
    folder: z.string(),
    /** What a caller sends with Connect to prove it could read this file. */
    key: z.string().min(1),
  })
  .strict();

export type ServingEntry = z.infer<typeof ServingEntrySchema>;

/** A session another agent can ask, without the key. */
export type ServingAgent = { name: string; folder: string };

export function servingDir(host: Pick<Host, "settings" | "system">): string {
  return path.join(agentHomeDir(host), SERVING_DIR);
}

/** A name as a file name can hold it: lower case letters, digits, and
 *  dashes, starting with a letter or a digit. */
export function servingName(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned === "" ? FALLBACK_NAME : cleaned;
}

function entryFile(dir: string, name: string): string {
  return path.join(dir, `${name}.json`);
}

/** The entry in one file, or null when it is not an entry, or its name is
 *  not the file's: an entry is only trusted to say what its file name
 *  says. */
function readEntry(dir: string, fileName: string): ServingEntry | null {
  if (!ENTRY_FILE.test(fileName)) {
    return null;
  }
  try {
    const parsed = ServingEntrySchema.safeParse(
      JSON.parse(fs.readFileSync(path.join(dir, fileName), "utf8")),
    );
    return parsed.success && `${parsed.data.name}.json` === fileName ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The entries of sessions that are still running. An entry whose process
 *  has gone is removed: a session ended by a signal never runs its exit
 *  hook. */
export function liveEntries(dir: string): ServingEntry[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const live: ServingEntry[] = [];
  for (const fileName of fs.readdirSync(dir)) {
    const entry = readEntry(dir, fileName);
    if (entry === null) {
      continue;
    }
    if (processState(entry.pid) === "gone") {
      fs.rmSync(path.join(dir, fileName), { force: true });
      continue;
    }
    live.push(entry);
  }
  return live;
}

/** `wanted`, or `wanted-2`, `wanted-3`, and so on: the first that no
 *  running session has. */
export function freeName(wanted: string, taken: string[]): string {
  if (!taken.includes(wanted)) {
    return wanted;
  }
  let count = 2;
  while (taken.includes(`${wanted}-${count}`)) {
    count += 1;
  }
  return `${wanted}-${count}`;
}

export function newKey(): string {
  return crypto.randomBytes(24).toString("hex");
}

/** Write an entry. It is written to a new file beside it and renamed into
 *  place, so a reader never finds it half written. */
export function writeEntry(dir: string, entry: ServingEntry): void {
  const file = entryFile(dir, entry.name);
  const draft = `${file}${DRAFT_SUFFIX}`;
  fs.rmSync(draft, { force: true });
  fs.writeFileSync(draft, JSON.stringify(entry) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(draft, file);
}

/** Remove a session's own entry. The path is built here from the
 *  directory and a checked name, so this only ever deletes an entry file.
 *  An entry another process wrote under the name since is left alone. */
export function removeEntry(dir: string, name: string, pid: number): void {
  const fileName = `${name}.json`;
  if (readEntry(dir, fileName)?.pid === pid) {
    fs.rmSync(path.join(dir, fileName), { force: true });
  }
}

/** The serving directory, made private when missing, or the reason it
 *  cannot be used. Checked before every use, because an entry holds a key. */
export function usableServingDir(
  host: Pick<Host, "settings" | "system">,
): { dir: string } | { refused: string } {
  const dir = servingDir(host);
  const refusal = ensureSessionsDir(dir);
  return refusal === null ? { dir } : refusal;
}

/** The sessions another agent can ask, without this process's own. */
export function otherServingAgents(dir: string, ownPid: number): ServingAgent[] {
  return liveEntries(dir)
    .filter((entry) => entry.pid !== ownPid)
    .map((entry) => ({ name: entry.name, folder: entry.folder }));
}

/** The sessions on this machine another agent can ask, without the
 *  calling process's own. For Agency code. */
export function _servingAgents(): ServingAgent[] {
  const dir = readableServingDir(currentHost());
  return dir === null ? [] : otherServingAgents(dir, process.pid);
}

/** The serving directory for a reader, or null when there is none or it
 *  cannot be trusted. A reader never makes the directory: only a session
 *  that serves does. */
function readableServingDir(host: Pick<Host, "settings" | "system">): string | null {
  if (!fs.existsSync(servingDir(host))) {
    return null;
  }
  const usable = usableServingDir(host);
  return "refused" in usable ? null : usable.dir;
}

/** Where a serving session listens, the name to connect under, and the
 *  key that proves it. Null when no running session has that name. For
 *  Agency code that connects, and never for a tool's result: the key is
 *  what lets a caller in. */
export function _servingAddress(
  name: string,
): { address: string; caller: string; key: string } | null {
  const dir = readableServingDir(currentHost());
  if (dir === null) {
    return null;
  }
  const entry = liveEntries(dir).find((each) => each.name === name);
  if (!entry) {
    return null;
  }
  return { address: `http://127.0.0.1:${entry.port}`, caller: SERVED_CALLER, key: entry.key };
}
