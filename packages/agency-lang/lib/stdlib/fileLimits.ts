import picomatch from "picomatch";
import { bashGlobMayName } from "../runtime/bashGlob.js";
import { substituteDot } from "../runtime/policy.js";

/** The four optional lists a file tool takes. All empty means no limits. */
export type FileLimits = {
  allowedDirs: string[];
  allowedFiles: string[];
  disallowedDirs: string[];
  disallowedFiles: string[];
};

export const NO_FILE_LIMITS: FileLimits = {
  allowedDirs: [],
  allowedFiles: [],
  disallowedDirs: [],
  disallowedFiles: [],
};

/** The path itself and every folder above it, `/` included, so a `/`
 *  entry covers every absolute path. */
function pathAndAncestors(realPath: string): string[] {
  const names: string[] = [];
  let current = realPath;
  while (current !== "/" && current !== "" && current !== ".") {
    names.push(current);
    const slash = current.lastIndexOf("/");
    if (slash < 0) return names;
    current = slash === 0 ? "/" : current.slice(0, slash);
  }
  if (current === "/") names.push("/");
  return names;
}

/** How a list's entries are matched. The disallowed lists ignore case: on
 *  a filesystem that ignores it, a folder that does not exist yet keeps
 *  its written case (`.GIT`), and git still takes `.GIT` for `.git`.
 *  Ignoring case there only ever refuses more. */
type MatchOptions = { baseDir: string; ignoreCase: boolean };

function matchesEntry(candidate: string, entry: string, options: MatchOptions): boolean {
  const stripped = entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry;
  return picomatch.isMatch(candidate, substituteDot(stripped, options.baseDir), {
    dot: true,
    nocase: options.ignoreCase,
  });
}

function firstMatch(candidates: string[], entries: string[], options: MatchOptions): string | null {
  for (const entry of entries) {
    if (candidates.some((candidate) => matchesEntry(candidate, entry, options))) return entry;
  }
  return null;
}

function disallowedRefusal(realPath: string, listName: string, entry: string): string {
  return `This tool may not touch \`${realPath}\` (${listName}: \`${entry}\`).`;
}

/** The path a file tool was asked about: its real path, and the absolute
 *  path as written (links not followed). The lexical path defaults to the
 *  real one. */
export type CheckedPath = { realPath: string; lexicalPath?: string };

/** What a checked path is. A search starts in a folder and walks past
 *  others, and a folder is never a file: `allowedFiles: ["**\/*.md"]`
 *  would otherwise refuse every folder a search starts in or walks into. */
export type PathKind = "file" | "folder";

/** Why a file tool may not touch the path, or null when it may. All
 *  arguments are absolute; nothing is read from disk. The disallowed lists
 *  are checked against both spellings, so a link named `.env` whose target
 *  has another name is still refused; the allowed lists see only the real
 *  path, so a link cannot reach outside them. A folder is checked against
 *  the two folder lists only; a file against all four. */
export function fileLimitsRefusal(
  checked: CheckedPath,
  limits: FileLimits,
  baseDir: string,
  kind: PathKind = "file",
): string | null {
  const { realPath } = checked;
  const spellings = uniqueSpellings(realPath, checked.lexicalPath ?? realPath);
  const disallowedMatch = { baseDir, ignoreCase: true };
  const isFile = kind === "file";

  const dirHit = firstMatch(
    spellings.flatMap(pathAndAncestors),
    limits.disallowedDirs,
    disallowedMatch,
  );
  if (dirHit !== null) return disallowedRefusal(realPath, "disallowedDirs", dirHit);
  const fileHit = isFile ? firstMatch(spellings, limits.disallowedFiles, disallowedMatch) : null;
  if (fileHit !== null) return disallowedRefusal(realPath, "disallowedFiles", fileHit);

  // The allowed lists narrow each other: each non-empty one must hold, so
  // a caller given one cannot widen it with the other.
  if (outsideAllowed(pathAndAncestors(realPath), limits.allowedDirs, baseDir)) {
    return notAllowedRefusal(realPath, "allowedDirs");
  }
  if (isFile && outsideAllowed([realPath], limits.allowedFiles, baseDir)) {
    return notAllowedRefusal(realPath, "allowedFiles");
  }
  return null;
}

/** Whether any of the four lists has an entry. */
export function hasFileLimits(limits: FileLimits): boolean {
  return (
    limits.allowedDirs.length > 0 ||
    limits.allowedFiles.length > 0 ||
    limits.disallowedDirs.length > 0 ||
    limits.disallowedFiles.length > 0
  );
}

function uniqueSpellings(realPath: string, lexicalPath: string): string[] {
  return lexicalPath === realPath ? [realPath] : [realPath, lexicalPath];
}

/** Whether a non-empty allowed list leaves out every candidate. An empty
 *  list sets no limit. */
function outsideAllowed(candidates: string[], entries: string[], baseDir: string): boolean {
  return (
    entries.length > 0 && firstMatch(candidates, entries, { baseDir, ignoreCase: false }) === null
  );
}

function notAllowedRefusal(realPath: string, listName: string): string {
  return `This tool may not touch \`${realPath}\` (not in ${listName}).`;
}

/** One file a shell line touches, as Safe Bash's `accessesOf` reads it:
 *  `mode` is read, search, list, find, write or remove. */
export type FileAccess = { mode: string; path: string };

/** The characters bash expands in a path word, in the dialect
 *  `bashGlobMayName` reads. */
const BASH_GLOB = /[*?[]/;

/** Why a shell line may not touch one of `accesses`, or null when it may
 *  touch them all: the first refusal, in order. Paths are absolute and, up
 *  to their first glob, already spelled as their real path (the caller
 *  resolves them, as `prepareFile` does); nothing is read from disk. A
 *  path without a glob is checked as a file tool checks it. A path with a
 *  glob is refused when, expanded by bash, it could name a disallowed entry
 *  (compared ignoring case, as the disallowed lists are), or when it can't
 *  be shown to stay inside the allowed lists. */
export function accessesRefusal(
  accesses: FileAccess[],
  limits: FileLimits,
  baseDir: string,
): string | null {
  for (const access of accesses) {
    const refusal = BASH_GLOB.test(access.path)
      ? globRefusal(access.path, limits, baseDir)
      : fileLimitsRefusal({ realPath: access.path }, limits, baseDir);
    if (refusal !== null) return refusal;
  }
  return null;
}

function globRefusal(glob: string, limits: FileLimits, baseDir: string): string | null {
  const dirHit = limits.disallowedDirs.find((entry) => globMayName(glob, entry, baseDir, true));
  if (dirHit !== undefined) return disallowedRefusal(glob, "disallowedDirs", dirHit);
  const fileHit = limits.disallowedFiles.find((entry) => globMayName(glob, entry, baseDir, false));
  if (fileHit !== undefined) return disallowedRefusal(glob, "disallowedFiles", fileHit);
  // A glob's files are known only once bash expands it, so it can't be
  // shown to match an allowed file.
  if (limits.allowedFiles.length > 0) return notAllowedRefusal(glob, "allowedFiles");
  // Every name a glob can stand for sits under its literal folders, so
  // those folders inside an allowed folder are enough.
  if (outsideAllowed(pathAndAncestors(literalFolders(glob)), limits.allowedDirs, baseDir)) {
    return notAllowedRefusal(glob, "allowedDirs");
  }
  return null;
}

/** The folders of `glob` before its first segment with a glob, `/` when
 *  the glob starts at the top. */
function literalFolders(glob: string): string {
  const segments = glob.split("/");
  const firstGlob = segments.findIndex((segment) => BASH_GLOB.test(segment));
  const literal = segments.slice(0, firstGlob).join("/");
  return literal === "" ? "/" : literal;
}

/** Whether `glob`, expanded by bash, could name what `entry` keeps out. A
 *  `**`/name entry is a name at any depth: for a `…Dirs` entry any segment
 *  may be it, for a `…Files` entry the last. Any other entry is read as
 *  the text of a path: for a `…Dirs` entry the glob or a folder above it
 *  may name it, for a `…Files` entry the glob itself. */
function globMayName(glob: string, entry: string, baseDir: string, isDirs: boolean): boolean {
  const stripped = entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry;
  const pattern = substituteDot(stripped, baseDir).toLowerCase();
  const lower = glob.toLowerCase();
  const anyDepth = /^\*\*\/([^/]+)$/.exec(pattern);
  if (anyDepth !== null) {
    const name = anyDepth[1];
    const segments = lower.split("/").filter((segment) => segment !== "");
    const candidates = isDirs ? segments : segments.slice(-1);
    return candidates.some((segment) => bashGlobMayName(segment, name));
  }
  const candidates = isDirs ? pathAndAncestors(lower) : [lower];
  return candidates.some((candidate) => bashGlobMayName(candidate, pattern));
}
