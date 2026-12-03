import path from "#path";
import { currentHost } from "../runtime/currentHost.js";
import { escapeGlob, substituteDot } from "../runtime/policy.js";
import {
  accessesRefusal,
  fileLimitsRefusal,
  type FileAccess,
  type FileLimits,
} from "./fileLimits.js";
import type { ContainedPath, FileOperation } from "./prepareContainedPath.js";

/**
 * One path to its real folder and name, checked against the four limit
 * lists. A non-empty `baseDir` resolves a relative `file` first; the lists'
 * `.` entries are spelled against the real path of `baseDir` (or the host's
 * working folder), and each entry's literal folders are spelled as their
 * real path, so an entry given through a link (macOS `/tmp`) still matches.
 * Throws the refusal's message before any interrupt exists.
 */
export async function prepareFile(
  file: string,
  operation: FileOperation,
  mayBeMissing: boolean,
  limits: FileLimits,
  baseDir: string,
): Promise<ContainedPath> {
  const host = currentHost();
  const realDir = (dir: string): Promise<string> => host.files.realDir(dir);
  const realBase = await realDir(baseDir === "" ? host.system.cwd() : baseDir);
  const realLimits = await realFileLimits(limits, realBase, realDir);
  const resolved = withBase(file, baseDir);
  const located = await host.files.locateFile(resolved, operation, mayBeMissing);
  const refusal = fileLimitsRefusal(path.join(located.dir, located.filename), realLimits, realBase);
  if (refusal !== null) {
    throw new Error(refusal);
  }
  return located;
}

/**
 * Why a shell line may not touch one of its file accesses, or null. Each
 * access's literal folders (up to its first glob) and each list entry are
 * spelled as their real path first, the way `prepareFile` spells a tool's
 * path, so a link (`g` → `.git`) or a change of case can't step around a
 * disallowed entry. `baseDir` is the folder the line runs in.
 */
export async function realAccessesRefusal(
  accesses: FileAccess[],
  limits: FileLimits,
  baseDir: string,
): Promise<string | null> {
  const host = currentHost();
  const realDir = (dir: string): Promise<string> => host.files.realDir(dir);
  const realBase = await realDir(baseDir === "" ? host.system.cwd() : baseDir);
  const realLimits = await realFileLimits(limits, realBase, realDir);
  const realAccesses: FileAccess[] = [];
  for (const access of accesses) {
    realAccesses.push({ mode: access.mode, path: await realLiteralFolders(access.path, realDir) });
  }
  return accessesRefusal(realAccesses, realLimits, realBase);
}

/** `accessPath` with the part before its first glob segment spelled as its
 *  real path. A part that can't be resolved is kept as written. */
async function realLiteralFolders(
  accessPath: string,
  realDir: (dir: string) => Promise<string>,
): Promise<string> {
  const segments = accessPath.split("/");
  const firstGlob = segments.findIndex((segment) => /[*?[]/.test(segment));
  const literalCount = firstGlob === -1 ? segments.length : firstGlob;
  const literal = segments.slice(0, literalCount).join("/");
  if (literal === "") return accessPath;
  try {
    const real = await realDir(literal);
    return [real, ...segments.slice(literalCount)].join("/");
  } catch {
    return accessPath;
  }
}

function withBase(file: string, baseDir: string): string {
  if (baseDir === "" || file === "" || file.startsWith("~")) {
    return file;
  }
  return path.resolve(baseDir, file);
}

/** The glob characters that end an entry's literal folders. */
const GLOB_CHARACTERS = /[*?[\]{}!]/;

function isGlobSegment(segment: string): boolean {
  return GLOB_CHARACTERS.test(segment.replace(/\\./g, ""));
}

function unescapeGlob(segment: string): string {
  return segment.replace(/\\(.)/g, "$1");
}

/**
 * The entry with its leading literal folders spelled as their real path,
 * the way `locateFile` spells the path it checks: a link in them is
 * followed, and a part that does not exist yet stays as written. An entry
 * that is not absolute after `.` is substituted, one that starts with a
 * glob (`**` + `/.git`), or one whose folders cannot be resolved is kept
 * as written.
 */
async function realEntry(
  entry: string,
  realBase: string,
  realDir: (dir: string) => Promise<string>,
): Promise<string> {
  const stripped = entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry;
  const spelled = substituteDot(stripped, realBase);
  if (!spelled.startsWith("/")) return entry;
  const segments = spelled.split("/");
  const firstGlob = segments.findIndex(isGlobSegment);
  const literalCount = firstGlob === -1 ? segments.length : firstGlob;
  const literal = segments.slice(0, literalCount).map(unescapeGlob).join("/");
  if (literal === "") return entry;
  let real: string;
  try {
    real = await realDir(literal);
  } catch {
    return entry;
  }
  return [escapeGlob(real), ...segments.slice(literalCount)].join("/");
}

/** All four lists with their entries' literal folders resolved. Runs
 *  before `locateFile`, so no await falls between the locate and the
 *  question. */
async function realFileLimits(
  limits: FileLimits,
  realBase: string,
  realDir: (dir: string) => Promise<string>,
): Promise<FileLimits> {
  const realList = (entries: string[]): Promise<string[]> =>
    Promise.all(entries.map((entry) => realEntry(entry, realBase, realDir)));
  return {
    allowedDirs: await realList(limits.allowedDirs),
    allowedFiles: await realList(limits.allowedFiles),
    disallowedDirs: await realList(limits.disallowedDirs),
    disallowedFiles: await realList(limits.disallowedFiles),
  };
}
