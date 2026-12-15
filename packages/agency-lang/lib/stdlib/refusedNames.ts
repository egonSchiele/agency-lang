// The names a grep Safe Bash hands to bash must skip: what the file limits
// refuse, and the links a glob would hand it. The grep tool's own walk
// checks every entry's full path and follows no link. A real grep can only
// be told names to skip, so this looks at the folders it is about to
// search and finds the names.

import path from "#path";
import { bashGlobMayName } from "../runtime/bashGlob.js";
import { currentHost } from "../runtime/currentHost.js";
import type { FileLimits } from "./fileLimits.js";
import type { RealLimits } from "./prepareFile.js";
import { approvedRoot, limitsRefusal, searchLimits, walkDir } from "./shell.js";

/** What a command line can reasonably hold. Each name is written twice. */
const MAX_NAMES = 100;

/** A walk of this many entries takes about five seconds. It is not counted
 *  in the line's time limit, so it needs a limit of its own. */
const MAX_ENTRIES = 100_000;

const USE_PLAIN_GREP =
  "Use a plain `grep -rn <pattern> <folder>`: safeBash runs that one itself and checks every path.";

export type RealSearch = {
  /** The real paths of the folders the command searches. */
  folders: string[];
  /** The globs in the command's paths, each with the real path of the
   *  folder it is in. bash expands one to that folder's own entries. */
  globs: { folder: string; glob: string }[];
  /** The real path of every file and folder the command names. */
  named: string[];
  /** The names the command already skips. */
  skipped: string[];
};

/** Names as keys. No prototype, since a file can be named `constructor`. */
type Names = Record<string, true>;

/** The entry names a command would meet: those it must skip, and the rest. */
type MetNames = { refused: Names; allowed: Names };

/** The names, as spelled on disk, that `search` must skip. They are what
 *  `limits` refuse there, `.` in an entry standing for `baseDir`, and,
 *  with limits or without, the links its globs match: grep follows a link
 *  it is named, out of the folder the question was about. Fails when
 *  skipping by name would not do: an allowed entry, or part of a path the
 *  command names, has one of the names, so grep would leave that out too
 *  and print nothing about it. What .gitignore ignores counts, because
 *  grep reads it. */
export async function _refusedNamesUnder(
  search: RealSearch,
  limits: FileLimits,
  baseDir: string,
): Promise<string[]> {
  const kept = await searchLimits(limits, baseDir);
  const met: MetNames = { refused: Object.create(null), allowed: Object.create(null) };
  await meetGlobs(search, kept, met);
  // With nothing to refuse, nothing found further down could matter.
  if (kept !== null || Object.keys(met.refused).length > 0) {
    await meetFolders(search, kept, met);
  }
  const names = Object.keys(met.refused);
  if (names.length > MAX_NAMES) {
    throw new Error(`this search must skip over ${MAX_NAMES} names. ${USE_PLAIN_GREP}`);
  }
  const inNamedPaths = search.named.flatMap((named) => named.split("/"));
  const shared = names.find((name) => met.allowed[name] || inNamedPaths.includes(name));
  if (shared !== undefined) {
    throw new Error(
      `grep can only skip by name, and to skip every \`${shared}\` would leave out one it may search. ${USE_PLAIN_GREP}`,
    );
  }
  return names;
}

/** The entries each glob may expand to: its folder's links and files. */
async function meetGlobs(
  search: RealSearch,
  limits: RealLimits | null,
  met: MetNames,
): Promise<void> {
  const { files } = currentHost();
  for (const { folder, glob } of search.globs) {
    const approved = await approvedRoot(currentHost(), folder, ".", []);
    for (const name of await files.linkNames(approved, ".")) {
      if (bashGlobMayName(glob, name)) met.refused[name] = true;
    }
    for (const { name, type } of await files.list(approved, ".")) {
      if (type === "dir" || !bashGlobMayName(glob, name)) continue;
      const isRefused = limitsRefusal(path.join(folder, name), "file", limits) !== null;
      (isRefused ? met.refused : met.allowed)[name] = true;
    }
  }
}

/** Everything under the folders the command searches. */
async function meetFolders(
  search: RealSearch,
  limits: RealLimits | null,
  met: MetNames,
): Promise<void> {
  const host = currentHost();
  let entries = 0;
  for (const folder of search.folders) {
    await walkDir(
      host,
      await approvedRoot(host, folder, ".", []),
      ".",
      async (_rel, entry) => {
        met.allowed[entry.name] = true;
        entries += 1;
        return entries <= MAX_ENTRIES;
      },
      {
        limits,
        skipped: search.skipped,
        onRefused: (name) => {
          met.refused[name] = true;
        },
      },
    );
    if (entries > MAX_ENTRIES) {
      throw new Error(`\`${folder}\` is too large to check name by name. ${USE_PLAIN_GREP}`);
    }
  }
}
