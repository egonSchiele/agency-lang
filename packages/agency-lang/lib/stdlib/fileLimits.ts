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

/** The path itself and every folder above it, root excluded. */
function pathAndAncestors(realPath: string): string[] {
  const names: string[] = [];
  let current = realPath;
  while (current !== "/" && current !== "" && current !== ".") {
    names.push(current);
    const slash = current.lastIndexOf("/");
    if (slash <= 0) break;
    current = current.slice(0, slash);
  }
  return names;
}

function matchesEntry(candidate: string, entry: string, baseDir: string): boolean {
  const stripped = entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry;
  return picomatch.isMatch(candidate, substituteDot(stripped, baseDir), { dot: true });
}

function firstMatch(candidates: string[], entries: string[], baseDir: string): string | null {
  for (const entry of entries) {
    if (candidates.some((candidate) => matchesEntry(candidate, entry, baseDir))) return entry;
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

  const dirHit = firstMatch(dirCandidates, limits.disallowedDirs, baseDir);
  if (dirHit !== null) return disallowedRefusal(realPath, "disallowedDirs", dirHit);
  const fileHit = firstMatch(fileCandidates, limits.disallowedFiles, baseDir);
  if (fileHit !== null) return disallowedRefusal(realPath, "disallowedFiles", fileHit);

  const hasAllowed = limits.allowedDirs.length > 0 || limits.allowedFiles.length > 0;
  if (!hasAllowed) return null;
  if (firstMatch(dirCandidates, limits.allowedDirs, baseDir) !== null) return null;
  if (firstMatch(fileCandidates, limits.allowedFiles, baseDir) !== null) return null;

  const missed = [
    limits.allowedDirs.length > 0 ? "allowedDirs" : null,
    limits.allowedFiles.length > 0 ? "allowedFiles" : null,
  ].filter((name): name is string => name !== null);
  return `This tool may not touch \`${realPath}\` (not in ${missed.join(" or ")}).`;
}
