// The list of Agency programs that other agents on this machine can ask:
// `<agency home>/agents/<name>.json`, one file per listening program. An
// entry holds the port the program listens on and a key a caller must
// send, so the files are readable by their owner only. See
// docs/dev/agents/agent-listening.md.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { z } from "zod";

import { ensureSessionsDir } from "../../debugger/attach/registry.js";
import type { Host } from "../../host/host.js";
import { processState } from "../../runDirectory/lock.js";
import { agencyHomeDir } from "../../runtime/agencyHome.js";
import { currentHost } from "../../runtime/currentHost.js";
import { stripControlCharacters } from "../../utils/controlCharacters.js";

const SERVING_DIR = "agents";
/** The only files this module reads, writes, or removes. */
const ENTRY_FILE = /^[a-z0-9][a-z0-9-]{0,62}\.json$/;
/** What an entry's file is called while it is being written. */
const DRAFT_SUFFIX = ".draft";
const FALLBACK_NAME = "agent";
/** The longest description an entry holds. A caller's model reads it. */
export const MAX_DESCRIPTION_LENGTH = 200;

/** The name every calling agent connects under. The key in the registry
 *  proves it, and a caller that sends the key is verified. */
export const SERVED_CALLER = "agency-agent";

export const ServingEntrySchema = z
  .object({
    /** What another agent's user calls this session. */
    name: z.string(),
    port: z.number().int().positive(),
    pid: z.number().int().positive(),
    /** What the program is for, in one line. A caller's model reads it to
     *  decide which agent to ask. */
    // A character can take two UTF-16 units, which is what `max` counts.
    description: z.string().max(MAX_DESCRIPTION_LENGTH * 2),
    /** The folder the program was started in. */
    folder: z.string(),
    /** What a caller sends with Connect to prove it could read this file. */
    key: z.string().min(1),
  })
  .strict();

export type ServingEntry = z.infer<typeof ServingEntrySchema>;

/** A program another agent can ask, without the key. */
export type ServingAgent = { name: string; description: string; folder: string };

export function servingDir(host: Pick<Host, "settings" | "system">): string {
  return path.join(agencyHomeDir(host), SERVING_DIR);
}

/** A description as an entry holds it: one line, with control characters
 *  replaced, at most `MAX_DESCRIPTION_LENGTH` characters. The program
 *  wrote it, and another program's model reads it. */
export function entryDescription(text: string): string {
  return Array.from(stripControlCharacters(text).replace(/\s+/g, " ").trim())
    .slice(0, MAX_DESCRIPTION_LENGTH)
    .join("");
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

export function newKey(): string {
  return crypto.randomBytes(24).toString("hex");
}

/** How many names are tried before giving up: `auth`, `auth-2`, and on. */
const MOST_NAMES = 50;

/** `wanted` for the first try, then `wanted-2`, `wanted-3`, and so on. */
function candidateName(wanted: string, attempt: number): string {
  return attempt === 1 ? wanted : `${wanted}-${attempt}`;
}

/** Puts a whole entry file at `file` if nothing is there, and says whether
 *  it did. The entry is written beside it and linked into place: a link
 *  fails when the name is taken, where a rename would replace the other
 *  session's entry, and a reader never finds the file half written. */
function placeEntry(file: string, entry: ServingEntry): boolean {
  const draft = `${file}.${entry.pid}${DRAFT_SUFFIX}`;
  fs.rmSync(draft, { force: true });
  fs.writeFileSync(draft, JSON.stringify(entry) + "\n", { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(draft, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/**
 * Take a name for a session and write its entry, in one step. Returns the
 * entry as written. The name is `wanted`, or `wanted-2`, `wanted-3`, and
 * so on: the first that no running session holds.
 *
 * Two sessions started together in one folder both want the folder's
 * name. Checking which names are free and writing afterwards would give
 * both the same one, and the second entry would replace the first.
 */
export function claimEntry(
  dir: string,
  wanted: string,
  entryNamed: (name: string) => ServingEntry,
): ServingEntry {
  for (let attempt = 1; attempt <= MOST_NAMES; attempt += 1) {
    const name = candidateName(wanted, attempt);
    const entry = entryNamed(name);
    if (placeEntry(entryFile(dir, name), entry)) {
      return entry;
    }
    // Taken. An entry whose process has gone is swept, and then the name
    // is free to try once more.
    const holders = liveEntries(dir).map((each) => each.name);
    if (!holders.includes(name) && placeEntry(entryFile(dir, name), entry)) {
      return entry;
    }
  }
  throw new Error(`every name from ${wanted} to ${wanted}-${MOST_NAMES} is taken`);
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
  // `ensureSessionsDir` refuses Windows too, in words about the debugger.
  if (process.platform === "win32") {
    return { refused: "serving keeps its keys in private files, which Windows lacks" };
  }
  const dir = servingDir(host);
  const refusal = ensureSessionsDir(dir);
  return refusal === null ? { dir } : refusal;
}

/** The sessions another agent can ask, without this process's own. */
export function otherServingAgents(dir: string, ownPid: number): ServingAgent[] {
  return liveEntries(dir)
    .filter((entry) => entry.pid !== ownPid)
    .map((entry) => ({ name: entry.name, description: entry.description, folder: entry.folder }));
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

/** The folder of the running session named `name`, or "" when there is
 *  none. It carries no key: `askAgent` shows it in the question it asks
 *  before it connects. */
export function _servingFolder(name: string): string {
  const dir = readableServingDir(currentHost());
  const entry = dir === null ? undefined : liveEntries(dir).find((each) => each.name === name);
  return entry?.folder ?? "";
}

/** Where a serving session listens, its folder, the name to connect
 *  under, and the key that proves it. Null when no running session has
 *  that name. For Agency code that connects, and never for a tool's
 *  result: the key is what lets a caller in. */
export function _servingAddress(
  name: string,
): { address: string; folder: string; caller: string; key: string } | null {
  const dir = readableServingDir(currentHost());
  if (dir === null) {
    return null;
  }
  const entry = liveEntries(dir).find((each) => each.name === name);
  if (!entry) {
    return null;
  }
  return {
    address: `http://127.0.0.1:${entry.port}`,
    folder: entry.folder,
    caller: SERVED_CALLER,
    key: entry.key,
  };
}
