// The writing side of the list of Agency programs that other agents on
// this machine can ask: `<agency home>/agents/<name>.json`, one file per
// listening program. An entry holds the port the program listens on and a
// key a caller must send, so the files are readable by their owner only.
// `listen` claims and removes entries here. std::connect reads the list
// through the host, in lib/stdlib/agentList.ts. See
// docs/dev/agents/agent-listening.md.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import { ensureSessionsDir } from "../../debugger/attach/registry.js";
import type { Host } from "../../host/host.js";
import { processState } from "../../runDirectory/lock.js";
import {
  ENTRY_FILE,
  parseEntry,
  servingDir,
  type ServingEntry,
} from "../../runtime/connections/agentList.js";

export {
  MAX_DESCRIPTION_LENGTH,
  ServingEntrySchema,
  entryDescription,
  servingDir,
  type ServingEntry,
} from "../../runtime/connections/agentList.js";

/** What an entry's file is called while it is being written. */
const DRAFT_SUFFIX = ".draft";
const FALLBACK_NAME = "agent";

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

/** The entry in one file, or null when it is not an entry. */
function readEntry(dir: string, fileName: string): ServingEntry | null {
  if (!ENTRY_FILE.test(fileName)) {
    return null;
  }
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, fileName), "utf8");
  } catch {
    // Gone since the folder was read, or not a file.
    return null;
  }
  return parseEntry(fileName, text);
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
