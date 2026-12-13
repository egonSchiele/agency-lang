import path from "#path";
import { shellSandboxOf, type Host } from "../host/host.js";
import { currentHost } from "../runtime/currentHost.js";
import { getRuntimeContext } from "../runtime/asyncContext.js";
import { abortableSpawn } from "./abortable.js";
import { assertContained } from "./assertContained.js";
import {
  GIT_HARDENING_FLAGS,
  scrubEnv,
  subcommandHardeningFlags,
  withSshCommand,
} from "./gitCore.js";

// Re-export the pure core + parsers so stdlib/git.agency imports everything
// from one "agency-lang/stdlib-lib/git.js".
export * from "./gitCore.js";
export * from "./gitParse.js";

// Default 30s wall-clock cap; abortableSpawn maps a timeout to exitCode 1.
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
// Cap returned output so an auto-approved read can't blow context/memory.
// (spawn has no maxBuffer; we truncate the returned string.)
const DEFAULT_MAX_OUTPUT_BYTES = 2_000_000;
// Reading one config value is quick; a stuck read falls back to plain ssh.
const SSH_COMMAND_READ_TIMEOUT_MS = 5_000;
// `git config --get` exits 1 when the key is not set.
const CONFIG_KEY_UNSET_EXIT_CODE = 1;
const USER_CONFIG_SCOPES: string[] = ["--global", "--system"];

/**
 * The user's own `core.sshCommand`, from their global config file, else the
 * system one, or "" when neither sets it. `--global` and `--system` never
 * read the repository's `.git/config`, so a repository cannot pick this
 * value. `env` is used as given: gitRunImpl passes its scrubbed env, so
 * `GIT_CONFIG_GLOBAL` and friends are gone and git reads `$HOME/.gitconfig`.
 */
export async function readUserSshCommand(
  host: Host,
  cwd: string,
  env: Record<string, string>,
): Promise<string> {
  for (const scope of USER_CONFIG_SCOPES) {
    const res = await abortableSpawn(host, "git", ["config", scope, "--get", "core.sshCommand"], {
      cwd,
      env,
      timeout: SSH_COMMAND_READ_TIMEOUT_MS,
      sandboxed: shellSandboxOf(host) !== null,
    });
    const value = res.stdout.trim();
    if (res.exitCode === 0 && value) {
      return value;
    }
    if (res.exitCode !== 0 && res.exitCode !== CONFIG_KEY_UNSET_EXIT_CODE) {
      // A config file git cannot read: report it, and use plain ssh.
      console.warn(`git: could not read ${scope} core.sshCommand: ${res.stderr.trim()}`);
    }
  }
  return "";
}

// Read once per process: the user's config does not change during a run.
let userSshCommand: Promise<string> | null = null;

function cachedUserSshCommand(
  host: Host,
  cwd: string,
  env: Record<string, string>,
): Promise<string> {
  if (userSshCommand === null) {
    userSshCommand = readUserSshCommand(host, cwd, env);
  }
  return userSshCommand;
}

/**
 * Run git against an EXPLICIT repo directory. Never inherits process.cwd():
 * empty/relative/missing cwd throws, so a lost directory can never silently
 * target the process's own repo. Prepends hardening flags, scrubs the env,
 * enforces a timeout, throws on non-zero exit (stderr as message), truncates
 * oversized output, and returns stdout.
 */
export async function gitRunImpl(
  host: Host,
  cwd: string,
  args: string[],
  opts?: {
    signal?: AbortSignal;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    maxBytes?: number;
  },
): Promise<string> {
  if (!cwd || !path.isAbsolute(cwd)) {
    throw new Error(
      `git: no repo directory — pass an explicit absolute "cwd" or set the agent working directory (got "${cwd}")`,
    );
  }
  const info = await host.files.stat(await host.files.root(cwd), ".");
  if (info === null) {
    throw new Error(`git: repo directory does not exist: ${cwd}`);
  }
  if (info.kind !== "dir") {
    throw new Error(`git: repo directory is not a directory: ${cwd}`);
  }
  const env = scrubEnv(opts?.env ?? host.env.all());
  // Bound stdout in abortableSpawn (UTF-8 bytes, kills the child once
  // exceeded) so an auto-approved read can't buffer unbounded memory.
  // Only the repository's own core.sshCommand is ignored; the user's is kept.
  const sshCommand = await cachedUserSshCommand(host, cwd, env);
  const flags = withSshCommand(GIT_HARDENING_FLAGS, sshCommand);
  const res = await abortableSpawn(host, "git", [...flags, ...args], {
    cwd,
    env,
    signal: opts?.signal,
    timeout: opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxOutputBytes: opts?.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    // Every git tool is local, so each runs in the host's sandbox when it
    // has one: a repo the agent made in the sandbox can have a config that
    // runs a program, and a git read outside it would run it.
    sandboxed: shellSandboxOf(host) !== null,
  });
  if (res.exitCode !== 0) {
    const stderr = res.stderr.trim();
    // Normalize the most common failure — running any git tool outside a repo —
    // to one clear message, instead of git's raw "fatal: not a git repository
    // (or any of the parent directories): .git". Every git tool routes through
    // here, so they all report it consistently.
    if (/not a git repository/i.test(stderr)) {
      throw new Error("current directory is not a git repository");
    }
    throw new Error(stderr || `git exited with code ${res.exitCode}`);
  }
  return res.stdout;
}

/** The flags every git command starts with. safeBash puts the same list on
 *  the git commands it runs through bash, so the two paths cannot drift. */
export function _gitHardeningFlags(): string[] {
  return [...GIT_HARDENING_FLAGS];
}

/** The flags safeBash writes right after a git subcommand's words, the
 *  same ones the git tools' argument builders use. A two-word subcommand
 *  such as `stash list` gets none. */
export function _gitSubcommandFlags(subcommand: string[]): string[] {
  return subcommandHardeningFlags(subcommand.join(" "));
}

/** ALS-reading wrapper Agency calls; mirrors `_exec` in shell.ts. */
export async function _gitRun(cwd: string, args: string[]): Promise<string> {
  const { ctx, stack } = getRuntimeContext();
  return gitRunImpl(ctx.host, cwd, args, { signal: ctx.getAbortSignal(stack) });
}

/** True when `cwd` is inside a git work tree. Never throws — a non-repo (or a
 * missing/inaccessible directory) returns false — so callers can branch on it
 * without a try. */
export async function _gitIsRepo(cwd: string): Promise<boolean> {
  const { ctx, stack } = getRuntimeContext();
  try {
    const out = await gitRunImpl(ctx.host, cwd, ["rev-parse", "--is-inside-work-tree"], {
      signal: ctx.getAbortSignal(stack),
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Enforce `allowedPaths` on a set of repo-relative paths using the shared
 * symlink-aware `assertContained` (the same check exec/bash/fs use). No-op
 * when allowedPaths is empty. Paths resolve against `cwd` (the repo).
 */
export async function assertPathsContained(
  paths: string[],
  allowedPaths: string[],
  cwd: string,
): Promise<void> {
  const host = currentHost();
  if (allowedPaths.length === 0) {
    return;
  }
  for (const p of paths) {
    await assertContained(host, p, allowedPaths, cwd);
  }
}

/**
 * Fail closed: `git add -A` (all=true) stages everything and ignores the
 * explicit paths list, so `allowedPaths` containment would be a no-op. Reject
 * the combination rather than silently letting `-A` escape the restriction.
 */
export function assertAllNotRestricted(all: boolean, allowedPaths: string[]): void {
  if (all && allowedPaths.length > 0) {
    throw new Error(
      "git: cannot combine all=true with allowedPaths — `git add -A` ignores path restrictions",
    );
  }
}
