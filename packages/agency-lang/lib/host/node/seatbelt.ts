import { spawnSync } from "child_process";
import { existsSync } from "fs";
import type { ShellSandbox } from "../host.js";
import { SEATBELT_BASE, SEATBELT_SERVICES } from "./seatbeltBase.js";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

let probed: boolean | null = null;

/** Whether this process can put a command in a sandbox: macOS, with
 *  `sandbox-exec`, and not already inside a sandbox of its own, where
 *  `sandbox-exec` fails on every profile. Asked once for the process. */
export function canApplyProfile(): boolean {
  if (probed === null) {
    probed =
      process.platform === "darwin" &&
      existsSync(SANDBOX_EXEC) &&
      spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0;
  }
  return probed;
}

export type SpawnTarget = { file: string; args: string[] };

type Profile = { profile: string; params: Record<string, string> };

const DEVICE_FILES: string = [
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/tty",
  "/dev/dtracehelper",
  "/dev/autofs_nowait",
]
  .map((device) => `(literal "${device}")`)
  .join(" ");

/** Parameter names for `paths`, and the values they stand for, counted from 0. */
function nameAll(
  prefix: string,
  paths: string[],
): { names: string[]; params: Record<string, string> } {
  const names = paths.map((_, index) => `${prefix}_${index}`);
  const params: Record<string, string> = {};
  paths.forEach((value, index) => {
    params[names[index]] = value;
  });
  return { names, params };
}

/** What decides the program git runs, matched by name wherever it is: a
 *  repo inside the chat's folder, or a worktree added after the sandbox
 *  was built, is covered without being named. No `.git` can be made,
 *  renamed or rewritten, so `git init` fails in the sandbox and a repo
 *  cannot be pointed at a git folder elsewhere. */
const GIT_CODE_PATTERNS = [
  String.raw`/\.git$`,
  String.raw`/\.git/(config|commondir|config\.worktree)$`,
  String.raw`/\.git/(hooks|modules)(/|$)`,
  String.raw`/\.git/worktrees/[^/]+/(commondir|config\.worktree)$`,
];

const GIT_CODE_RULE = `(deny file-write* ${GIT_CODE_PATTERNS.map((pattern) => `(regex #"${pattern}")`).join(" ")})`;

const subpaths = (names: string[]): string =>
  names.map((name) => `(subpath (param "${name}"))`).join(" ");

/** The profile text and the `-D` parameters it names. Pure. */
export function seatbeltProfile(sandbox: ShellSandbox): Profile {
  const writable = nameAll("WRITABLE", sandbox.writable);
  const protectedPaths = nameAll("PROTECTED", sandbox.protected);
  const pinned = nameAll("PINNED", sandbox.pinned);
  const unreadable = nameAll("UNREADABLE", sandbox.unreadable);
  const readable = nameAll("READABLE", sandbox.readable);
  const hidden = nameAll("HIDDEN", sandbox.hidden);

  const rules: string[] = ["(allow file-read*)"];
  if (unreadable.names.length > 0) {
    rules.push(`(deny file-read* ${subpaths(unreadable.names)})`);
    rules.push(`(allow file-read-metadata ${subpaths(unreadable.names)})`);
  }
  if (readable.names.length > 0) {
    rules.push(`(allow file-read* ${subpaths(readable.names)})`);
  }
  if (hidden.names.length > 0) {
    rules.push(`(deny file-read* ${subpaths(hidden.names)})`);
  }
  rules.push(`(allow file-write* ${subpaths(writable.names)} ${DEVICE_FILES})`);
  const denied: string[] = [
    ...protectedPaths.names.map(
      (name) => `(literal (param "${name}")) (subpath (param "${name}"))`,
    ),
    ...pinned.names.map((name) => `(literal (param "${name}"))`),
  ];
  if (denied.length > 0) {
    rules.push(`(deny file-write* ${denied.join(" ")})`);
  }
  rules.push(GIT_CODE_RULE);

  return {
    profile: `${SEATBELT_BASE}\n${rules.join("\n")}\n`,
    params: {
      ...writable.params,
      ...protectedPaths.params,
      ...pinned.params,
      ...unreadable.params,
      ...readable.params,
      ...hidden.params,
    },
  };
}

/** `target` as a `sandbox-exec` command. Pure. */
export function sandboxedTarget(target: SpawnTarget, sandbox: ShellSandbox): SpawnTarget {
  const { profile, params } = seatbeltProfile(sandbox);
  const defines = Object.entries(params).flatMap(([name, value]) => ["-D", `${name}=${value}`]);
  return {
    file: SANDBOX_EXEC,
    args: [...defines, "-p", profile, target.file, ...target.args],
  };
}

/** The system services the base profile lets a command reach, sorted. */
export function allowedServices(): string[] {
  return [...SEATBELT_SERVICES].sort();
}
