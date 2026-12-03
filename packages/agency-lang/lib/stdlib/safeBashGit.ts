// What safeBash checks before a git command it lets leave the sandbox:
// a worktree's path, and the facts the lookup pass reads from the
// repository (its configured remotes and its core.hooksPath).
import path from "#path";
import { getRuntimeContext } from "../runtime/asyncContext.js";
import { currentHost } from "../runtime/currentHost.js";
import { gitRunImpl } from "./git.js";
import { isContained } from "./isContained.js";

export const WORKTREE_OUTSIDE = "`git worktree add` takes a path inside the folder it runs in";
export const WORKTREE_EXISTS = "`git worktree add` takes a path that does not exist yet";
export const WORKTREE_IN_GIT = "`git worktree add` takes no path inside a `.git` folder";
export const WORKTREE_IN_HOOKS =
  "`git worktree add` takes no path in the repository's hooks folder (core.hooksPath)";

/** A worktree path checked: its real spelling, or why it has no rule. */
export type WorktreeTarget = { path: string; problem: string };

/** The repository facts a push, fetch, or worktree add is checked against. */
export type GitFolderFacts = { remotes: string[]; hooksPath: string };

function refused(problem: string): WorktreeTarget {
  return { path: "", problem };
}

/**
 * Check the folder `git worktree add` would make. It has a rule only when
 * nothing is there yet (no folder, no link, not even a dangling one), its
 * real spelling is inside the real `cwd`, no step of that spelling from
 * the root down is `.git` in any letter case (APFS reads `.GIT` as
 * `.git`), and it is not at or under the repository's hooks folder. Git
 * runs the branch's post-checkout from a hooks folder it filled.
 */
export async function _worktreeTarget(
  text: string,
  cwd: string,
  hooksPath: string,
): Promise<WorktreeTarget> {
  if (text.split("/").includes("..")) {
    return refused(WORKTREE_OUTSIDE);
  }
  const files = currentHost().files;
  const folder = await files.realDir(cwd);
  let real: string;
  try {
    // Follows every link that exists, keeps the missing tail as written,
    // and fails on a dangling link.
    real = await files.realDir(path.resolve(cwd, text));
  } catch {
    return refused(WORKTREE_EXISTS);
  }
  if (!isContained(real, folder) || real === folder) {
    return refused(WORKTREE_OUTSIDE);
  }
  if (real.split(path.sep).some((step) => step.toLowerCase() === ".git")) {
    return refused(WORKTREE_IN_GIT);
  }
  if ((await files.stat(await files.root(path.dirname(real)), path.basename(real))) !== null) {
    return refused(WORKTREE_EXISTS);
  }
  // Compared in lower case, so a spelling in other letters can't get
  // around the hooks folder on a case-insensitive disk.
  if (hooksPath !== "" && isContained(real.toLowerCase(), hooksPath.toLowerCase())) {
    return refused(WORKTREE_IN_HOOKS);
  }
  return { path: real, problem: "" };
}

/**
 * The configured remotes of the repository at `cwd`, and the real path of
 * its core.hooksPath ("" when unset). Run through `_gitRun`, with the
 * hardening flags and no GIT_* variables. A relative hooks path is read
 * from the top of the work tree, as git reads it.
 */
export async function _gitFolderFacts(cwd: string): Promise<GitFolderFacts> {
  // The run is only current until the first await, so its host and abort
  // signal are taken here, once, as `_gitRun` takes them.
  const { ctx, stack } = getRuntimeContext();
  const host = ctx.host;
  const signal = ctx.getAbortSignal(stack);
  const git = (args: string[]): Promise<string> => gitRunImpl(host, cwd, args, { signal });
  const remotes = (await git(["remote"]))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const configured = await configuredHooksPath(git);
  if (configured === "") {
    return { remotes, hooksPath: "" };
  }
  const top = (await git(["rev-parse", "--show-toplevel"])).trim();
  const expanded = configured.startsWith("~/")
    ? path.join(host.system.homeDir(), configured.slice(2))
    : configured;
  return { remotes, hooksPath: await host.files.realDir(path.resolve(top, expanded)) };
}

// `git config --get` exits 1 with nothing on stderr when the key is unset.
// Any other failure is passed on, so a config git can't read is not taken
// for "no hooks path".
async function configuredHooksPath(git: (args: string[]) => Promise<string>): Promise<string> {
  try {
    return (await git(["config", "--get", "core.hooksPath"])).trim();
  } catch (error) {
    if (error instanceof Error && error.message === "git exited with code 1") {
      return "";
    }
    throw error;
  }
}
