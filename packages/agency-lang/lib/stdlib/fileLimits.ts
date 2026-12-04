import picomatch from "picomatch";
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

/** Why a file tool may not touch the path, or null when it may. All
 *  arguments are absolute; nothing is read from disk. The disallowed lists
 *  are checked against both spellings, so a link named `.env` whose target
 *  has another name is still refused; the allowed lists see only the real
 *  path, so a link cannot reach outside them. */
export function fileLimitsRefusal(
  checked: CheckedPath,
  limits: FileLimits,
  baseDir: string,
): string | null {
  const { realPath } = checked;
  const spellings = uniqueSpellings(realPath, checked.lexicalPath ?? realPath);
  const disallowedMatch = { baseDir, ignoreCase: true };

  const dirHit = firstMatch(
    spellings.flatMap(pathAndAncestors),
    limits.disallowedDirs,
    disallowedMatch,
  );
  if (dirHit !== null) return disallowedRefusal(realPath, "disallowedDirs", dirHit);
  const fileHit = firstMatch(spellings, limits.disallowedFiles, disallowedMatch);
  if (fileHit !== null) return disallowedRefusal(realPath, "disallowedFiles", fileHit);

  // The allowed lists narrow each other: each non-empty one must hold, so
  // a caller given one cannot widen it with the other.
  if (outsideAllowed(pathAndAncestors(realPath), limits.allowedDirs, baseDir)) {
    return notAllowedRefusal(realPath, "allowedDirs");
  }
  if (outsideAllowed([realPath], limits.allowedFiles, baseDir)) {
    return notAllowedRefusal(realPath, "allowedFiles");
  }
  return null;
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
