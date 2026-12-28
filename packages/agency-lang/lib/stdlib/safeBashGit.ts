// What safeBash checks before a git command it lets leave the sandbox:
// the folder a worktree add or a clone makes, and the facts the lookup
// pass reads from the repository (its configured remotes, its
// core.hooksPath, and what its config means for the command).
import path from "#path";
import { getRuntimeContext } from "../runtime/asyncContext.js";
import { currentHost } from "../runtime/currentHost.js";
import { gitRunImpl, readGitConfig } from "./git.js";
import { configFlagsFor, configProblem, entriesReadBy, lastConfigValue } from "./gitConfig.js";
import { scrubEnv } from "./gitCore.js";
import { isContained } from "./isContained.js";

export const WORKTREE_OUTSIDE = "`git worktree add` takes a path inside the folder it runs in";
export const WORKTREE_EXISTS = "`git worktree add` takes a path that does not exist yet";
/** Git accepts an empty folder, so it makes the branch there. */
export const WORKTREE_EMPTY =
  "`git worktree add` takes a path that does not exist yet, and this one is an empty folder";
export const WORKTREE_IN_GIT = "`git worktree add` takes no path inside a `.git` folder";
export const WORKTREE_IN_HOOKS =
  "`git worktree add` takes no path in the repository's hooks folder (core.hooksPath)";
export const WORKTREE_IN_GIT_DIR =
  "`git worktree add` takes no path in the repository's git folder (git rev-parse --git-common-dir)";

/** One folder name in a shell line, with or without quotes. */
const FOLDER = `(?:'[^']*'|"[^"]*"|[^\\s;&|'"]+)`;
const CD_FIRST = `(?:cd[ \\t]+${FOLDER}[ \\t]*&&\\s*)?`;
const GIT_LEAD = `(?:(?:-C[ \\t]+${FOLDER}|--no-pager)[ \\t]+)*`;
const WORKTREE_ADD_FIRST = new RegExp(
  `^\\s*${CD_FIRST}git[ \\t]+${GIT_LEAD}worktree[ \\t]+add(?=\\s|$)`,
);

/** Whether a line starts with `git worktree add`, after at most a `cd`. For
 *  a line the bash parser can't read. Only the start is looked at: further
 *  in, the words can be text, as in a commit message. */
export function _startsWithWorktreeAdd(command: string): boolean {
  return WORKTREE_ADD_FIRST.test(command);
}

/** Why a new folder has no rule, in a command's own words. */
type NewFolderProblems = {
  outside: string;
  exists: string;
  empty: string;
  inGit: string;
  inHooks: string;
  inGitDir: string;
};

const WORKTREE_PROBLEMS: NewFolderProblems = {
  outside: WORKTREE_OUTSIDE,
  exists: WORKTREE_EXISTS,
  empty: WORKTREE_EMPTY,
  inGit: WORKTREE_IN_GIT,
  inHooks: WORKTREE_IN_HOOKS,
  inGitDir: WORKTREE_IN_GIT_DIR,
};

const CLONE_PROBLEMS: NewFolderProblems = {
  outside: "`git clone` takes a folder inside the folder it runs in",
  exists: "`git clone` takes a folder that does not exist yet",
  empty: "`git clone` takes a folder that does not exist yet",
  inGit: "`git clone` takes no folder inside a `.git` folder",
  inHooks: "`git clone` takes no folder in the repository's hooks folder (core.hooksPath)",
  inGitDir:
    "`git clone` takes no folder in the repository's git folder (git rev-parse --git-common-dir)",
};

/** A new folder checked: its real spelling, or why it has no rule. */
export type WorktreeTarget = { path: string; problem: string };

/** The repository facts a push, fetch, or worktree add is checked against.
 *  `workTree` is false for a bare repository, a folder git finds no work
 *  tree for, or no repository at all; the other fields are then empty. */
export type GitFolderFacts = {
  workTree: boolean;
  remotes: string[];
  /** The local branches (`git branch --list`), so a fetch into a branch
   *  can be held to one that doesn't exist yet. */
  branches: string[];
  hooksPath: string;
  gitDir: string;
  /** For each of LOOKUP_COMMANDS, the `-c` flags it needs here beside the
   *  hardening flags (`configFlagsFor`). Read also where git finds no work
   *  tree, since a clone runs there. A clone reads no repository's config
   *  (`entriesReadBy`), so its only flag is the user's `core.sshCommand`.
   *
   *  This object becomes an Agency value, which checkpoints save. It holds
   *  no value from the repository's config, but it can hold the user's own:
   *  always their `core.sshCommand`, and for a push, fetch or worktree add
   *  their credential helpers, gpg programs, `core.askPass` or
   *  `core.alternateRefsCommand` when the repository sets the same setting.
   *  A helper with a password written in it is in here whole. The names of
   *  the repository's hooks and aliases are in here too. */
  configFlags: Record<string, string[]>;
  /** For each of LOOKUP_COMMANDS, why it could run a program the
   *  repository's config names, or "". */
  configProblems: Record<string, string>;
};

/** The commands that wait for these facts, as `configProblem` names them. */
const LOOKUP_COMMANDS: string[] = ["push", "fetch", "clone", "worktree add"];

const NO_WORK_TREE: GitFolderFacts = {
  workTree: false,
  remotes: [],
  branches: [],
  hooksPath: "",
  gitDir: "",
  configFlags: {},
  configProblems: {},
};

function refused(problem: string): WorktreeTarget {
  return { path: "", problem };
}

/**
 * Check the folder `git worktree add` would make. It has a rule only when
 * nothing is there yet (no folder, no link, not even a dangling one), its
 * real spelling is inside the real `cwd`, no step of that spelling from
 * the root down is `.git` in any letter case (APFS reads `.GIT` as
 * `.git`), and it is not at or under the repository's hooks folder or its
 * git folder (which `--separate-git-dir` can put anywhere, under any
 * name). Git runs the branch's post-checkout from a hooks folder it filled.
 */
export async function _worktreeTarget(
  text: string,
  cwd: string,
  hooksPath: string,
  gitDir: string = "",
): Promise<WorktreeTarget> {
  return newFolderTarget({ text, cwd, hooksPath, gitDir, problems: WORKTREE_PROBLEMS });
}

/**
 * Check the folder `git clone` would make, by the rules a worktree's path
 * follows. A clone into the repository's hooks folder would fill it with
 * the cloned files, and git would run one named `pre-commit` outside the
 * sandbox.
 */
export async function _cloneTarget(
  text: string,
  cwd: string,
  hooksPath: string,
  gitDir: string = "",
): Promise<WorktreeTarget> {
  return newFolderTarget({ text, cwd, hooksPath, gitDir, problems: CLONE_PROBLEMS });
}

async function newFolderTarget(args: {
  text: string;
  cwd: string;
  hooksPath: string;
  gitDir: string;
  problems: NewFolderProblems;
}): Promise<WorktreeTarget> {
  const { problems } = args;
  if (args.text.split("/").includes("..")) {
    return refused(problems.outside);
  }
  const files = currentHost().files;
  const folder = await files.realDir(args.cwd);
  let real: string;
  try {
    // Follows every link that exists, keeps the missing tail as written,
    // and fails on a dangling link.
    real = await files.realDir(path.resolve(args.cwd, args.text));
  } catch {
    return refused(problems.exists);
  }
  if (!isContained(real, folder) || real === folder) {
    return refused(problems.outside);
  }
  if (real.split(path.sep).some((step) => step.toLowerCase() === ".git")) {
    return refused(problems.inGit);
  }
  const parent = await files.root(path.dirname(real));
  const found = await files.stat(parent, path.basename(real));
  if (found !== null) {
    const isEmpty =
      found.kind === "dir" && (await files.list(parent, path.basename(real))).length === 0;
    return refused(isEmpty ? problems.empty : problems.exists);
  }
  // Compared in lower case, so a spelling in other letters can't get
  // around the hooks or git folder on a case-insensitive disk.
  if (underFolder(real, args.hooksPath)) {
    return refused(problems.inHooks);
  }
  if (underFolder(real, args.gitDir)) {
    return refused(problems.inGitDir);
  }
  return { path: real, problem: "" };
}

function underFolder(real: string, folder: string): boolean {
  return folder !== "" && isContained(real.toLowerCase(), folder.toLowerCase());
}

/**
 * What the repository at `cwd` says about itself: whether git finds a work
 * tree there, its configured remotes, the real path of its core.hooksPath
 * ("" when unset), and the real path of its git folder. Run through the
 * same runner as `_gitRun`, with the hardening flags and no GIT_*
 * variables. A relative hooks path is read from the top of the work tree,
 * as git reads it.
 *
 * The work-tree check doesn't depend on git's version: a bare repository
 * the sandbox made (`git init --bare evil`, then `cd evil`) is refused
 * here even by a git older than 2.38, which ignores the
 * `safe.bareRepository=explicit` safeBash puts on the command.
 */
export async function _gitFolderFacts(cwd: string): Promise<GitFolderFacts> {
  // The run is only current until the first await, so its host and abort
  // signal are taken here, once, as `_gitRun` takes them.
  const { ctx, stack } = getRuntimeContext();
  const host = ctx.host;
  const signal = ctx.getAbortSignal(stack);
  const config = await readGitConfig(host, cwd, scrubEnv(host.env.all()), signal);
  const git = (args: string[]): Promise<string> => gitRunImpl(host, cwd, args, { signal, config });
  const configFlags = Object.fromEntries(
    LOOKUP_COMMANDS.map((command) => [command, configFlagsFor(entriesReadBy(config, command))]),
  );
  const configProblems = Object.fromEntries(
    LOOKUP_COMMANDS.map((command) => [
      command,
      configProblem(entriesReadBy(config, command), command),
    ]),
  );
  const bare = await answerOrNull(git, ["rev-parse", "--is-bare-repository"], signal);
  const top = await answerOrNull(git, ["rev-parse", "--show-toplevel"], signal);
  if (bare === null || bare !== "false" || top === null) {
    return { ...NO_WORK_TREE, configFlags, configProblems };
  }
  const remotes = lines(await git(["remote"]));
  const branches = lines(await git(["branch", "--list", "--format=%(refname:short)"]));
  // The hooks folder the config files name, which plain git (a person's own
  // terminal) runs hooks from.
  const configured = lastConfigValue(config, "core.hookspath").trim();
  const expanded = configured.startsWith("~/")
    ? path.join(host.system.homeDir(), configured.slice(2))
    : configured;
  const hooksPath = configured === "" ? "" : await host.files.realDir(path.resolve(top, expanded));
  const commonDir = (await git(["rev-parse", "--git-common-dir"])).trim();
  const gitDir = await host.files.realDir(path.resolve(cwd, commonDir));
  return { workTree: true, remotes, branches, hooksPath, gitDir, configFlags, configProblems };
}

/** git's output, one trimmed entry per line that isn't empty. */
function lines(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

// A git question whose failure means "no work tree here" rather than an
// error to pass on. A cancellation is still passed on.
async function answerOrNull(
  git: (args: string[]) => Promise<string>,
  args: string[],
  signal: AbortSignal | undefined,
): Promise<string | null> {
  try {
    return (await git(args)).trim();
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return null;
  }
}
