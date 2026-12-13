import path from "#path";
import { currentHost } from "../runtime/currentHost.js";
import {
  escapeGlob,
  substituteDot,
  substitutePlaceholders,
  type PolicyDirs,
} from "../runtime/policy.js";
import { resolvePolicyDirs } from "../runtime/policyDirs.js";
import {
  accessesRefusal,
  compiledRefusal,
  compileFileLimits,
  type CompiledLimits,
  type FileAccess,
  type FileLimits,
} from "./fileLimits.js";
import type { ContainedPath, FileOperation } from "./prepareContainedPath.js";

/**
 * One path to its real folder and name, checked against the four limit
 * lists. A non-empty `baseDir` resolves a relative `file` first. In the
 * lists, `.` is spelled as the real path of `baseDir` (or the host's working
 * folder), `<home>`, `<agent-home>` and `<agency>` as a policy's `dir`
 * patterns spell them, and each entry's literal folders as their real path,
 * so an entry given through a link (macOS `/tmp`) still matches. Throws the
 * refusal's message before any interrupt exists.
 */
export async function prepareFile(
  file: string,
  operation: FileOperation,
  mayBeMissing: boolean,
  limits: FileLimits,
  baseDir: string,
): Promise<ContainedPath> {
  const host = currentHost();
  const { compiled } = await realLimitsAt(limits, baseDir);
  const resolved = withBase(file, baseDir);
  const located = await host.files.locateFile(resolved, operation, mayBeMissing);
  const checked = {
    realPath: path.join(located.dir, located.filename),
    lexicalPath: path.resolve(host.system.cwd(), resolved),
  };
  const refusal = compiledRefusal(checked, compiled);
  if (refusal !== null) {
    throw new Error(refusal);
  }
  return located;
}

/** What an entry's spelling depends on. */
type EntryContext = {
  realBase: string;
  placeholders: PolicyDirs;
  realDir: (dir: string) => Promise<string>;
};

/** The limits with every entry spelled for matching, the real folder a
 *  `.` in them stands for, and the same limits compiled, for checking many
 *  paths (`compiledRefusal`). */
export type RealLimits = { limits: FileLimits; realBase: string; compiled: CompiledLimits };

/**
 * `limits` made ready to match real paths: `.` becomes the real path of
 * `baseDir` (the host's working folder when it is ""), the placeholders
 * are filled in, and each entry's literal folders are spelled as their
 * real path. Every check of file limits starts here, so a file tool, a
 * shell line and a search read the same entries the same way.
 */
export async function realLimitsAt(limits: FileLimits, baseDir: string): Promise<RealLimits> {
  const host = currentHost();
  const realDir = (dir: string): Promise<string> => host.files.realDir(dir);
  const placeholders = resolvePolicyDirs(host);
  const realBase = await realDir(baseDir === "" ? host.system.cwd() : baseDir);
  const real = await realFileLimits(limits, { realBase, placeholders, realDir });
  return { limits: real, realBase, compiled: compileFileLimits(real, realBase) };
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
  const { limits: realLimits, realBase } = await realLimitsAt(limits, baseDir);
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
 * The entry with `.` and the placeholders substituted and its leading
 * literal folders spelled as their real path, the way `locateFile` spells
 * the path it checks: a link in them is followed, and a part that does not
 * exist yet stays as written. An entry that starts with `**` (`**` +
 * `/.git`) or whose folders cannot be resolved keeps its folders as
 * written. Any other relative entry (`~/.ssh`, a bare `secrets`, `*.pem`)
 * would match no absolute path, since only `**` crosses its leading `/`,
 * so it throws instead.
 */
async function realEntry(entry: string, listName: string, context: EntryContext): Promise<string> {
  const stripped = entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry;
  const spelled = substituteDot(
    substitutePlaceholders(stripped, context.placeholders),
    context.realBase,
  );
  const segments = spelled.split("/");
  if (!spelled.startsWith("/")) {
    if (spelled.startsWith("**")) return spelled;
    throw new Error(unusableEntryMessage(listName, entry));
  }
  const firstGlob = segments.findIndex(isGlobSegment);
  const literalCount = firstGlob === -1 ? segments.length : firstGlob;
  const literal = segments.slice(0, literalCount).map(unescapeGlob).join("/");
  if (literal === "") return spelled;
  let real: string;
  try {
    real = await context.realDir(literal);
  } catch {
    return spelled;
  }
  return [escapeGlob(real), ...segments.slice(literalCount)].join("/");
}

function unusableEntryMessage(listName: string, entry: string): string {
  return (
    `${listName} entry "${entry}" is not a path this check can match. Write an absolute ` +
    `path, "./..." for the working folder, "<home>/..." for the home folder, or a glob ` +
    `starting with "**", such as "**/secrets" or "**/*.pem".`
  );
}

/** All four lists with their entries spelled for matching. Runs before
 *  `locateFile`, so no await falls between the locate and the question. */
async function realFileLimits(limits: FileLimits, context: EntryContext): Promise<FileLimits> {
  const realList = (listName: keyof FileLimits): Promise<string[]> =>
    Promise.all(limits[listName].map((entry) => realEntry(entry, listName, context)));
  return {
    allowedDirs: await realList("allowedDirs"),
    allowedFiles: await realList("allowedFiles"),
    disallowedDirs: await realList("disallowedDirs"),
    disallowedFiles: await realList("disallowedFiles"),
  };
}
