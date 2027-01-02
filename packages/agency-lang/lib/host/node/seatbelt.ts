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
 *  cannot be pointed at a git folder elsewhere. The folder git keeps for a
 *  worktree cannot be made, moved or deleted either, or another could be
 *  put in its place with a config of its own. What it holds can be
 *  written, so a command can commit there, but not its two pointers and
 *  not its submodules' git folders (`modules`). */
const GIT_CODE_PATTERNS = [
  String.raw`/\.git$`,
  String.raw`/\.git/(config|commondir|config\.worktree)$`,
  String.raw`/\.git/(hooks|modules)(/|$)`,
  String.raw`/\.git/worktrees(/[^/]+)?$`,
  String.raw`/\.git/worktrees/[^/]+/(commondir|config\.worktree)$`,
  String.raw`/\.git/worktrees/[^/]+/modules(/|$)`,
];

const GIT_CODE_RULE = `(deny file-write* ${GIT_CODE_PATTERNS.map((pattern) => `(regex #"${pattern}")`).join(" ")})`;

const subpaths = (names: string[]): string =>
  names.map((name) => `(subpath (param "${name}"))`).join(" ");

const literals = (names: string[]): string =>
  names.map((name) => `(literal (param "${name}"))`).join(" ");

/** A sandbox, with what only Agency adds for a child program. */
export type ProfileSandbox = ShellSandbox & {
  /** Folders inside an unreadable one whose own entry may be read, which
   *  is the names in it and nothing those names hold. */
  listable?: string[];
};

/** The system service that checks a site's certificate
 *  (`ShellSandbox.certificateService`). It runs outside the sandbox and
 *  fetches what a certificate tells it to, so it is a way around the
 *  sandbox's list of sites. */
export const CERTIFICATE_SERVICE = "com.apple.trustd.agent";

/** The rules a sandbox's network fields add. With sites: one outbound
 *  address, the proxy's port, so every connection goes through the list.
 *  With local ports: binding, accepting and reaching loopback, which is
 *  every port open on this computer, since Seatbelt cannot tell the ports
 *  a command opened from another program's. With the certificate service:
 *  its lookup, and only for a sandbox that has sites. */
function networkRules(sandbox: ShellSandbox, proxyPort: number | null): string[] {
  const rules: string[] = [];
  if (proxyPort !== null) {
    rules.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`);
    if (sandbox.certificateService === true) {
      rules.push(`(allow mach-lookup (global-name "${CERTIFICATE_SERVICE}"))`);
    }
  }
  if (sandbox.localPorts === true) {
    rules.push('(allow network-bind (local ip "localhost:*"))');
    rules.push('(allow network-inbound (local ip "localhost:*"))');
    rules.push('(allow network-outbound (remote ip "localhost:*"))');
  }
  return rules;
}

/** The profile text and the `-D` parameters it names. Pure. `proxyPort`
 *  is the port of the proxy for the sandbox's sites, or null when it has
 *  none or the proxy is not running: then no site is reachable. */
export function seatbeltProfile(sandbox: ProfileSandbox, proxyPort: number | null = null): Profile {
  const writable = nameAll("WRITABLE", sandbox.writable);
  const protectedPaths = nameAll("PROTECTED", sandbox.protected);
  const pinned = nameAll("PINNED", sandbox.pinned);
  const unreadable = nameAll("UNREADABLE", sandbox.unreadable);
  const readable = nameAll("READABLE", sandbox.readable);
  const listable = nameAll("LISTABLE", sandbox.listable ?? []);
  const hidden = nameAll("HIDDEN", sandbox.hidden);
  const refused = nameAll("REFUSED", sandbox.refusedPrograms?.paths ?? []);

  const rules: string[] = ["(allow file-read*)"];
  if (unreadable.names.length > 0) {
    rules.push(`(deny file-read* ${subpaths(unreadable.names)})`);
    rules.push(`(allow file-read-metadata ${subpaths(unreadable.names)})`);
  }
  if (readable.names.length > 0) {
    rules.push(`(allow file-read* ${subpaths(readable.names)})`);
  }
  if (listable.names.length > 0) {
    rules.push(`(allow file-read* ${literals(listable.names)})`);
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
  // After SEATBELT_BASE's `(allow process-exec)`, so this one wins. Hiding
  // a program from reads is not enough: macOS still starts it, and it
  // crashes loading its own libraries.
  if (refused.names.length > 0) {
    rules.push(`(deny process-exec ${subpaths(refused.names)})`);
  }
  rules.push(...networkRules(sandbox, proxyPort));

  return {
    profile: `${SEATBELT_BASE}\n${rules.join("\n")}\n`,
    params: {
      ...writable.params,
      ...protectedPaths.params,
      ...pinned.params,
      ...unreadable.params,
      ...readable.params,
      ...listable.params,
      ...hidden.params,
      ...refused.params,
    },
  };
}

/** `target` as a `sandbox-exec` command. Pure. */
export function sandboxedTarget(
  target: SpawnTarget,
  sandbox: ProfileSandbox,
  proxyPort: number | null = null,
): SpawnTarget {
  const { profile, params } = seatbeltProfile(sandbox, proxyPort);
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
