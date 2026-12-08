// The list of agents on this machine: what an entry in
// `<agency home>/agents/` holds, and how one file is read. The program
// that writes its entry (lib/serve/agent/servingRegistry.ts, Node only)
// and std::connect, which reads the list through the host
// (lib/stdlib/agentList.ts), both use it, so it imports no Node module.
// See docs/dev/agents/agent-listening.md.
import path from "#path";
import { z } from "zod";
import type { Host } from "../../host/host.js";
import { stripControlCharacters } from "../../utils/controlCharacters.js";
import { agencyHomeDir } from "../agencyHome.js";

/** The list's folder, under the agency home. */
export const AGENTS_DIR = "agents";
/** The only files the list's readers and writers read, write, or remove. */
export const ENTRY_FILE = /^[a-z0-9][a-z0-9-]{0,62}\.json$/;
/** The longest description an entry holds. A caller's model reads it. */
export const MAX_DESCRIPTION_LENGTH = 200;

export const ServingEntrySchema = z
  .object({
    /** What other agents call this program. */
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

/** `<agency home>/agents`. */
export function servingDir(host: Pick<Host, "settings" | "system">): string {
  return path.join(agencyHomeDir(host), AGENTS_DIR);
}

/** A description as an entry holds it: one line, with control characters
 *  replaced, at most `MAX_DESCRIPTION_LENGTH` characters. The program
 *  wrote it, and another program's model reads it. */
export function entryDescription(text: string): string {
  return Array.from(stripControlCharacters(text).replace(/\s+/g, " ").trim())
    .slice(0, MAX_DESCRIPTION_LENGTH)
    .join("");
}

/** A folder as a reader shows it: control characters replaced, and on one
 *  line. */
function shownFolder(text: string): string {
  return stripControlCharacters(text).replace(/[\n\t]/g, " ");
}

/** The entry in a file named `fileName` holding `text`, or null when it is
 *  not an entry, or its name is not the file's: an entry is only trusted
 *  to say what its file name says. The description and the folder are
 *  cleaned again here, because a model and an approval show them, and any
 *  program run by this user can write the file. */
export function parseEntry(fileName: string, text: string): ServingEntry | null {
  if (!ENTRY_FILE.test(fileName)) {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON, so not an entry. A reader skips it.
    return null;
  }
  const parsed = ServingEntrySchema.safeParse(json);
  if (!parsed.success || `${parsed.data.name}.json` !== fileName) {
    return null;
  }
  return {
    ...parsed.data,
    description: entryDescription(parsed.data.description),
    folder: shownFolder(parsed.data.folder),
  };
}
