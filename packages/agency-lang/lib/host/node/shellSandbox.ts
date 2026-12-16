// What a sandboxed shell command may touch when a given folder is its chat's
// folder. The result feeds the Seatbelt profile builder (`seatbelt.ts`).
// Node-only: it reads the disk and runs `git`.

import { execFileSync } from "child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "fs";
import path from "path";
import { GIT_CODE_ENV, GIT_RETARGET_ENV, namedBy } from "../gitEnvironment.js";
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
  /** The user's cache folder, beside the temp folder; null when there is none. */
  cacheDir: string | null;
  /** The value of PATH. */
  searchPath: string;
  /** The git program; `git` when left out. A test names one that does not exist. */
  gitProgram?: string;
} & SandboxNetwork;

/** What a sandbox's commands may reach beyond its folders. */
export type SandboxNetwork = {
  /** The sites a command may reach (`ShellSandbox.hosts`). None when left out. */
  hosts?: string[];
  /** Whether a command may use local ports. Not when left out. */
  localPorts?: boolean;
  /** Whether a command may use the Mac's certificate service
   *  (`ShellSandbox.certificateService`, which says what it costs). Not
   *  when left out. */
  certificateService?: boolean;
};

/** How long `git` and `getconf` get before they are given up on. */
const COMMAND_TIMEOUT_MS = 5000;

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

/** Secrets that tools keep inside a folder on `TOOL_PATHS`, relative to
 *  home. A command's output reaches the model, and a later command
 *  outside the sandbox could send it on. */
const TOOL_SECRETS = [
  ".cargo/credentials.toml",
  ".cargo/credentials",
  ".cache/huggingface/token",
  ".config/git/credentials",
];

/** What a command may touch when `place.folder` is its chat's folder, or
 *  null when the folder is too wide to sandbox. */
export function shellSandboxFor(place: SandboxPlace): ShellSandbox | null {
  const folder = realOrNull(place.folder);
  if (folder === null) return null;
  const home = spell(place.home);
  const agentHome = spell(place.agentHome);
  if (isTooWide({ folder, home, agentHome })) return null;
  const repo = gitFacts({ folder, gitProgram: place.gitProgram ?? "git" });
  const holdsHome = (target: string): boolean =>
    isInside(home, target) || isInside(agentHome, target);
  const toolCache = toolCacheIn(spell(place.cacheDir ?? place.tempDir));
  const writable = [
    folder,
    "/private/tmp",
    spell(place.tempDir),
    ...(place.cacheDir === null ? [] : [toolCache]),
    ...repo.writable.filter((target) => !holdsHome(target)),
  ];
  // An agent home in a temp folder would let a command rewrite its policy.
  if (writable.some((target) => isInside(agentHome, target))) return null;
  const hosts = place.hosts ?? [];
  return {
    hosts,
    localPorts: place.localPorts ?? false,
    certificateService: place.certificateService ?? false,
    writable,
    protected: repo.protected,
    pinned: repo.pinned,
    unreadable: isInside(agentHome, home) ? [home] : [home, agentHome],
    hidden: TOOL_SECRETS.map((secret) => path.join(home, secret)),
    readable: unique([
      folder,
      ...repo.readable.filter((target) => !holdsHome(target)),
      ...existing([path.join(agentHome, "scratch")]),
      ...pathEntriesUnder({ home, agentHome, searchPath: place.searchPath }),
      ...existing(TOOL_PATHS.map((tool) => path.join(home, tool))),
    ]),
    environment: {
      ...toolVariables(toolCache),
      ...(hosts.length === 0 ? {} : downloadVariables(toolCache)),
    },
  };
}

/** A tool that downloads keeps a cache, under the home folder, which the
 *  sandbox lets it read and not write. Each row moves one tool's cache to
 *  a folder of its own in the sandbox's cache folder: the variable the
 *  tool reads, and the folder's name. Supporting another tool is a row.
 *
 *  The global caches stay read-only on purpose. Programs outside the
 *  sandbox run what is in them, so a writable one would let a sandboxed
 *  command plant code that runs outside.
 *
 *  cargo is not here. `CARGO_HOME` moves its cache, but that folder also
 *  holds cargo's `config.toml` (mirrors, private registries, build
 *  flags), so a project that depends on it could build differently. */
const DOWNLOAD_CACHES: { variable: string; folder: string }[] = [
  { variable: "npm_config_cache", folder: "npm" },
  // `npm_config_store_dir` does not move pnpm's store; this one does.
  { variable: "pnpm_config_store_dir", folder: "pnpm-store" },
  // Without it pip warns that its cache is not writable and keeps none.
  { variable: "PIP_CACHE_DIR", folder: "pip" },
];

/** The variables that give each downloading tool a cache it can write.
 *  Only for a sandbox with sites: without the network a tool reads its
 *  global cache, which is where its packages are. */
function downloadVariables(toolCache: string): Record<string, string> {
  return Object.fromEntries(
    DOWNLOAD_CACHES.map((cache) => [cache.variable, path.join(toolCache, cache.folder)]),
  );
}

/** The sandbox's own folder in the user cache folder, the only part of it
 *  a sandboxed command may write. The rest is shared by every app on the
 *  Mac, and programs outside the sandbox load code from it: clang's module
 *  cache, xcodebuild's plugin caches, updates that Sparkle stages. A module
 *  or update the agent planted there would run outside the sandbox. */
function toolCacheIn(cacheFolder: string): string {
  return path.join(cacheFolder, "agency-sandbox");
}

/** Variables that let common tools run in the sandbox. `toolCache` is the
 *  sandbox's own cache folder. */
function toolVariables(toolCache: string): Record<string, string> {
  return {
    // pnpm switches to the version a project pins, and the switch checks the
    // version's signature online. The installed pnpm runs instead.
    pnpm_config_manage_package_manager_versions: "false",
    // swiftc and clang write their module cache in ~/.cache/clang otherwise.
    // Never clang's own folder in the cache folder: builds outside load
    // modules from it, and they spell its path /var/..., where the sandbox
    // spells it /private/var/..., and clang refuses a module built under
    // the other spelling.
    CLANG_MODULE_CACHE_PATH: path.join(toolCache, "ModuleCache"),
  };
}

/** `shellSandboxFor` with the place read from the Node host's own parts:
 *  `homeDir()` and `tempDir()` of its system part, `PATH` from its
 *  settings part, and the agent home the built-in policies already name.
 *  `network` is the sites its commands may reach and whether they may use
 *  local ports; neither when left out. */
export function shellSandboxHere(
  folder: string,
  network: SandboxNetwork = {},
): ShellSandbox | null {
  const host = nodeHost();
  const tempDir = host.system.tempDir();
  return shellSandboxFor({
    ...network,
    folder,
    home: host.system.homeDir(),
    agentHome: agentHomeDir(host),
    tempDir,
    cacheDir: userCacheDir(tempDir),
    searchPath: host.settings.read("PATH") ?? "",
  });
}

/** The macOS user cache folder, which `getconf` prints. Where it does not
 *  say, the sibling of the temp folder (`.../T` and `.../C`) if that exists. */
function userCacheDir(tempDir: string): string | null {
  try {
    const printed = execFileSync("getconf", ["DARWIN_USER_CACHE_DIR"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: COMMAND_TIMEOUT_MS,
    }).trim();
    if (printed !== "") return printed;
  } catch {
    // fall through to the sibling
  }
  return realOrNull(path.join(path.dirname(spell(tempDir)), "C"));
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
 *  `bin` with a `lib` beside it stands for the whole install, except
 *  `~/.local/bin`: `~/.local` also holds `share` and `state`, where shells
 *  keep their history. Nothing that is, holds or sits inside `home`, a
 *  secrets folder or the agent's home. */
function pathEntriesUnder(args: { home: string; agentHome: string; searchPath: string }): string[] {
  const { home, agentHome, searchPath } = args;
  const secrets = [".ssh", ".aws", ".gnupg"].map((name) => path.join(home, name));
  const touchesSecret = (target: string): boolean =>
    [...secrets, agentHome].some((secret) => isInside(target, secret) || isInside(secret, target));
  const entries = searchPath.split(path.delimiter).filter((entry) => path.isAbsolute(entry));
  return existing(entries)
    .filter((entry) => entry !== home && isInside(entry, home))
    .map((entry) => installOf(home, entry))
    .filter((target) => target !== home && !touchesSecret(target));
}

function installOf(home: string, binFolder: string): string {
  const parent = path.dirname(binFolder);
  const isInstall =
    path.basename(binFolder) === "bin" &&
    parent !== home &&
    parent !== path.join(home, ".local") &&
    existsSync(path.join(parent, "lib"));
  return isInstall ? parent : binFolder;
}

type GitPaths = {
  writable: string[];
  protected: string[];
  pinned: string[];
  readable: string[];
};

const NO_GIT: GitPaths = { writable: [], protected: [], pinned: [], readable: [] };

/** The caller's environment without what retargets git or names code it
 *  runs: the sandboxed shell loses the same variables, so git here sees
 *  the repo that git there will see. */
function gitEnvironment(): Record<string, string> {
  const removed = [...GIT_RETARGET_ENV, ...GIT_CODE_ENV];
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !namedBy(removed, key)) kept[key] = value;
  }
  return kept;
}

function runGit(args: { folder: string; gitProgram: string; git: string[] }): string[] | null {
  try {
    const output = execFileSync(args.gitProgram, ["-C", args.folder, ...args.git], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: gitEnvironment(),
      timeout: COMMAND_TIMEOUT_MS,
    });
    return output.split("\n").filter((line) => line !== "");
  } catch {
    return null;
  }
}

/** The files in a git folder that decide what git runs: its config and
 *  hooks, and every file that points git at another config. `commondir`
 *  is read in any repo, not only a worktree, so a planted one would hand
 *  git a copied config. Submodules keep their own config and hooks under
 *  `modules`. A missing one is protected too, so it cannot be created. */
function gitCodePaths(gitFolder: string): string[] {
  return ["hooks", "config", "commondir", "config.worktree", "modules"].map((name) =>
    path.join(gitFolder, name),
  );
}

/** The worktree folders under `commonDir/worktrees`, each with its own
 *  `commondir` and `config.worktree`. A chat in one of them writes its own
 *  index and HEAD, so only that one's two files are protected; the rest
 *  are protected whole. */
function worktreePaths(commonDir: string, gitDir: string): string[] {
  const worktrees = path.join(commonDir, "worktrees");
  if (gitDir === commonDir) return [worktrees];
  const others = existing(
    readdirOrEmpty(worktrees).map((name) => path.join(worktrees, name)),
  ).filter((folder) => folder !== gitDir);
  return [...others, path.join(gitDir, "commondir"), path.join(gitDir, "config.worktree")];
}

function readdirOrEmpty(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** `folder/.git` when the folder is below the repo's top: git run in the
 *  folder would find a `.git` planted there before the real one. */
function plantedGitIn(folder: string, toplevel: string): string[] {
  return folder === toplevel ? [] : [path.join(folder, ".git")];
}

/** What git adds when `folder` is in a repo: the repo's `.git` writable,
 *  pinned so it cannot be swapped out, and what decides what git runs
 *  read-only. When git gives no answer, a `.git` found by walking up
 *  stands in. */
function gitFacts(args: { folder: string; gitProgram: string }): GitPaths {
  const { folder, gitProgram } = args;
  const lines = runGit({
    folder,
    gitProgram,
    git: ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
  });
  if (lines === null || lines.length < 3) return gitFactsFromDisk(folder);
  const toplevel = spell(lines[0]);
  const gitDir = spell(lines[1]);
  const commonDir = spell(path.resolve(folder, lines[2]));
  const isWorktree = gitDir !== commonDir;
  const protectedPaths = [
    ...gitCodePaths(commonDir),
    ...worktreePaths(commonDir, gitDir),
    ...hooksPathOf({ folder, gitProgram, toplevel }),
  ];
  return {
    writable: isInside(commonDir, folder) ? [] : [commonDir],
    protected: unique(protectedPaths),
    pinned: unique([commonDir, ...gitFileIn(toplevel), ...plantedGitIn(folder, toplevel)]),
    readable: [isWorktree ? mainWorkTree(commonDir) : toplevel],
  };
}

/** `dir/.git` when it is a file that points at a git folder, as in a
 *  worktree, a submodule, or a repo with a separate git dir. */
function gitFileIn(dir: string): string[] {
  const dotGit = path.join(dir, ".git");
  try {
    return lstatSync(dotGit).isFile() ? [dotGit] : [];
  } catch {
    return [];
  }
}

/** The main work tree of a worktree, when its git folder is a `.git`. */
function mainWorkTree(commonDir: string): string {
  return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
}

/** With no answer from git: the nearest `.git` at or above `folder`. It is
 *  only pinned and protected, to stop hooks being planted. Nothing is made
 *  writable or readable, because git itself said nothing. */
function gitFactsFromDisk(folder: string): GitPaths {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    try {
      const isDirectory = lstatSync(dotGit).isDirectory();
      return {
        writable: [],
        protected: isDirectory ? [...gitCodePaths(dotGit), path.join(dotGit, "worktrees")] : [],
        pinned: [dotGit, ...plantedGitIn(folder, dir)],
        readable: [],
      };
    } catch {
      if (path.dirname(dir) === dir) return NO_GIT;
    }
  }
}

/** The `core.hooksPath` folder, as written and as it resolves, wherever it
 *  is: the folder is not the only writable place. */
function hooksPathOf(args: { folder: string; gitProgram: string; toplevel: string }): string[] {
  const { folder, gitProgram, toplevel } = args;
  const configured = runGit({
    folder,
    gitProgram,
    git: ["config", "--type=path", "--get", "core.hooksPath"],
  });
  if (configured === null || configured.length === 0) return [];
  const written = path.resolve(toplevel, configured[0]);
  return unique([written, spell(written)]);
}
