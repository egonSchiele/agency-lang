// The names a grep Safe Bash hands to bash must skip to keep to the file
// limits. The grep tool's own walk checks every entry's full path. A real
// grep can only be told names to skip, so this looks at the folders it is
// about to search and finds the names the limits refuse there.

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
  /** The globs bash expands for the command, each with the real path of
   *  the folder it is in. Only that folder's own files and links count. */
  globs: { folder: string; glob: string }[];
  /** The real path of every file and folder the command names. */
  named: string[];
  /** The names the command already skips. */
  skipped: string[];
};

/** The names, as spelled on disk, of what `limits` refuse under the folders
 *  of `search`, `.` in an entry standing for `baseDir`. Fails when skipping
 *  by name would not do: an allowed entry, or part of a path the command
 *  names, has a refused name, so grep would leave that out too and print
 *  nothing about it. A link a glob matches counts as refused when it leads
 *  to a folder or to a file the limits refuse. What .gitignore ignores counts, because grep reads
 *  it. */
export async function _refusedNamesUnder(
  search: RealSearch,
  limits: FileLimits,
  baseDir: string,
): Promise<string[]> {
  const kept = await searchLimits(limits, baseDir);
  if (kept === null) return [];
  const { refused, allowed, links } = await namesUnder(search, kept);
  const names = Object.keys(refused);
  if (names.length > MAX_NAMES) {
    throw new Error(
      `the file limits keep this search out of over ${MAX_NAMES} names. ${USE_PLAIN_GREP}`,
    );
  }
  const inNamedPaths = search.named.flatMap((named) => named.split("/"));
  const shared = names.find((name) => allowed[name] || inNamedPaths.includes(name));
  if (shared !== undefined) {
    const what = links[shared]
      ? `\`${shared}\` here is a link to a folder or to a file the file limits refuse, so grep would have to skip every \`${shared}\``
      : `to keep to the file limits, grep would have to skip every \`${shared}\``;
    throw new Error(`${what}, and one of them is allowed. ${USE_PLAIN_GREP}`);
  }
  return names;
}

/** Names as keys. No prototype, since a file can be named `constructor`. */
type Names = Record<string, true>;

/** Every entry name the command would meet, by what the limits say of it. */
async function namesUnder(
  search: RealSearch,
  limits: RealLimits,
): Promise<{ refused: Names; allowed: Names; links: Names }> {
  const host = currentHost();
  const refused: Names = Object.create(null);
  const allowed: Names = Object.create(null);
  /** The refused names that are links, for the message. */
  const links: Names = Object.create(null);
  for (const { folder, glob } of search.globs) {
    const approved = await approvedRoot(host, folder, ".", []);
    const files = (await host.files.list(approved, ".")).filter(
      (entry) => entry.type !== "dir" && bashGlobMayName(glob, entry.name),
    );
    for (const { name } of files) {
      const isRefused = limitsRefusal(path.join(folder, name), "file", limits) !== null;
      (isRefused ? refused : allowed)[name] = true;
    }
    // Bash hands grep a link the glob matches, and grep reads what a link
    // named on its command line points at. A link to a file the limits
    // allow is read like that file. One to a refused file is skipped. So
    // is one to a folder: under `-r` grep would walk it, and no walk here
    // looked inside. A link that points nowhere has nothing to read.
    for (const link of await host.files.links(approved, ".")) {
      if (link.target === null || !bashGlobMayName(glob, link.name)) continue;
      const isRefused = link.type !== "file" || limitsRefusal(link.target, "file", limits) !== null;
      (isRefused ? refused : allowed)[link.name] = true;
      if (isRefused) links[link.name] = true;
    }
  }
  let entries = 0;
  for (const folder of search.folders) {
    await walkDir(
      host,
      await approvedRoot(host, folder, ".", []),
      ".",
      async (_rel, entry) => {
        allowed[entry.name] = true;
        entries += 1;
        return entries <= MAX_ENTRIES;
      },
      {
        limits,
        skipped: search.skipped,
        onRefused: (name) => {
          refused[name] = true;
        },
      },
    );
    if (entries > MAX_ENTRIES) {
      throw new Error(
        `\`${folder}\` is too large to check against the file limits. ${USE_PLAIN_GREP}`,
      );
    }
  }
  return { refused, allowed, links };
}
