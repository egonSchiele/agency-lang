// What a sandboxed shell command may touch when a given folder is its chat's
// folder. The result feeds the Seatbelt profile builder (`seatbelt.ts`).
// Node-only: it reads the disk and runs `git`.

import { execFileSync } from "child_process";
import { existsSync, realpathSync } from "fs";
import path from "path";
import { agentHomeDir } from "../../runtime/agentHome.js";
import type { ShellSandbox } from "../host.js";
import { nodeHost } from "./nodeHost.js";

export type SandboxPlace = {
  /** The chat's folder. */
  folder: string;
  home: string;
  /** The agent's home (`~/.agency-agent`, or `AGENCY_AGENT_HOME`). */
  agentHome: string;
  /** The user's temp folder. */
  tempDir: string;
  /** The user's cache folder, beside the temp folder. */
  cacheDir: string;
  /** The value of PATH. */
  searchPath: string;
};

/** Tools that keep their settings and caches under home, relative to it. */
const TOOL_PATHS = [
  ".gitconfig",
  ".config/git",
  "Library/pnpm",
  ".npm",
  ".cache",
  ".cargo",
  ".rustup",
  "go",
  ".bun",
  ".deno",
  ".pyenv",
  ".swiftpm",
];

/** What a command may touch when `place.folder` is its chat's folder, or
 *  null when the folder is too wide to sandbox. */
export function shellSandboxFor(place: SandboxPlace): ShellSandbox | null {
  const folder = realOrNull(place.folder);
  if (folder === null) return null;
  const home = spell(place.home);
  const agentHome = spell(place.agentHome);
  if (isTooWide({ folder, home, agentHome })) return null;
  const repo = gitFacts(folder);
  const writable = [
    folder,
    "/private/tmp",
    spell(place.tempDir),
    spell(place.cacheDir),
    ...repo.writable,
  ];
  return {
    writable,
    protected: repo.protected,
    pinned: repo.pinned,
    unreadable: [home],
    readable: unique([
      folder,
      ...repo.readable,
      ...existing([path.join(agentHome, "scratch")]),
      ...pathEntriesUnder(home, place.searchPath),
      ...existing(TOOL_PATHS.map((tool) => path.join(home, tool))),
    ]),
  };
}

/** `shellSandboxFor` with the place read from the Node host's own parts:
 *  `homeDir()` and `tempDir()` of its system part, `PATH` from its
 *  settings part, and the agent home the built-in policies already name. */
export function shellSandboxHere(folder: string): ShellSandbox | null {
  const host = nodeHost();
  const tempDir = host.system.tempDir();
  return shellSandboxFor({
    folder,
    home: host.system.homeDir(),
    agentHome: agentHomeDir(host),
    tempDir,
    cacheDir: userCacheDir(tempDir),
    searchPath: host.settings.read("PATH") ?? "",
  });
}

/** The macOS user cache folder, which `getconf` prints. Where it does not
 *  say, the sibling of the temp folder (`.../T` and `.../C`). */
function userCacheDir(tempDir: string): string {
  try {
    const printed = execFileSync("getconf", ["DARWIN_USER_CACHE_DIR"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (printed !== "") return printed;
  } catch {
    // fall through to the sibling
  }
  return path.join(path.dirname(spell(tempDir)), "C");
}

function realOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

/** The real path of `target`, spelled from its nearest existing ancestor
 *  when it does not exist yet. */
function spell(target: string): string {
  const resolved = path.resolve(target);
  const found = realOrNull(resolved);
  if (found !== null) return found;
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  return path.join(spell(parent), path.basename(resolved));
}

function isInside(inner: string, outer: string): boolean {
  const relative = path.relative(outer, inner);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** A folder is too wide when it is, or holds, the home or the agent's home. */
function isTooWide(args: { folder: string; home: string; agentHome: string }): boolean {
  const { folder, home, agentHome } = args;
  return isInside(home, folder) || isInside(agentHome, folder);
}

function existing(paths: string[]): string[] {
  return paths.flatMap((target) => {
    const found = realOrNull(target);
    return found === null ? [] : [found];
  });
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

/** The `PATH` entries that are absolute, exist and sit under `home`. A
 *  `bin` with a `lib` beside it stands for the whole install. */
function pathEntriesUnder(home: string, searchPath: string): string[] {
  const entries = searchPath.split(path.delimiter).filter((entry) => path.isAbsolute(entry));
  return existing(entries).flatMap((entry) => {
    if (entry === home || !isInside(entry, home)) return [];
    return [installOf(home, entry)];
  });
}

function installOf(home: string, binFolder: string): string {
  const parent = path.dirname(binFolder);
  const isInstall =
    path.basename(binFolder) === "bin" && parent !== home && existsSync(path.join(parent, "lib"));
  return isInstall ? parent : binFolder;
}

type GitPaths = {
  writable: string[];
  protected: string[];
  pinned: string[];
  readable: string[];
};

const NO_GIT: GitPaths = { writable: [], protected: [], pinned: [], readable: [] };

function runGit(folder: string, args: string[]): string[] | null {
  try {
    const output = execFileSync("git", ["-C", folder, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.split("\n").filter((line) => line !== "");
  } catch {
    return null;
  }
}

/** What git adds when `folder` is in a repo: the repo's `.git` writable,
 *  pinned so it cannot be swapped out, and its hooks and config read-only.
 *  A folder in no repo, or a machine with no git, adds nothing. */
function gitFacts(folder: string): GitPaths {
  const lines = runGit(folder, [
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  if (lines === null || lines.length < 3) return NO_GIT;
  const toplevel = spell(lines[0]);
  const gitDir = spell(lines[1]);
  const commonDir = spell(path.resolve(folder, lines[2]));
  const isWorktree = gitDir !== commonDir;
  const pinned = isWorktree ? [commonDir, path.join(toplevel, ".git")] : [commonDir];
  const protectedPaths = [
    path.join(commonDir, "hooks"),
    path.join(commonDir, "config"),
    ...(isWorktree ? [path.join(gitDir, "config.worktree")] : []),
    ...hooksPathIn(folder, toplevel),
  ];
  return {
    writable: isInside(commonDir, folder) ? [] : [commonDir],
    protected: protectedPaths,
    pinned,
    readable: [path.dirname(commonDir)],
  };
}

/** The `core.hooksPath` folder, when it is inside `folder`. One outside it
 *  is not writable anyway. */
function hooksPathIn(folder: string, toplevel: string): string[] {
  const configured = runGit(folder, ["config", "--get", "core.hooksPath"]);
  if (configured === null || configured.length === 0) return [];
  const hooks = spell(path.resolve(toplevel, configured[0]));
  return isInside(hooks, folder) ? [hooks] : [];
}
