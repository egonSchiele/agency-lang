// What a sandboxed shell command may touch when a given folder is its chat's
// folder. The result feeds the Seatbelt profile builder (`seatbelt.ts`).
// Node-only: it reads the disk and runs `git`.

import { execFileSync } from "child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "fs";
import path from "path";
import { GIT_CODE_ENV, GIT_RETARGET_ENV, namedBy } from "../gitEnvironment.js";
import { agentHomeDir } from "../../runtime/agentHome.js";
import type { ShellSandbox } from "../host.js";
import { nodeHost } from "./nodeHost.js";
import { hostAllowed } from "./sandboxProxy.js";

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
  /** The moment the sandbox is built; now when left out. A test names one. */
  now?: Date;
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
  /** How many whole days old a package version must be before a package
   *  tool installs it new (`ShellSandbox.packageAgeDays`). Only for a
   *  sandbox with sites. No rule when left out or 0. */
  packageAgeDays?: number;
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
  const packageAgeDays = hosts.length === 0 ? 0 : wholeDays(place.packageAgeDays);
  const registryFile = pnpmRegistryFile(toolCache);
  // A pinned folder cannot be made from inside the sandbox, so it is
  // made here, whether or not this sandbox writes the registry file.
  madeFolder(toolCache);
  return {
    hosts,
    localPorts: place.localPorts ?? false,
    certificateService: place.certificateService ?? false,
    packageAgeDays,
    writable,
    workFolders: [folder],
    // The registry file is read-only in every sandbox, written or not: a
    // command that could replace it with a link would have the next
    // sandbox's write land wherever the link points.
    protected: [...repo.protected, registryFile],
    // And the folder that holds it cannot be renamed or replaced, or a
    // command would move it aside and put its own file in its place.
    // Every chat shares this folder. What is inside stays writable.
    pinned: [...repo.pinned, toolCache],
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
      ...ageVariables({ days: packageAgeDays, now: place.now ?? new Date() }),
      ...pnpmRegistryVariables({ file: registryFile, hosts }),
    },
  };
}

function wholeDays(days: number | undefined): number {
  return days === undefined || !Number.isFinite(days) ? 0 : Math.max(0, Math.floor(days));
}

type PackageAge = { days: number; now: Date };

const MINUTES_A_DAY = 24 * 60;
const MS_A_DAY = MINUTES_A_DAY * 60 * 1000;

/** What makes each package tool refuse a version younger than the
 *  sandbox's `packageAgeDays`, one row a variable. Supporting another
 *  tool is a row. A tool too old to know its variable ignores it and
 *  installs anything: pip before 26, for one.
 *
 *  `pnpm_config_trust_lockfile` is here because pnpm 12 checks the
 *  lockfile against the age too, where npm does not. Without it a project
 *  whose lockfile names a version from the last few days cannot install
 *  at all, and the person accepted those versions when they committed the
 *  lockfile.
 *
 *  Not here, on purpose. `npm_config_ignore_scripts` stops every pre and
 *  post script, `pretest` and `prebuild` included.
 *  `pnpm_config_minimum_release_age_strict=false` lets a young version in
 *  and edits the project's `pnpm-workspace.yaml`. */
const AGE_SETTINGS: { variable: string; value: (age: PackageAge) => string }[] = [
  { variable: "pnpm_config_minimum_release_age", value: ({ days }) => `${days * MINUTES_A_DAY}` },
  { variable: "pnpm_config_trust_lockfile", value: () => "true" },
  // npm takes a date, not an age. A sandbox is built for a run's leg, so
  // the date is never far behind.
  {
    variable: "npm_config_before",
    value: ({ days, now }) => new Date(now.getTime() - days * MS_A_DAY).toISOString(),
  },
  { variable: "PIP_UPLOADED_PRIOR_TO", value: ({ days }) => `P${days}D` },
];

function ageVariables(age: PackageAge): Record<string, string> {
  if (age.days === 0) return {};
  return Object.fromEntries(AGE_SETTINGS.map((row) => [row.variable, row.value(age)]));
}

const NPM_REGISTRY = "registry.npmjs.org";

/** The file that names pnpm's registry in the sandbox, in the sandbox's
 *  own cache folder. */
function pnpmRegistryFile(toolCache: string): string {
  return path.join(toolCache, "pnpm-userconfig");
}

/** What lets pnpm install in a sandbox without the Mac's certificate
 *  service, or nothing when the list does not allow npm's registry.
 *
 *  pnpm 12 checks certificates through macOS and cannot open an https
 *  connection in the sandbox. So it is sent to the registry over plain
 *  http, which goes to the sandbox's proxy, and the proxy makes the https
 *  request (`sandboxProxy.ts`).
 *
 *  The registry goes in a user config file and not in
 *  `pnpm_config_registry`, because a variable beats the project's own
 *  `.npmrc` and `pnpm-workspace.yaml`. A project with a private registry
 *  would then be given a stranger's package from npmjs.org under a
 *  private package's name. A user config file ranks below the project's.
 *  The person's own `~/.npmrc` is no loss: the sandbox cannot read it.
 *
 *  On a fresh download pnpm also tries the package's `https://` address,
 *  which fails at once, and it waits 10 seconds and then 60 between
 *  tries. The two retry waits bring that from 70 seconds to under 2. */
function pnpmRegistryVariables(args: { file: string; hosts: string[] }): Record<string, string> {
  if (!hostAllowed(args.hosts, NPM_REGISTRY, 80) || !wroteRegistryFile(args.file)) return {};
  return {
    pnpm_config_userconfig: args.file,
    pnpm_config_fetch_retry_mintimeout: "100",
    pnpm_config_fetch_retry_maxtimeout: "1000",
  };
}

/** Writes the registry file. False when it could not be written, or when
 *  something that is not a plain file is in its place: a link there would
 *  send the write wherever it points. A file that already holds the line
 *  is left alone: a write empties a file before it fills it, and this
 *  runs each time any chat builds a sandbox, so a pnpm starting in
 *  another chat could read an empty file and go to the https registry. */
function wroteRegistryFile(file: string): boolean {
  const line = `registry=http://${NPM_REGISTRY}/\n`;
  try {
    const found = lstatSync(file, { throwIfNoEntry: false });
    if (found !== undefined && !found.isFile()) return false;
    if (found !== undefined && readFileSync(file, "utf8") === line) return true;
    writeFileSync(file, line);
    return true;
  } catch {
    return false;
  }
}

/** Makes `folder` when it is missing. A failure is left for whatever
 *  needs the folder to report. */
function madeFolder(folder: string): void {
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    // The registry file's write, or the tool that wants a cache, says so.
  }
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

/** The folder git keeps for each worktree, `commonDir/worktrees/<name>`,
 *  but the chat's own. In a git folder named `.git` they need no path:
 *  `GIT_CODE_PATTERNS` protects what decides what git runs in each, and
 *  leaves the index and HEAD, so a command can commit in any worktree. A
 *  path for each would also be slow: with 86 worktrees, each command took
 *  600 ms to start. Under another name, such as `repo.git`, no pattern
 *  matches, so they are protected whole. */
function otherWorktrees(commonDir: string, gitDir: string): string[] {
  if (path.basename(commonDir) === ".git") return [];
  const worktrees = path.join(commonDir, "worktrees");
  if (gitDir === commonDir) return [worktrees];
  return existing(readdirOrEmpty(worktrees).map((name) => path.join(worktrees, name))).filter(
    (folder) => folder !== gitDir,
  );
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
    ...gitCodePaths(gitDir),
    ...otherWorktrees(commonDir, gitDir),
    ...hooksPathOf({ folder, gitProgram, toplevel }),
  ];
  // A worktree's own git folder and the one above it are pinned: moved
  // away, another could be put there with a `commondir` of its own.
  const pinnedPaths = [
    commonDir,
    path.join(commonDir, "worktrees"),
    gitDir,
    ...gitFileIn(toplevel),
    ...plantedGitIn(folder, toplevel),
  ];
  return {
    writable: isInside(commonDir, folder) ? [] : [commonDir],
    protected: unique(protectedPaths),
    pinned: unique(pinnedPaths),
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
