// Pure git helpers: shared types, argv builders, and validators. NO mutable
// module state, NO process spawning, NO fs, NO AsyncLocalStorage — everything
// here is request/response so it is trivially unit-testable and safe under
// Agency's per-run isolation. The output parsers live in gitParse.ts;
// path-containment (async + symlink-aware) lives in git.ts.

import {
  GIT_CODE_ENV,
  GIT_PATHSPEC_ENV,
  GIT_RETARGET_ENV,
  GIT_SSH_ENV,
  namedBy,
} from "../host/gitEnvironment.js";

// git's porcelain change codes are a closed set:
//   "." = unmodified          "M" = modified
//   "A" = added               "D" = deleted
//   "R" = renamed             "C" = copied
//   "U" = unmerged (conflict) "T" = type changed (e.g. file -> symlink)
//   "?" = untracked           "!" = ignored
export type ChangeCode = "." | "M" | "A" | "D" | "R" | "C" | "U" | "T" | "?" | "!";

export type FileStatus = {
  path: string;
  index: ChangeCode;
  worktree: ChangeCode;
  renamedFrom?: string;
};
export type GitStatus = {
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  entries: FileStatus[];
};
export type GitCommit = {
  sha: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  body: string;
};
export type GitLog = { commits: GitCommit[] };
export type FileDiff = {
  path: string;
  status: ChangeCode;
  additions: number | null; // null for binary files
  deletions: number | null;
};
export type GitDiff = { files: FileDiff[]; patch: string };
export type GitBranch = {
  name: string;
  current: boolean;
  upstream: string;
  sha: string;
};
export type BlameLine = {
  sha: string;
  author: string;
  line: number;
  content: string;
};
export type GitRemote = { name: string; url: string; direction: "fetch" | "push" };
export type GitStash = { ref: string; description: string };

// Record/field separators for our custom --format strings. These bytes are
// practically never present in paths or commit messages, so splitting on them
// is effectively unambiguous. (Git technically permits arbitrary bytes in a
// commit message; the parsers degrade gracefully — extra fields are ignored —
// rather than crash.)
export const FIELD_SEP = "\x1f"; // %x1f
export const RECORD_SEP = "\x1e"; // %x1e

/**
 * Guard a user-supplied positional (ref, path, branch) before it becomes an
 * argv element. A value beginning with "-" would be parsed by git as an option
 * (e.g. `--output=`), so reject it. Callers still place these after
 * `--end-of-options` / `--` in the argv; this is the second, belt-and-braces
 * layer. NOTE: this also rejects legitimate filenames that start with "-"
 * (e.g. "-foo.txt"); the tool `@param`s document that limitation.
 */
export function hardenPositional(value: string, label: string): string {
  if (value.length === 0) {
    throw new Error(`git: empty ${label} is not allowed`);
  }
  if (value.startsWith("-")) {
    throw new Error(`git: ${label} "${value}" may not start with "-" (looks like a flag)`);
  }
  return value;
}

/**
 * Reject an operation on a protected branch (e.g. main/master). Empty list =
 * no restriction. Bound via `.partial(protectedBranches: [...])`. Pure string
 * comparison, so it stays here rather than in the async git.ts layer.
 */
export function assertBranchAllowed(branch: string, protectedBranches: string[]): void {
  if (protectedBranches.includes(branch)) {
    throw new Error(`git: branch "${branch}" is protected and may not be modified`);
  }
}

/** Config flags prepended to every git invocation (before the subcommand).
 *  They turn off these settings in the repo's own `.git/config` or
 *  `.git/hooks` that make git run a program:
 *  - a pager (`core.pager`) and an fsmonitor (`core.fsmonitor`);
 *  - hooks such as `.git/hooks/pre-commit` (`hooksPath=/dev/null` finds
 *    none), so a commit made through the git tools skips the project's hooks;
 *  - the repo's `core.sshCommand`. `gitRunImpl`, and safeBash's push, fetch
 *    and clone, swap in the user's own global or system value
 *    (`withSshCommand`), or plain `ssh` when there is none;
 *  - the `ext::` transport, which runs a command as a remote;
 *  - the `file` transport, a remote that is a local path: git runs the
 *    repo's `remote.<name>.uploadpack` (or `receivepack`) on this machine
 *    for one, so `uploadpack = touch x; git-upload-pack` runs on `fetch`.
 *  `NO_DIFF_PROGRAM_FLAGS` below covers `diff.external` and textconv drivers.
 *  Not covered yet: clean/smudge filters, `credential.helper`, `gpg.program`
 *  and `core.gitProxy`; see
 *  https://github.com/egonSchiele/agency-lang/issues/1653. */
export const GIT_HARDENING_FLAGS: string[] = [
  "-c",
  "core.pager=cat",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.sshCommand=ssh",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "protocol.file.allow=never",
  "--no-optional-locks",
];

const FIXED_SSH_COMMAND_FLAG = "core.sshCommand=ssh";

/** `flags` with the fixed `core.sshCommand=ssh` replaced by the user's own
 *  ssh command. An empty `sshCommand` keeps plain `ssh`. */
export function withSshCommand(flags: string[], sshCommand: string): string[] {
  const command = sshCommand.trim() || "ssh";
  return flags.map((flag) => {
    if (flag === FIXED_SSH_COMMAND_FLAG) {
      return `core.sshCommand=${command}`;
    }
    return flag;
  });
}

/** The subcommands that reach a remote, so the only ones that use ssh. */
export const REMOTE_SUBCOMMANDS: string[] = ["fetch", "push", "clone", "ls-remote", "pull"];

/** One line of `git config --show-scope --get-all <key>`: where the value
 *  came from (`system`, `global`, `local`, `worktree`, or `command` for a
 *  `-c` flag) and the value. */
export type ScopedConfigValue = { scope: string; value: string };

/** The config files a person writes themselves, as `--show-scope` names
 *  them. A repository can't write either. */
export const USER_CONFIG_SCOPES: string[] = ["system", "global"];

/** Every scope but `command`, which is where the hardening flags' own `-c`
 *  values show up. */
export const CONFIG_FILE_SCOPES: string[] = ["system", "global", "local", "worktree"];

/** Parse `git config --show-scope --get-all <key>`: one `scope<TAB>value`
 *  per line. */
export function parseScopedConfig(output: string): ScopedConfigValue[] {
  const values: ScopedConfigValue[] = [];
  for (const line of output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) {
      values.push({ scope: line.slice(0, tab), value: line.slice(tab + 1) });
    }
  }
  return values;
}

/** The value git would use among the entries from `scopes`: the last one,
 *  since git uses the last value it reads. "" when none is from `scopes`. */
export function lastValueIn(values: ScopedConfigValue[], scopes: string[]): string {
  const kept = values.filter((entry) => scopes.includes(entry.scope));
  return kept.length === 0 ? "" : kept[kept.length - 1].value.trim();
}

/** Flags for a subcommand that prints a patch. They stop git running a diff
 *  program the repo's config names: `diff.external`, and a textconv driver
 *  that a `.gitattributes` line such as `* diff=x` selects. */
export const NO_DIFF_PROGRAM_FLAGS: string[] = ["--no-ext-diff", "--no-textconv"];

// The flags each subcommand gets right after its name. `log` is here for
// `log -p`, which safeBash allows. `blame` never runs an external diff,
// but it does run a textconv driver.
const SUBCOMMAND_HARDENING_FLAGS: Record<string, string[]> = {
  diff: NO_DIFF_PROGRAM_FLAGS,
  show: NO_DIFF_PROGRAM_FLAGS,
  log: NO_DIFF_PROGRAM_FLAGS,
  blame: ["--no-textconv"],
};

/** The flags written right after a subcommand's name, so the git tools
 *  and safeBash's built commands cannot drift apart. Empty for a
 *  subcommand with none. */
export function subcommandHardeningFlags(subcommand: string): string[] {
  if (!Object.hasOwn(SUBCOMMAND_HARDENING_FLAGS, subcommand)) {
    return [];
  }
  return [...SUBCOMMAND_HARDENING_FLAGS[subcommand]];
}

// Env vars we strip before invoking git: the ones that run a program or
// load config, the ones that name the program git connects with, and the
// ones that retarget git away from `cwd`. The last would defeat the
// explicit-cwd contract AND allowedPaths containment (which resolves
// against cwd, not an overridden work tree). The lists live in the host
// layer, where the shell's environment reads two of them.
const SCRUB_ENV_KEYS: string[] = [
  ...GIT_CODE_ENV,
  ...GIT_SSH_ENV,
  ...GIT_RETARGET_ENV,
  ...GIT_PATHSPEC_ENV,
];

/** Copy of `base` with git command-injection vars removed, and with no
 *  unset entries, the way a host takes a child's environment. */
export function scrubEnv(base: Record<string, string | undefined>): Record<string, string> {
  const scrubbed: Record<string, string> = {};
  for (const key of Object.keys(base)) {
    const value = base[key];
    if (value === undefined) {
      continue;
    }
    if (!namedBy(SCRUB_ENV_KEYS, key)) {
      scrubbed[key] = value;
    }
  }
  return scrubbed;
}

// ---------------------------------------------------------------------------
// Argv builders (one per subcommand). Return the args AFTER the hardening
// flags, i.e. starting with the subcommand. Path-restriction is NOT here
// (moved to the tool layer's assertPathsContained). The --format/--porcelain
// strings live here so stdlib/git.agency never emits one.
//
// git --format placeholders used below:
//   %H = full commit hash        %an = author name    %ae = author email
//   %aI = author date (ISO-8601) %s  = subject         %b  = body
//   %x1f / %x1e = the field / record separator bytes (FIELD_SEP / RECORD_SEP).
// ---------------------------------------------------------------------------

export function statusArgs(): string[] {
  return ["status", "--porcelain=v2", "--branch", "-z"];
}

export function logArgs(opts: {
  count: number;
  oneline: boolean;
  path: string;
  ref: string;
  author: string;
}): string[] {
  const args: string[] = ["log", ...subcommandHardeningFlags("log")];
  if (opts.count > 0) {
    args.push("-n", String(opts.count));
  }
  const format = opts.oneline
    ? `--format=%H${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%s${FIELD_SEP}${RECORD_SEP}`
    : `--format=%H${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`;
  args.push(format);
  if (opts.author) {
    args.push(`--author=${opts.author}`);
  }
  args.push("--end-of-options");
  if (opts.ref) {
    args.push(hardenPositional(opts.ref, "ref"));
  }
  // Always written, so git reads the ref as a revision and never as a path.
  args.push("--");
  if (opts.path) {
    args.push(hardenPositional(opts.path, "path"));
  }
  return args;
}

/**
 * Given exactly two words, one of them a path outside the repository,
 * `git diff` compares the two files the way `git diff --no-index` does.
 * So `ref: "/dev/null", ref2: "/home/me/.ssh/id_rsa"` would print the key.
 *
 * Two things stop that. The `--` after the refs makes git read each ref as
 * a revision, and fail on one that is not. The pathspec after it is never
 * left off: with one ref and no path, `git diff <ref> --` is two words
 * again, and git compares <ref> with a file named `--` in the repository.
 * The pathspec `:/` means the whole repository, which is what a diff with
 * no path shows anyway, from any directory in it. It is pathspec magic, so
 * `scrubEnv` removes `GIT_LITERAL_PATHSPECS`, which turns magic off.
 */
export function diffArgs(opts: {
  ref: string;
  ref2: string;
  staged: boolean;
  path: string;
}): string[] {
  const args: string[] = ["diff", ...subcommandHardeningFlags("diff"), "--patch", "-M"];
  if (opts.staged) {
    args.push("--staged");
  }
  args.push("--end-of-options");
  if (opts.ref) {
    args.push(hardenPositional(opts.ref, "ref"));
  }
  if (opts.ref2) {
    args.push(hardenPositional(opts.ref2, "ref2"));
  }
  args.push("--", opts.path ? hardenPositional(opts.path, "path") : ":/");
  return args;
}

export function showArgs(opts: { ref: string }): string[] {
  const args: string[] = [
    "show",
    ...subcommandHardeningFlags("show"),
    "--patch",
    "-M",
    "--end-of-options",
  ];
  if (opts.ref) {
    args.push(hardenPositional(opts.ref, "ref"));
  }
  // Always written, so git reads the ref as a revision and never as a path.
  args.push("--");
  return args;
}

export function branchListArgs(): string[] {
  return [
    "for-each-ref",
    `--format=%(refname:short)${FIELD_SEP}%(HEAD)${FIELD_SEP}%(upstream:short)${FIELD_SEP}%(objectname)${RECORD_SEP}`,
    "refs/heads",
  ];
}

export function remoteListArgs(): string[] {
  return ["remote", "-v"];
}

export function blameArgs(opts: { path: string; ref: string }): string[] {
  // --line-porcelain (not --porcelain): repeats the author block on EVERY
  // line, so a non-contiguous line from an already-seen commit is still
  // attributed correctly (plain --porcelain omits it after first sighting).
  // NOTE: `git blame` (unlike log/diff/show) rejects `--end-of-options`
  // followed by `--`, so we omit it here. The ref is still guarded by
  // hardenPositional (leading "-" rejected) and the path sits after `--`.
  const args: string[] = ["blame", ...subcommandHardeningFlags("blame"), "--line-porcelain"];
  if (opts.ref) {
    args.push(hardenPositional(opts.ref, "ref"));
  }
  args.push("--", hardenPositional(opts.path, "path"));
  return args;
}

export function stashListArgs(): string[] {
  return ["stash", "list"];
}

export function addArgs(opts: { paths: string[]; all: boolean }): string[] {
  if (opts.all) {
    return ["add", "-A"];
  }
  const hardened = opts.paths.map((p) => hardenPositional(p, "path"));
  return ["add", "--", ...hardened];
}

export function commitArgs(opts: { message: string }): string[] {
  if (opts.message.length === 0) {
    throw new Error("git: commit message may not be empty");
  }
  return ["commit", "-m", opts.message];
}

export function checkoutArgs(opts: { target: string; force: boolean }): string[] {
  const args: string[] = ["checkout"];
  if (opts.force) {
    args.push("--force");
  }
  args.push("--end-of-options", hardenPositional(opts.target, "target"));
  return args;
}

export function switchArgs(opts: { branch: string; create: boolean }): string[] {
  const args: string[] = ["switch"];
  if (opts.create) {
    args.push("-c");
  }
  args.push("--end-of-options", hardenPositional(opts.branch, "branch"));
  return args;
}

export function branchCreateArgs(opts: { branch: string }): string[] {
  return ["branch", "--end-of-options", hardenPositional(opts.branch, "branch")];
}

export function branchDeleteArgs(opts: {
  branch: string;
  force: boolean;
  protectedBranches: string[];
}): string[] {
  assertBranchAllowed(opts.branch, opts.protectedBranches);
  const flag = opts.force ? "-D" : "-d";
  return ["branch", flag, "--end-of-options", hardenPositional(opts.branch, "branch")];
}

export function stashPushArgs(opts: { message: string }): string[] {
  const args: string[] = ["stash", "push"];
  if (opts.message) {
    args.push("-m", opts.message);
  }
  return args;
}

export function stashPopArgs(): string[] {
  return ["stash", "pop"];
}

export function restoreArgs(opts: { paths: string[]; staged: boolean }): string[] {
  const args: string[] = ["restore"];
  if (opts.staged) {
    args.push("--staged");
  }
  const hardened = opts.paths.map((p) => hardenPositional(p, "path"));
  args.push("--", ...hardened);
  return args;
}
