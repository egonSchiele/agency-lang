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

/** Why a file tool may not touch `realPath`, or null when it may. All
 *  arguments are absolute real paths; nothing is read from disk. */
export function fileLimitsRefusal(
  realPath: string,
  limits: FileLimits,
  baseDir: string,
): string | null {
  const dirCandidates = pathAndAncestors(realPath);
  const fileCandidates = [realPath];
  const disallowedMatch = { baseDir, ignoreCase: true };

  const dirHit = firstMatch(dirCandidates, limits.disallowedDirs, disallowedMatch);
  if (dirHit !== null) return disallowedRefusal(realPath, "disallowedDirs", dirHit);
  const fileHit = firstMatch(fileCandidates, limits.disallowedFiles, disallowedMatch);
  if (fileHit !== null) return disallowedRefusal(realPath, "disallowedFiles", fileHit);

  // The allowed lists narrow each other: each non-empty one must hold, so
  // a caller given one cannot widen it with the other.
  if (outsideAllowed(dirCandidates, limits.allowedDirs, baseDir)) {
    return notAllowedRefusal(realPath, "allowedDirs");
  }
  if (outsideAllowed(fileCandidates, limits.allowedFiles, baseDir)) {
    return notAllowedRefusal(realPath, "allowedFiles");
  }
  return null;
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
