import { compileGrepQuery, type GrepPlan, type GrepQuery } from "./grepQuery.js";
import path from "#path";
import { anyChar, capture, char, many, map, noneOf, or, Parser, sepBy, seqC, str } from "tarsec";
import { getRuntimeContext } from "../runtime/asyncContext.js";
import { currentHost } from "../runtime/currentHost.js";
import {
  sandboxHosts,
  shellSandboxOf,
  type Entry,
  type Host,
  type Root,
  type ShellSandbox,
} from "../host/host.js";
import { rootPath } from "../host/roots.js";
import type { RuntimeContext } from "../runtime/state/context.js";
import type { StateStack } from "../runtime/state/stateStack.js";
import type { ThreadStore } from "../runtime/state/threadStore.js";
import { abortableShell, abortableSpawn, AbortableSpawnOptions, SpawnResult } from "./abortable.js";
import { checkAllowBlockList } from "./allowBlockList.js";
import { assertContained } from "./assertContained.js";
import { resolveCwdPath, resolveDir } from "./resolveDir.js";
import { expandTilde, resolveBashPath, type TildeMode } from "./prepareContainedPath.js";
import {
  compiledRefusal,
  hasFileLimits,
  NO_FILE_LIMITS,
  type CheckedPath,
  type FileLimits,
  type PathKind,
} from "./fileLimits.js";
import { realLimitsAt, type RealLimits } from "./prepareFile.js";
import {
  type GitignoreFile,
  ignoresWholeDirectory,
  isIgnored,
  readGitignore,
  parseGitignore,
  repositoryAncestors,
} from "./gitignore.js";

function buildSpawnOptions(
  cwd: string,
  timeout: number,
  stdin: string,
  signal: AbortSignal,
): AbortableSpawnOptions {
  const options: AbortableSpawnOptions = { signal };
  if (cwd) options.cwd = cwd;
  if (timeout > 0) options.timeout = timeout;
  if (stdin) options.input = stdin;
  return options;
}

/**
 * Resolve a spawn `cwd` (empty string = inherit the parent's cwd) and verify
 * the directory EXISTS before handing it to `child_process.spawn`.
 *
 * Node reports a missing spawn cwd as `spawn <command> ENOENT` — which reads
 * as "the executable wasn't found" and gives an LLM agent nothing to act on.
 * It fires whenever the agent points `cwd` at a directory it hasn't created
 * yet — e.g. `setAgentCwd("/tmp/build")` (or `bash(cwd: "/tmp/build")`) before
 * the `mkdir`, a chicken-and-egg the shell can't resolve because it can't even
 * start in a directory that doesn't exist. Fail early with a clear, actionable
 * message instead so the model creates the directory first.
 */
/**
 * A cwd containing newlines, angle brackets, or null bytes is never a real
 * path — it is a corrupted tool-call argument (models occasionally leak
 * fragments of their own function-calling markup, e.g. "</parameter>", into
 * argument values). Without this check the garbage gets appended to a real
 * path in a "directory does not exist" error, which reads as "my workspace
 * is gone" — and agents have abandoned a correct working directory over it.
 * The message must say the opposite: the filesystem is fine, fix the call.
 */
function rejectCorruptedCwd(cwd: string): void {
  const found = ["\n", "\r", "<", ">", "\0"].filter((ch) => cwd.includes(ch));
  if (found.length === 0) return;
  const shown = found.map((ch) => JSON.stringify(ch)).join(", ");
  throw new Error(
    `The cwd argument is not a valid path: it contains ${shown}. ` +
      `This is a corrupted tool-call argument, not a filesystem problem — ` +
      `your working directory is unchanged and any files you created are ` +
      `still there. Retry the call with a plain path, or omit cwd to use ` +
      `the current directory.`,
  );
}

export async function resolveSpawnCwd(
  host: Host,
  cwd: string,
  allowedPaths: string[],
): Promise<string> {
  if (!cwd) return "";
  rejectCorruptedCwd(cwd);
  const resolved = await resolveDir(host, cwd, allowedPaths);
  const info = await host.files.stat(await host.files.root(resolved), ".");
  if (info === null) {
    throw new Error(
      `Working directory does not exist: ${resolved}. ` +
        "Create it first (e.g. `mkdir -p` from an existing directory, or " +
        "another tool to create directories that you have access to) " +
        "before running a command there.",
    );
  }
  if (info.kind !== "dir") {
    throw new Error(`Working directory is not a directory: ${resolved}.`);
  }
  return resolved;
}

export type ExecOptions = {
  /**
   * Allow-list of executable names. When set, only commands whose
   * `command` matches one of these strings (case-insensitive,
   * whitespace-trimmed) will run. Empty / unset = no restriction.
   * Pair with `allowedPaths` to also pin the working directory.
   */
  allowedExecutables?: string[];
  /**
   * Block-list of executable names. When set, any command whose
   * `command` matches one of these strings is rejected.
   */
  blockedCommands?: string[];
  /**
   * Directory-allow-list for `cwd`. When set, `cwd` must resolve
   * inside one of these roots (symlink-aware). Empty / unset = no
   * restriction.
   */
  allowedPaths?: string[];
};

/**
 * Run a subprocess with abort propagation. `abortableSpawn` sends
 * SIGTERM to the child when the signal fires and rejects with
 * `AgencyCancelledError`. Previously a slow subprocess kept running
 * and held its stdout/stderr pipes open even after the user cancelled.
 */
async function execImpl(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  command: string,
  args: string[],
  cwd: string,
  timeout: number,
  stdin: string,
  options?: ExecOptions,
): Promise<SpawnResult> {
  const cmdError = checkAllowBlockList(
    [command],
    options?.allowedExecutables ?? [],
    options?.blockedCommands ?? [],
  );
  if (cmdError) throw new Error(cmdError);
  // Route through `resolveSpawnCwd` (cwd-anchored) so `~` expansion,
  // allow-list enforcement, and the exists-before-spawn check land in one
  // place. Relative `cwd: "./sub"` stays anchored to the run's working directory (the
  // existing semantics) because we pass `base: "cwd"`. Empty `cwd` is the
  // "no override" sentinel — the child inherits the parent's cwd.
  const cwdResolved = await resolveSpawnCwd(ctx.host, cwd, options?.allowedPaths ?? []);
  const signal = ctx.getAbortSignal(stack);
  // A program the model starts runs in the host's sandbox whenever there
  // is one. Its question does not change; only Safe Bash can leave the
  // sandbox (docs/dev/stdlib/safe-bash.md, "The sandbox").
  const sandbox = shellSandboxOf(ctx.host);
  const result = await abortableSpawn(ctx.host, command, args, {
    ...buildSpawnOptions(cwdResolved, timeout, stdin, signal),
    sandboxed: sandbox !== null,
  });
  if (sandbox === null || result.exitCode === 0) return result;
  const note = sandboxNote(sandbox, "run it with safeBash, with outsideSandbox set to the reason");
  const before = result.stderr === "" || result.stderr.endsWith("\n") ? "" : "\n";
  return { ...result, stderr: `${result.stderr}${before}${note}\n` };
}

/** What a failed sandboxed command is told. Every failure gets it: a
 *  block often cannot be told from the output (a network failure reads
 *  like any other), so the model decides. `rerun` says how to leave. */
export function sandboxNote(sandbox: ShellSandbox, rerun: string): string {
  return (
    `This command ran in a sandbox. It can write only in ${sandbox.writable[0] ?? ""} and temp folders, ` +
    `and it cannot read the rest of the home folder. ${networkLimits(sandbox)}. ` +
    certificateLimit(sandbox) +
    `If that is why it failed, ${rerun}. ` +
    "A program that makes its own sandbox, such as `swift build` or `swift test`, fails here. Pass it `--disable-sandbox`."
  );
}

/** What a sandbox with sites and without the Mac's certificate service
 *  cannot do, as a sentence, or nothing for any other sandbox. A download
 *  that waits for that service hangs without an error, so the note is the
 *  only place a model learns why. */
function certificateLimit(sandbox: ShellSandbox): string {
  if (sandboxHosts(sandbox).length === 0 || sandbox.certificateService === true) return "";
  return "It cannot use the Mac's certificate service, so a tool that checks certificates through macOS, such as pnpm 12, hangs on a download. ";
}

/** What a sandbox's sites and local ports allow, as one sentence without
 *  its full stop. */
function networkLimits(sandbox: ShellSandbox): string {
  const hosts = sandboxHosts(sandbox);
  const sites =
    hosts.length === 0 ? "It has no network" : `It reaches only these sites: ${hosts.join(", ")}`;
  const ports =
    sandbox.localPorts === true
      ? "it can use local ports"
      : "it cannot open or reach local ports (the person can turn that on)";
  return `${sites}, and ${ports}`;
}

/** Deprecated context-injected wrapper kept during the ALS migration;
 *  see `_exec`. */
export async function __internal_exec(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
  command: string,
  args: string[],
  cwd: string,
  timeout: number,
  stdin: string,
  options?: ExecOptions,
): Promise<SpawnResult> {
  return execImpl(ctx, stack, command, args, cwd, timeout, stdin, options);
}

/** The folder a command runs in, as an absolute path: an empty `cwd` is
 *  the run's folder, and a relative one is resolved against it, the same
 *  way `resolveSpawnCwd` resolves it for the spawn. `exec` and safeBash use
 *  it for the folder their `std::exec` question names. It reads no file,
 *  because the question comes before the command. */
export function _absoluteCwd(cwd: string): string {
  return resolveCwdPath(currentHost(), cwd);
}

/** ALS-reading replacement for `__internal_exec`. */
export async function _exec(
  command: string,
  args: string[],
  cwd: string,
  timeout: number,
  stdin: string,
  options?: ExecOptions,
): Promise<SpawnResult> {
  const { ctx, stack } = getRuntimeContext();
  return execImpl(ctx, stack, command, args, cwd, timeout, stdin, options);
}

export type BashOptions = {
  /**
   * Reject any bash string whose first non-whitespace token matches
   * one of these entries (prefix match). Useful to block `rm`,
   * `sudo`, etc.
   */
  blockedCommands?: string[];
  /**
   * Directory-allow-list for `cwd`. When set, `cwd` must resolve
   * inside one of these roots (symlink-aware). Empty / unset = no
   * restriction.
   */
  allowedPaths?: string[];
  /** Run in the host's shell sandbox; a host with none refuses the run. */
  sandboxed?: boolean;
};

/** Whether the current run's host has a shell sandbox. A host without
 *  subprocesses has none. */
export function _hasShellSandbox(): boolean {
  return shellSandboxOf(currentHost()) !== null;
}

/** The note a failed sandboxed Safe Bash line gets, or "" with no sandbox. */
export function _shellSandboxNote(): string {
  const sandbox = shellSandboxOf(currentHost());
  if (sandbox === null) return "";
  return sandboxNote(sandbox, "run it again with outsideSandbox set to the reason");
}

/**
 * Like {@link execImpl} but routes the command through `bash -c`. Pipes
 * and subshells get torn down when SIGTERM hits the parent shell,
 * which then propagates to its children.
 */
async function bashImpl(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  command: string,
  cwd: string,
  timeout: number,
  stdin: string,
  options?: BashOptions,
): Promise<SpawnResult> {
  if (options?.blockedCommands && options.blockedCommands.length > 0) {
    const trimmed = command.trimStart();
    for (const blocked of options.blockedCommands) {
      if (trimmed.startsWith(blocked)) {
        throw new Error(`Command "${blocked}" is in the blockedCommands list.`);
      }
    }
  }
  // See `execImpl` for the cwd-resolution rationale.
  const cwdResolved = await resolveSpawnCwd(ctx.host, cwd, options?.allowedPaths ?? []);
  const signal = ctx.getAbortSignal(stack);
  return abortableShell(ctx.host, command, {
    ...buildSpawnOptions(cwdResolved, timeout, stdin, signal),
    sandboxed: options?.sandboxed,
  });
}

/** Deprecated context-injected wrapper kept during the ALS migration;
 *  see `_bash`. */
export async function __internal_bash(
  ctx: RuntimeContext<any>,
  stack: StateStack,
  _threads: ThreadStore,
  command: string,
  cwd: string,
  timeout: number,
  stdin: string,
  options?: BashOptions,
): Promise<SpawnResult> {
  return bashImpl(ctx, stack, command, cwd, timeout, stdin, options);
}

/** ALS-reading replacement for `__internal_bash`. */
export async function _bash(
  command: string,
  cwd: string,
  timeout: number,
  stdin: string,
  options?: BashOptions,
): Promise<SpawnResult> {
  const { ctx, stack } = getRuntimeContext();
  return bashImpl(ctx, stack, command, cwd, timeout, stdin, options);
}

export type LsEntry = {
  name: string;
  path: string;
  type: "file" | "dir" | "other";
  size: number;
};

// Cap on how many entries a single `ls` returns. Without this, a
// recursive listing of a project root could return a multi-million
// entry tree (which once produced a ~48MB / ~12M-token blob fed back to
// an LLM). The Agency `ls` wrapper passes an explicit value; this is a
// safety default for direct callers.
const DEFAULT_LS_MAX_RESULTS = 1000;

/** The directory an interrupt approved, spelled as the approver saw it
 *  and followed no further. The program's own allow-list is checked
 *  against the path being walked, `target` under the root, so
 *  `allowedPaths: ["/tmp/file"]` still admits exactly that file. */
export async function approvedRoot(
  host: Host,
  rootDir: string,
  target: string,
  allowedPaths: string[] | undefined,
): Promise<Root> {
  const approved = await host.files.fixedRoot(rootDir);
  const walked = await host.files.resolvePath(approved, target);
  await assertContained(host, walked, allowedPaths ?? [], host.system.cwd());
  return approved;
}

/** The root of a probe. stat and exists raise no interrupt, so there is
 *  no approved spelling to hold fixed: the caller's spelling resolves.
 *  The allow-list sees a plain join, not `resolvePath(probed, target)`,
 *  because that refuses a symlink and a probe must report one as missing. */
async function probeRoot(
  host: Host,
  rootDir: string,
  target: string,
  allowedPaths: string[] | undefined,
): Promise<Root> {
  const probed = await host.files.root(rootDir);
  const rootPath = await host.files.resolvePath(probed, ".");
  const walked = path.join(rootPath, target);
  await assertContained(host, walked, allowedPaths ?? [], host.system.cwd());
  return probed;
}

function joinRel(rel: string, name: string): string {
  return rel === "." || rel === "" ? name : path.join(rel, name);
}

/** A walk result relative to the directory the caller asked about, so it
 *  composes with `read(join(dir, path))`. */
function relativeTo(dir: string, rel: string): string {
  return toPosix(path.relative(dir === "." ? "" : dir, rel));
}

/**
 * List `dir`, a directory under `rootDir` ("." for the root itself).
 * Entries come back relative to `dir`. Symlinked entries are left out:
 * a link below the root is never followed, so there is nothing to say
 * about it. A plain listing shows every entry. A recursive listing skips
 * SKIP_DIRS and, unless `respectGitignore` is false, what .gitignore
 * ignores. Both leave out what `limits` refuse, `.` in them standing for
 * `baseDir` (the working folder when it is ""). An unreadable `dir` fails
 * the call, while an unreadable subdirectory during a recursive walk is
 * skipped.
 */
export async function _ls(
  rootDir: string,
  dir: string,
  recursive: boolean,
  maxResults: number = DEFAULT_LS_MAX_RESULTS,
  allowedPaths?: string[],
  respectGitignore: boolean = true,
  limits: FileLimits = NO_FILE_LIMITS,
  baseDir: string = "",
): Promise<LsEntry[]> {
  const host = currentHost();
  const approved = await approvedRoot(host, rootDir, dir, allowedPaths);
  const kept = await searchLimits(limits, baseDir);
  await assertSearchStart(host, approved, dir, "folder", kept);
  // Coerce the cap so a non-finite value (e.g. NaN) can't silently
  // disable the bound and reintroduce unbounded recursion. `0` (and any
  // value <= 0) is a valid request that yields an empty result.
  const cap = Number.isFinite(maxResults) ? maxResults : DEFAULT_LS_MAX_RESULTS;
  const out: LsEntry[] = [];
  const add = (rel: string, entry: Entry) => {
    out.push({
      name: entry.name,
      path: relativeTo(dir, rel),
      type: entry.type,
      size: entry.size,
    });
  };

  if (!recursive) {
    const base = await host.files.resolvePath(approved, ".");
    for (const entry of await host.files.list(approved, dir)) {
      if (out.length >= cap) {
        break;
      }
      const rel = joinRel(dir, entry.name);
      if (limitsRefusal(path.join(base, rel), kindOf(entry), kept) !== null) continue;
      add(rel, entry);
    }
    return out;
  }

  await walkDir(
    host,
    approved,
    dir,
    async (rel, entry) => {
      if (out.length >= cap) {
        return false;
      }
      add(rel, entry);
      return true;
    },
    { respectGitignore, failOnUnreadableStart: true, limits: kept },
  );
  return out;
}

function toPosix(p: string): string {
  return path.sep === "\\" ? p.replace(/\\/g, "/") : p;
}

export type GrepMatch = {
  file: string;
  line: number;
  text: string;
};

export const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache"]);

/** The names the walk skips, for safeBash to write into a grep it runs
 *  through bash, so real grep skips them too. */
export function _skipDirNames(): string[] {
  return [...SKIP_DIRS];
}

type Visitor = (rel: string, entry: Entry) => Promise<boolean>;

type WalkOptions = {
  /** Skip whatever the .gitignore files between the root and an entry
   * would ignore. Off, the walk skips only SKIP_DIRS. */
  respectGitignore?: boolean;
  /** Throw when the starting directory cannot be listed, instead of
   * yielding nothing. An unreadable directory below it is still skipped. */
  failOnUnreadableStart?: boolean;
  /** Skip what these file limits refuse, and don't enter a refused folder.
   * Null or missing: no limits. */
  limits?: RealLimits | null;
  /** Called with the name of each entry `limits` refuse. */
  onRefused?: (name: string) => void;
  /** The names to skip in place of SKIP_DIRS. */
  skipped?: string[];
};

/** The file limits a search keeps to, made real, or null when there are
 *  none, so a search with no limits does exactly what it did before. */
export async function searchLimits(
  limits: FileLimits,
  baseDir: string,
): Promise<RealLimits | null> {
  return hasFileLimits(limits) ? realLimitsAt(limits, baseDir) : null;
}

function kindOf(entry: Entry): PathKind {
  return entry.type === "dir" ? "folder" : "file";
}

/** Why the limits keep a search away from `realPath`, or null. */
export function limitsRefusal(
  realPath: string,
  kind: PathKind,
  limits: RealLimits | null,
): string | null {
  if (limits === null) return null;
  return compiledRefusal({ realPath }, limits.compiled, kind);
}

/** Throws the limits' refusal for where a search starts: `rel` under the
 *  approved root, a folder or the one file `grep` was given. The wrappers
 *  check this before their question (`_searchTarget`); a search checks it
 *  again here, so it keeps to its limits whoever calls it. */
async function assertSearchStart(
  host: Host,
  approved: Root,
  rel: string,
  kind: PathKind,
  limits: RealLimits | null,
): Promise<void> {
  if (limits === null) return;
  const refusal = limitsRefusal(await host.files.resolvePath(approved, rel), kind, limits);
  if (refusal !== null) {
    throw new Error(refusal);
  }
}

/** A root and where it sits, for a walk that spells every entry in full
 *  for the gitignore rules. */
type WalkRoot = { host: Host; approved: Root; base: string };

/** The .gitignore in `rel` under the root, read through a validated
 *  descriptor, so a linked .gitignore below the root is ignored like any
 *  other link. Null when there is none. */
async function gitignoreUnder(walkRoot: WalkRoot, rel: string): Promise<GitignoreFile | null> {
  let text: string;
  try {
    text = await walkRoot.host.files.readText(walkRoot.approved, path.join(rel, ".gitignore"));
  } catch {
    return null;
  }
  return parseGitignore(path.join(walkRoot.base, rel), text);
}

/** The in-tree directories strictly above `dir`, outermost first: for
 *  "a/b/c" that is ".", "a", "a/b". Empty for "." itself. */
function prefixesAbove(dir: string): string[] {
  const segments = dir === "." || dir === "" ? [] : dir.split(path.sep);
  return segments.map((_, i) => (i === 0 ? "." : segments.slice(0, i).join(path.sep)));
}

/** The .gitignore files that already apply when a walk enters `dir`,
 *  outermost first. Files above the root are read by `gitignore.ts`,
 *  which makes a root per directory since no approval names them. Files
 *  between the root and `dir` are read under the root. The nearest `.git` entry marks the repository
 *  root, and with no repository anywhere above `dir` nothing applies. */
async function gitignoreFilesAbove(walkRoot: WalkRoot, dir: string): Promise<GitignoreFile[]> {
  const { host, approved } = walkRoot;
  if ((await host.files.stat(approved, path.join(dir, ".git"))) !== null) return [];
  const prefixes = prefixesAbove(dir);
  const inTree = async (from: number) => {
    const files: GitignoreFile[] = [];
    for (const prefix of prefixes.slice(from)) {
      const file = await gitignoreUnder(walkRoot, prefix);
      if (file !== null) {
        files.push(file);
      }
    }
    return files;
  };
  for (let i = prefixes.length - 1; i >= 0; i--) {
    if ((await host.files.stat(approved, path.join(prefixes[i], ".git"))) !== null) {
      return inTree(i);
    }
  }
  const above = await repositoryAncestors(host, walkRoot.base);
  if (above === null) return [];
  const aboveFiles: GitignoreFile[] = [];
  for (const ancestor of above) {
    const file = await readGitignore(host, ancestor);
    if (file) aboveFiles.push(file);
  }
  return [...aboveFiles, ...(await inTree(0))];
}

/** `files` plus the .gitignore in `rel`, if it has one. */
async function withGitignoreIn(
  walkRoot: WalkRoot,
  rel: string,
  files: GitignoreFile[],
): Promise<GitignoreFile[]> {
  const own = await gitignoreUnder(walkRoot, rel);
  return own ? [...files, own] : files;
}

/** The .gitignore files that apply to the entries of `dir`, the folder a
 *  walk starts in, so a folder the caller names is searched, the way grep
 *  searches a file named on its command line. When the files above `dir`
 *  ignore the whole folder (`.worktrees` under `.*`), they are dropped.
 *  Then, when the folder's own .gitignore ignores the whole folder on top
 *  of what is left (a virtualenv whose own .gitignore is `*`), it is
 *  dropped too. An own file that ignores only some entries (`*.log`)
 *  still applies, and so do the .gitignore files below `dir`. */
async function startIgnoreFiles(walkRoot: WalkRoot, dir: string): Promise<GitignoreFile[]> {
  const absoluteDir = path.join(walkRoot.base, dir);
  const above = await gitignoreFilesAbove(walkRoot, dir);
  const kept = ignoresWholeDirectory(absoluteDir, above) ? [] : above;
  const withOwn = await withGitignoreIn(walkRoot, dir, kept);
  return ignoresWholeDirectory(absoluteDir, withOwn) ? kept : withOwn;
}

/** Walk `dir` under the approved root. A `dir` that is itself a symlink
 *  below the root is refused before the walk starts; a missing `dir`
 *  yields nothing. */
export async function walkDir(
  host: Host,
  approved: Root,
  dir: string,
  visit: Visitor,
  options: WalkOptions = {},
): Promise<void> {
  await host.files.resolvePath(approved, dir);
  const skipped = options.skipped ?? _skipDirNames();
  const walkRoot: WalkRoot = { host, approved, base: await host.files.resolvePath(approved, ".") };
  // `scoped` holds the .gitignore files that apply to the entries of `rel`,
  // its own included, outermost first: a deeper file's rules refine a
  // shallower one's.
  async function walk(rel: string, scoped: GitignoreFile[]): Promise<boolean> {
    let entries: Entry[];
    try {
      entries = await host.files.list(approved, rel);
    } catch (err) {
      if (options.failOnUnreadableStart && rel === dir) {
        throw err;
      }
      return true;
    }
    for (const entry of entries) {
      if (skipped.includes(entry.name)) continue;
      const entryRel = joinRel(rel, entry.name);
      // Already a real path: the root is fixed and the walk never follows
      // a link.
      const full = path.join(walkRoot.base, entryRel);
      // Left out with no message, as a .gitignore match is, and a refused
      // folder is never entered.
      if (limitsRefusal(full, kindOf(entry), options.limits ?? null) !== null) {
        options.onRefused?.(entry.name);
        continue;
      }
      if (options.respectGitignore && isIgnored(full, entry.type === "dir", scoped)) continue;
      if (!(await visit(entryRel, entry))) return false;
      if (entry.type !== "dir") {
        continue;
      }
      const inner = options.respectGitignore
        ? await withGitignoreIn(walkRoot, entryRel, scoped)
        : scoped;
      if (!(await walk(entryRel, inner))) return false;
    }
    return true;
  }
  await walk(dir, options.respectGitignore ? await startIgnoreFiles(walkRoot, dir) : []);
}

export type SearchTarget = { dir: string; file: string | null };

/** What `ls`, `grep`, and `glob` were pointed at. `grep` may be pointed at
 *  one file, which it then searches alone; `ls` and `glob` need a
 *  directory. The wrappers call this before their interrupt, so a bad
 *  path, or one the file `limits` refuse, fails before anyone is asked to
 *  approve a search of it, and the message tells the model what to do
 *  instead. A `.` in the limits stands for `baseDir` (the working folder
 *  when it is ""). */
export async function _searchTarget(
  given: string,
  tool: "ls" | "grep" | "glob",
  limits: FileLimits = NO_FILE_LIMITS,
  baseDir: string = "",
): Promise<SearchTarget> {
  const host = currentHost();
  const resolved = await host.files.root(given);
  const real = rootPath(resolved);
  const info = await host.files.stat(resolved, ".");
  if (info === null) {
    throw new Error(
      `No file or directory at "${real}". Check the spelling, or call ls on its parent directory to see what is there.`,
    );
  }
  if (info.kind !== "dir" && info.kind !== "file") {
    throw new Error(`"${real}" is not a file or a directory.`);
  }
  if (info.kind === "file" && tool !== "grep") {
    throw new Error(`"${real}" is a file, not a directory. ${FILE_INSTEAD[tool]}`);
  }
  const kind: PathKind = info.kind === "dir" ? "folder" : "file";
  const lexicalPath = path.resolve(host.system.cwd(), given);
  await assertWithinLimits({ realPath: real, lexicalPath }, kind, limits, baseDir);
  return kind === "folder"
    ? { dir: real, file: null }
    : { dir: path.dirname(real), file: path.basename(real) };
}

/** Throws the refusal when `limits` keep a search away from `checked`,
 *  in both its spellings, as `prepareFile` checks a file tool's path. */
async function assertWithinLimits(
  checked: CheckedPath,
  kind: PathKind,
  limits: FileLimits,
  baseDir: string,
): Promise<void> {
  if (!hasFileLimits(limits)) return;
  const real = await realLimitsAt(limits, baseDir);
  const refusal = compiledRefusal(checked, real.compiled, kind);
  if (refusal !== null) {
    throw new Error(refusal);
  }
}

/** A grep path resolved for safeBash. `argument` is the path as bash
 *  hands it to grep, with `~` expanded. grep prints file names starting
 *  from it, so the shell-free path renders names from it too. */
export type GrepTarget = { dir: string; file: string | null; argument: string };

/** `_searchTarget` for a path in a safeBash command, which is relative to
 *  safeBash's cwd rather than the run's, and whose `~` bash expands only
 *  when the word was unquoted. */
export async function _searchTargetIn(
  given: string,
  cwd: string,
  tildeMode: TildeMode,
): Promise<GrepTarget> {
  const absolute = await resolveBashPath(given, cwd, tildeMode, "grep");
  const target = await _searchTarget(absolute, "grep");
  return { dir: target.dir, file: target.file, argument: expandTilde(given, tildeMode) };
}

/** What a tool that needs a directory tells the model to do with a file. */
const FILE_INSTEAD = {
  ls: "Call read to see its contents.",
  glob: "Pass its parent directory and a pattern that matches its name.",
};

/** Matching lines, or with `filesOnly` just the paths of files that have one. */
export type GrepResults = GrepMatch[] | string[];

/** Search `dir` under `rootDir`, or just `file` under `dir` when one is
 *  given. Returned `file` paths are relative to `dir` so callers can hand
 *  them to `read(join(dir, file))`. A file or folder `limits` refuse is
 *  never read, `.` in them standing for `baseDir` (the working folder when
 *  it is ""). */
export async function _grep(
  rootDir: string,
  dir: string,
  query: GrepQuery,
  maxResults: number,
  allowedPaths?: string[],
  respectGitignore: boolean = true,
  file: string | null = null,
  limits: FileLimits = NO_FILE_LIMITS,
  baseDir: string = "",
): Promise<GrepResults> {
  const host = currentHost();
  const target = file === null ? dir : joinRel(dir, file);
  const approved = await approvedRoot(host, rootDir, target, allowedPaths);
  const kept = await searchLimits(limits, baseDir);
  await assertSearchStart(host, approved, target, file === null ? "folder" : "file", kept);
  const plan = compileGrepQuery(query);
  const matches: GrepMatch[] = [];

  /** Score one file's lines, reported under `name`. */
  async function searchFile(rel: string, name: string): Promise<void> {
    const text = await host.files.readText(approved, rel);
    const perFile = plan.filesOnly ? 1 : maxResults - matches.length;
    for (const hit of firstMatchingLines(text, plan, perFile)) {
      matches.push({ file: name, ...hit });
    }
  }

  if (file !== null) {
    // A file named outright is searched whatever .gitignore says, the way
    // grep searches a file named on its command line.
    await searchFile(target, file);
  } else {
    await walkDir(
      host,
      approved,
      dir,
      async (rel, entry) => {
        if (entry.type !== "file") return true;
        try {
          await searchFile(rel, relativeTo(dir, rel));
        } catch {
          // An unreadable file during a walk is skipped.
        }
        return matches.length < maxResults;
      },
      { respectGitignore, limits: kept },
    );
  }

  return plan.filesOnly ? matches.map((match) => match.file) : matches;
}

type LineHit = { line: number; text: string };

/** Up to `limit` lines of one file that the plan selects, numbered from 1,
 *  scanning no further than it must. A file's final newline does not start
 *  a line, the same as grep, or `invert` would report an empty line past
 *  the end of every file. */
export function firstMatchingLines(text: string, plan: GrepPlan, limit: number): LineHit[] {
  const hits: LineHit[] = [];
  if (text.length === 0) {
    return hits;
  }
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  let start = 0;
  let line = 1;
  while (start <= end && hits.length < limit) {
    const newline = text.indexOf("\n", start);
    const stop = newline === -1 || newline > end ? end : newline;
    const lineText = text.slice(start, stop);
    if (plan.regex.test(lineText) !== plan.invert) {
      hits.push({ line, text: lineText });
    }
    if (stop === end) {
      break;
    }
    start = stop + 1;
    line += 1;
  }
  return hits;
}

/** Glob under `dir` in `rootDir`. Returned paths are relative to `dir`.
 *  With `respectGitignore`, skips what .gitignore ignores. A folder named
 *  as `dir` or at the start of the pattern is searched even when ignored.
 *  What `limits` refuse is never listed, `.` in them standing for
 *  `baseDir` (the working folder when it is ""). */
export async function _glob(
  rootDir: string,
  dir: string,
  pattern: string,
  maxResults: number,
  allowedPaths?: string[],
  respectGitignore: boolean = true,
  limits: FileLimits = NO_FILE_LIMITS,
  baseDir: string = "",
): Promise<string[]> {
  const host = currentHost();
  if (maxResults <= 0) return [];
  const approved = await approvedRoot(host, rootDir, dir, allowedPaths);
  const kept = await searchLimits(limits, baseDir);
  await assertSearchStart(host, approved, dir, "folder", kept);
  // Before globStart, which relies on this refusing an unmatched brace.
  const re = globToRegExp(pattern);
  const results: string[] = [];

  await walkDir(
    host,
    approved,
    await globStart(host, approved, dir, pattern),
    async (rel) => {
      const relToDir = relativeTo(dir, rel);
      if (re.test(relToDir)) {
        results.push(relToDir);
        if (results.length >= maxResults) {
          return false;
        }
      }
      return true;
    },
    // A folder the pattern starts with (`serving/**`) is not checked as a
    // start, but every entry under it is, with the folders above it.
    { respectGitignore, limits: kept },
  );

  return results;
}

/** Every match under `dir`, whatever .gitignore says. For a folder the
 *  program owns, such as a skills or workflows folder, where no .gitignore
 *  rule should hide a file. */
export async function _globIncludingIgnored(
  rootDir: string,
  dir: string,
  pattern: string,
  maxResults: number,
): Promise<string[]> {
  return _glob(rootDir, dir, pattern, maxResults, [], false);
}

/** The folder names a glob pattern starts with, before its first segment
 *  that matches more than one name: `src/lib` for `src/lib/*.ts`, and ""
 *  for `**\/*.md`. The last segment names what to match, so it is never
 *  part of the prefix. A segment holding `{` ends the prefix, because a
 *  brace group can hold a `/` and so spans segments. */
export function globFixedPrefix(pattern: string): string {
  const segments = pattern.split("/").slice(0, -1);
  const prefix: string[] = [];
  for (const segment of segments) {
    const stops =
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("{") ||
      !isPlainSegment(segment);
    if (stops) {
      break;
    }
    prefix.push(segment);
  }
  return prefix.join("/");
}

/** True when a pattern segment names one folder and matches nothing else. */
function isPlainSegment(segment: string): boolean {
  const parsed = globParser(segment);
  return parsed.success && parsed.result === escapeRegex(segment);
}

/** The folder a glob's walk starts in: the pattern's fixed prefix when it
 *  is a folder under the root, and `dir` otherwise. */
async function globStart(
  host: Host,
  approved: Root,
  dir: string,
  pattern: string,
): Promise<string> {
  const prefix = globFixedPrefix(pattern);
  if (prefix === "") {
    return dir;
  }
  const start = joinRel(dir, prefix);
  try {
    const info = await host.files.stat(approved, start);
    return info?.kind === "dir" ? start : dir;
  } catch {
    // A prefix through a file throws ENOTDIR, and one starting with `~`
    // expands outside the root. Neither is a folder to start in, and
    // nothing under `dir` will match it, which is the answer.
    return dir;
  }
}

function globToRegExp(glob: string): RegExp {
  let depth = 0;
  for (const c of glob) {
    if (c === "{") {
      depth++;
      if (depth > 1) {
        throw new Error(`invalid glob pattern: nested braces are not supported in ${glob}`);
      }
    } else if (c === "}") {
      depth--;
      if (depth < 0) {
        throw new Error(`invalid glob pattern: unmatched '}' in ${glob}`);
      }
    }
  }
  if (depth !== 0) {
    throw new Error(`invalid glob pattern: unmatched '{' in ${glob}`);
  }

  const result = globParser(glob);
  if (!result.success || (result.rest ?? "") !== "") {
    throw new Error(`invalid glob pattern: ${glob}`);
  }
  return new RegExp("^" + result.result + "$");
}

export function escapeRegex(s: string): string {
  return s.replace(/[.+()|^$\[\]{}\\*?]/g, "\\$&");
}

const doubleStar: Parser<string> = map(or(str("**/"), str("**")), () => ".*");
const singleStar: Parser<string> = map(char("*"), () => "[^/]*");
const questionMark: Parser<string> = map(char("?"), () => "[^/]");

const braceAlt: Parser<string> = map(many(noneOf(",}")), (chars: string[]) => chars.join(""));

const braceGroup: Parser<string> = map(
  seqC(char("{"), capture(sepBy(char(","), braceAlt), "alts"), char("}")),
  ({ alts }) => "(?:" + alts.map(escapeRegex).join("|") + ")",
);

const literalChar: Parser<string> = map(anyChar, escapeRegex);

const globElement: Parser<string> = or(
  doubleStar,
  singleStar,
  questionMark,
  braceGroup,
  literalChar,
);

const globParser: Parser<string> = map(many(globElement), (parts: string[]) => parts.join(""));

export type StatInfo = {
  exists: boolean;
  type: "file" | "dir" | "other" | "missing";
  size: number;
  modifiedMs: number;
};

/** Probe `target` under `rootDir`. A symlink below the root reports as
 *  missing. The root itself ("." as target) is already real, so a
 *  standalone probe passes the path as `rootDir` and "." as `target`. */
export async function _stat(
  rootDir: string,
  target: string,
  allowedPaths?: string[],
): Promise<StatInfo> {
  const host = currentHost();
  const approved = await probeRoot(host, rootDir, target, allowedPaths);
  const info = await host.files.stat(approved, target);
  if (info === null) {
    return { exists: false, type: "missing", size: 0, modifiedMs: 0 };
  }
  return { exists: true, type: info.kind, size: info.size, modifiedMs: info.modifiedMs };
}

export async function _exists(
  rootDir: string,
  target: string,
  allowedPaths?: string[],
): Promise<boolean> {
  const host = currentHost();
  const approved = await probeRoot(host, rootDir, target, allowedPaths);
  return (await host.files.stat(approved, target)) !== null;
}

export async function _which(command: string): Promise<string> {
  const host = currentHost();
  if (command.length === 0) return "";
  if (command.includes("/") || command.includes("\\") || command.includes("\0")) {
    throw new Error(
      `which: command name must not contain path separators or NUL bytes (got '${command}')`,
    );
  }
  return (await host.subprocess.locate(command)) ?? "";
}
