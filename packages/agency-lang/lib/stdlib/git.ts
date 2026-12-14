import path from "#path";
import { shellSandboxOf, type Host } from "../host/host.js";
import { currentHost } from "../runtime/currentHost.js";
import { getRuntimeContext } from "../runtime/asyncContext.js";
import { abortableSpawn } from "./abortable.js";
import { assertContained } from "./assertContained.js";
import {
  GIT_HARDENING_FLAGS,
  REMOTE_SUBCOMMANDS,
  USER_CONFIG_SCOPES,
  lastValueIn,
  parseScopedConfig,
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

/**
 * The user's own `core.sshCommand` in `cwd`, or "" when they set none: the
 * last value from their global or system config, as git would pick it.
 * Git reads every file here, includes too, so an `[includeIf "gitdir:~/work/"]`
 * block in `~/.gitconfig` that names a work key counts for a repository
 * under `~/work`. Values from the repository's own files are skipped, so a
 * repository cannot pick this command. `env` is used as given: gitRunImpl
 * passes its scrubbed env, so `GIT_CONFIG_GLOBAL` and the `-c` values a
 * parent git passes down are gone. Read on every call that reaches a
 * remote, and never cached, because the answer depends on the folder.
 */
export async function readUserSshCommand(
  host: Host,
  cwd: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string> {
  const res = await abortableSpawn(
    host,
    "git",
    ["config", "--includes", "--show-scope", "--get-all", "core.sshCommand"],
    {
      cwd,
      env,
      signal,
      timeout: SSH_COMMAND_READ_TIMEOUT_MS,
      sandboxed: shellSandboxOf(host) !== null,
    },
  );
  // Exit 1 means the key is not set. Any other failure is a config file git
  // cannot read; that also means plain ssh, and gitRunImpl's own git call
  // reports the broken config.
  if (res.exitCode !== 0) {
    return "";
  }
  return lastValueIn(parseScopedConfig(res.stdout), USER_CONFIG_SCOPES);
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
  // Only the repository's own core.sshCommand is ignored; the user's is kept
  // for a command that reaches a remote. Any other command never runs ssh.
  const sshCommand = REMOTE_SUBCOMMANDS.includes(args[0])
    ? await readUserSshCommand(host, cwd, env, opts?.signal)
    : "";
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

/** The flags every git command starts with, with `sshCommand` (the user's
 *  own, from the lookup pass) in place of plain `ssh` when it isn't "".
 *  safeBash puts the same list on the git commands it runs through bash, so
 *  the two paths cannot drift. */
export function _gitHardeningFlags(sshCommand: string = ""): string[] {
  return withSshCommand(GIT_HARDENING_FLAGS, sshCommand);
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
