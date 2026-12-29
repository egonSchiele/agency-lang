import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellSandbox } from "../host.js";
import { shellSandboxFor, shellSandboxHere, type SandboxPlace } from "./shellSandbox.js";

// A global core.hooksPath or identity on the developer's machine must not
// reach these tests. The implementation removes GIT_CONFIG* from the
// environment it gives git (as the sandboxed shell does), so GIT_CONFIG_GLOBAL
// cannot isolate it; HOME and XDG_CONFIG_HOME pointing at an empty folder do,
// for the git commands the tests run and the ones the implementation runs.
const emptyHome = mkdtempSync(path.join(os.tmpdir(), "shell-sandbox-git-home-"));
const ISOLATION: Record<string, string> = { HOME: emptyHome, XDG_CONFIG_HOME: emptyHome };
const savedEnv: Record<string, string | undefined> = {};
const tempFolders: string[] = [emptyHome];

beforeAll(() => {
  for (const [name, value] of Object.entries(ISOLATION)) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
});
afterAll(() => {
  for (const name of Object.keys(ISOLATION)) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  for (const folder of tempFolders) rmSync(folder, { recursive: true, force: true });
});

const GIT_TIMEOUT = 15_000;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function real(target: string): string {
  return realpathSync(target);
}

function tempFolder(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "shell-sandbox-"));
  tempFolders.push(folder);
  return folder;
}

type Fixture = { root: string; place: SandboxPlace & { cacheDir: string } };

/** A fresh `root` holding `home/proj`, a temp folder and a cache folder. */
function fixture(): Fixture {
  const root = real(tempFolder());
  const home = path.join(root, "home");
  const folder = path.join(root, "home", "proj");
  const tempDir = path.join(root, "T");
  const cacheDir = path.join(root, "C");
  for (const dir of [folder, tempDir, cacheDir, path.join(home, ".agency-agent")]) {
    mkdirSync(dir, { recursive: true });
  }
  const place: Fixture["place"] = {
    folder,
    home,
    agentHome: path.join(home, ".agency-agent"),
    tempDir,
    cacheDir,
    searchPath: "",
  };
  return { root, place };
}

function sandboxOf(place: SandboxPlace) {
  const sandbox = shellSandboxFor(place);
  if (sandbox === null) throw new Error("expected a sandbox");
  return sandbox;
}

function repo(folder: string): void {
  git(folder, "init", "-q");
}

describe("shellSandboxFor", () => {
  it("a plain folder", () => {
    const { place } = fixture();
    const sandbox = sandboxOf(place);
    expect(sandbox.writable).toEqual([
      real(place.folder),
      "/private/tmp",
      real(place.tempDir),
      path.join(real(place.cacheDir), "agency-sandbox"),
    ]);
    expect(sandbox.workFolders).toEqual([real(place.folder)]);
    expect(sandbox.unreadable).toEqual([real(place.home)]);
    expect(sandbox.readable[0]).toBe(real(place.folder));
  });

  it("the home folder", () => {
    const { place } = fixture();
    expect(shellSandboxFor({ ...place, folder: place.home })).toBeNull();
  });

  it("a folder that holds the home folder", () => {
    const { place, root } = fixture();
    expect(shellSandboxFor({ ...place, folder: root })).toBeNull();
  });

  it("the agent's home", () => {
    const { place } = fixture();
    expect(shellSandboxFor({ ...place, folder: place.agentHome })).toBeNull();
  });

  it("a folder that holds the agent's home", () => {
    const { place } = fixture();
    const agentHome = path.join(place.folder, ".agent");
    mkdirSync(agentHome);
    expect(shellSandboxFor({ ...place, agentHome })).toBeNull();
  });

  it("a folder below the agent's home", () => {
    const { place } = fixture();
    const folder = path.join(place.agentHome, "perry-scratch", "abc");
    mkdirSync(folder, { recursive: true });
    expect(sandboxOf({ ...place, folder }).writable[0]).toBe(real(folder));
  });

  it("a folder that does not exist", () => {
    const { place } = fixture();
    expect(shellSandboxFor({ ...place, folder: path.join(place.home, "nope") })).toBeNull();
  });

  it("a symlinked folder", () => {
    const { place } = fixture();
    const link = path.join(place.home, "link");
    symlinkSync(place.folder, link);
    expect(sandboxOf({ ...place, folder: link }).writable[0]).toBe(real(place.folder));
  });

  it("the agent's scratch folder", () => {
    const { place } = fixture();
    const scratch = path.join(place.agentHome, "scratch");
    mkdirSync(scratch);
    const sandbox = sandboxOf(place);
    expect(sandbox.readable).toContain(real(scratch));
    expect(sandbox.writable).not.toContain(real(scratch));
  });

  it("a git repo", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    const dotGit = path.join(real(place.folder), ".git");
    const sandbox = sandboxOf(place);
    expect(sandbox.pinned).toContain(dotGit);
    expect(sandbox.protected).toContain(path.join(dotGit, "hooks"));
    expect(sandbox.protected).toContain(path.join(dotGit, "config"));
  });

  it("a repo with no hooks folder yet", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    rmSync(path.join(place.folder, ".git", "hooks"), { recursive: true });
    expect(sandboxOf(place).protected).toContain(
      path.join(real(path.join(place.folder, ".git")), "hooks"),
    );
  });

  it("a repo that sets core.hooksPath", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    git(place.folder, "config", "core.hooksPath", ".githooks");
    expect(sandboxOf(place).protected).toContain(path.join(real(place.folder), ".githooks"));
  });

  it("a subfolder of a repo", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    const sub = path.join(place.folder, "packages", "a");
    mkdirSync(sub, { recursive: true });
    const dotGit = path.join(real(place.folder), ".git");
    const sandbox = sandboxOf({ ...place, folder: sub });
    expect(sandbox.writable).toContain(dotGit);
    expect(sandbox.pinned).toContain(dotGit);
    expect(sandbox.protected).toContain(path.join(dotGit, "hooks"));
    expect(sandbox.protected).toContain(path.join(dotGit, "config"));
    expect(sandbox.readable).toContain(real(place.folder));
  });

  it("a worktree", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    git(place.folder, "commit", "-q", "--allow-empty", "-m", "one");
    const worktree = path.join(place.home, "wt");
    git(place.folder, "worktree", "add", "-q", worktree);
    const mainDotGit = path.join(real(place.folder), ".git");
    const sandbox = sandboxOf({ ...place, folder: worktree });
    expect(sandbox.writable).toContain(mainDotGit);
    expect(sandbox.pinned).toContain(mainDotGit);
    expect(sandbox.pinned).toContain(path.join(real(worktree), ".git"));
    expect(sandbox.protected).toContain(path.join(mainDotGit, "hooks"));
    expect(sandbox.protected).toContain(path.join(mainDotGit, "config"));
    expect(sandbox.protected).toContain(
      path.join(mainDotGit, "worktrees", "wt", "config.worktree"),
    );
    expect(sandbox.readable).toContain(real(place.folder));
  });

  it("PATH under home, a bin beside a lib", () => {
    const { place } = fixture();
    const version = path.join(place.home, ".nvm", "versions", "node", "v1");
    mkdirSync(path.join(version, "bin"), { recursive: true });
    mkdirSync(path.join(version, "lib"));
    const searchPath = path.join(version, "bin");
    expect(sandboxOf({ ...place, searchPath }).readable).toContain(real(version));
  });

  it("PATH under home, a bin with no lib beside it", () => {
    const { place } = fixture();
    const docker = path.join(place.home, ".docker");
    mkdirSync(path.join(docker, "bin"), { recursive: true });
    writeFileSync(path.join(docker, "config.json"), "{}");
    const { readable } = sandboxOf({ ...place, searchPath: path.join(docker, "bin") });
    expect(readable).toContain(real(path.join(docker, "bin")));
    expect(readable).not.toContain(real(docker));
  });

  it("PATH entry that is home/bin", () => {
    const { place } = fixture();
    mkdirSync(path.join(place.home, "bin"));
    mkdirSync(path.join(place.home, "lib"));
    const { readable } = sandboxOf({ ...place, searchPath: path.join(place.home, "bin") });
    expect(readable).toContain(real(path.join(place.home, "bin")));
    expect(readable).not.toContain(real(place.home));
  });

  it("odd PATH entries", () => {
    const { place } = fixture();
    const before = sandboxOf(place).readable;
    const { readable } = sandboxOf({ ...place, searchPath: ":relative:/nope/missing:" });
    expect(readable).toEqual(before);
    expect(readable).not.toContain(real(place.home));
  });

  it("the fixed tool list", () => {
    const { place } = fixture();
    writeFileSync(path.join(place.home, ".gitconfig"), "");
    mkdirSync(path.join(place.home, ".cargo"));
    writeFileSync(path.join(place.home, ".npmrc"), "");
    mkdirSync(path.join(place.home, ".ssh"));
    const { readable } = sandboxOf(place);
    expect(readable).toContain(real(path.join(place.home, ".gitconfig")));
    expect(readable).toContain(real(path.join(place.home, ".cargo")));
    expect(readable).not.toContain(real(path.join(place.home, ".npmrc")));
    expect(readable).not.toContain(real(path.join(place.home, ".ssh")));
    expect(existsSync(path.join(place.home, ".ssh"))).toBe(true);
  });

  it("a repo at home/.git does not make home readable", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.home);
    const { readable, writable } = sandboxOf(place);
    expect(readable).not.toContain(real(place.home));
    expect(writable).not.toContain(real(place.home));
  });

  it("a separate git dir does not make its parent readable", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    const gitdirs = path.join(place.home, "gitdirs");
    mkdirSync(gitdirs);
    git(place.folder, "init", "-q", `--separate-git-dir=${path.join(gitdirs, "x.git")}`);
    const sandbox = sandboxOf(place);
    expect(sandbox.readable).not.toContain(real(gitdirs));
    expect(sandbox.pinned).toContain(path.join(real(place.folder), ".git"));
  });

  it("GIT_DIR in the environment does not change the answer", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    const other = path.join(real(tempFolder()), "other");
    mkdirSync(other);
    git(other, "init", "-q");
    const expected = sandboxOf(place);
    process.env.GIT_DIR = path.join(other, ".git");
    try {
      expect(sandboxOf(place)).toEqual(expected);
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  describe("with git unavailable", () => {
    function aboveFolder(): { place: SandboxPlace; sandbox: ShellSandbox; dotGit: string } {
      const { place } = fixture();
      repo(place.folder);
      const sub = path.join(place.folder, "a", "b");
      mkdirSync(sub, { recursive: true });
      const hidden = { ...place, folder: sub, gitProgram: "git-does-not-exist" };
      const dotGit = path.join(real(place.folder), ".git");
      return { place: hidden, sandbox: sandboxOf(hidden), dotGit };
    }

    it(
      "a .git two levels above is pinned and its hooks and config protected",
      { timeout: GIT_TIMEOUT },
      () => {
        const { sandbox, dotGit } = aboveFolder();
        expect(sandbox.pinned).toContain(dotGit);
        expect(sandbox.protected).toContain(path.join(dotGit, "hooks"));
        expect(sandbox.protected).toContain(path.join(dotGit, "config"));
      },
    );

    it("writable is what a plain folder gets", { timeout: GIT_TIMEOUT }, () => {
      const { place, sandbox } = aboveFolder();
      expect(sandbox.writable).toEqual([
        real(place.folder),
        "/private/tmp",
        real(place.tempDir),
        ...(place.cacheDir === null ? [] : [path.join(real(place.cacheDir), "agency-sandbox")]),
      ]);
    });

    it("readable has no folder above the chat's folder", { timeout: GIT_TIMEOUT }, () => {
      const { place, sandbox } = aboveFolder();
      const folder = real(place.folder);
      for (const entry of sandbox.readable) {
        expect(folder.startsWith(entry + path.sep)).toBe(false);
      }
    });
  });

  it("a PATH entry in a secrets folder is not readable", () => {
    const { place } = fixture();
    const ssh = path.join(place.home, ".ssh");
    mkdirSync(path.join(ssh, "bin"), { recursive: true });
    mkdirSync(path.join(ssh, "lib"));
    const { readable } = sandboxOf({ ...place, searchPath: path.join(ssh, "bin") });
    expect(readable).not.toContain(real(ssh));
    expect(readable).not.toContain(real(path.join(ssh, "bin")));
  });

  it(
    "a hooksPath symlinked outside the folder is still protected",
    { timeout: GIT_TIMEOUT },
    () => {
      const { place, root } = fixture();
      repo(place.folder);
      const outside = path.join(root, "outside-hooks");
      mkdirSync(outside);
      symlinkSync(outside, path.join(place.folder, "hooks-link"));
      git(place.folder, "config", "core.hooksPath", "hooks-link");
      expect(sandboxOf(place).protected).toContain(path.join(real(place.folder), "hooks-link"));
    },
  );

  it("points pnpm and the module cache at what the sandbox allows", () => {
    const { place } = fixture();
    expect(sandboxOf(place).environment).toEqual({
      pnpm_config_manage_package_manager_versions: "false",
      CLANG_MODULE_CACHE_PATH: path.join(real(place.cacheDir), "agency-sandbox", "ModuleCache"),
    });
    const noCache = sandboxOf({ ...place, cacheDir: null }).environment;
    expect(noCache.CLANG_MODULE_CACHE_PATH).toBe(
      path.join(real(place.tempDir), "agency-sandbox", "ModuleCache"),
    );
  });

  it("has no network and no local ports unless the place asks for them", () => {
    const { place } = fixture();
    expect(sandboxOf(place)).toMatchObject({
      hosts: [],
      localPorts: false,
      certificateService: false,
    });
    const open = sandboxOf({
      ...place,
      hosts: ["registry.npmjs.org"],
      localPorts: true,
      certificateService: true,
    });
    expect(open).toMatchObject({
      hosts: ["registry.npmjs.org"],
      localPorts: true,
      certificateService: true,
    });
  });

  // Without the network a tool reads its global cache, where its packages
  // are. With it, the tool needs a cache it can write.
  it("gives npm, pnpm and pip a cache of their own only with sites", () => {
    const { place } = fixture();
    const cache = path.join(real(place.cacheDir), "agency-sandbox");
    const withSites = sandboxOf({ ...place, hosts: ["registry.npmjs.org"] });
    expect(withSites.environment).toMatchObject({
      npm_config_cache: path.join(cache, "npm"),
      pnpm_config_store_dir: path.join(cache, "pnpm-store"),
      PIP_CACHE_DIR: path.join(cache, "pip"),
    });
    expect(withSites.writable).toContain(cache);
    for (const variable of ["npm_config_cache", "pnpm_config_store_dir", "PIP_CACHE_DIR"]) {
      expect(sandboxOf(place).environment).not.toHaveProperty(variable);
    }
  });

  describe("a minimum age for new package versions", () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const AGE_VARIABLES = [
      "pnpm_config_minimum_release_age",
      "pnpm_config_trust_lockfile",
      "npm_config_before",
      "PIP_UPLOADED_PRIOR_TO",
    ];

    it("tells each package tool the age, in its own form", () => {
      const { place } = fixture();
      const aged = sandboxOf({ ...place, hosts: ["registry.npmjs.org"], packageAgeDays: 7, now });
      expect(aged.packageAgeDays).toBe(7);
      expect(aged.environment).toMatchObject({
        pnpm_config_minimum_release_age: "10080",
        // pnpm checks the lockfile against the age unless told to trust it.
        pnpm_config_trust_lockfile: "true",
        npm_config_before: "2026-12-08T12:00:00.000Z",
        PIP_UPLOADED_PRIOR_TO: "P7D",
      });
    });

    it("has no rule without an age, with an age of 0, or without sites", () => {
      const { place } = fixture();
      const none = [
        sandboxOf({ ...place, hosts: ["registry.npmjs.org"], now }),
        sandboxOf({ ...place, hosts: ["registry.npmjs.org"], packageAgeDays: 0, now }),
        sandboxOf({ ...place, packageAgeDays: 7, now }),
      ];
      for (const sandbox of none) {
        expect(sandbox.packageAgeDays).toBe(0);
        for (const variable of AGE_VARIABLES) {
          expect(sandbox.environment).not.toHaveProperty(variable);
        }
      }
    });

    it("takes whole days, and nothing below 0", () => {
      const { place } = fixture();
      const withAge = (packageAgeDays: number) =>
        sandboxOf({ ...place, hosts: ["registry.npmjs.org"], packageAgeDays, now });
      expect(withAge(3.9).environment.PIP_UPLOADED_PRIOR_TO).toBe("P3D");
      expect(withAge(-2).packageAgeDays).toBe(0);
    });
  });

  // pnpm 12 cannot check a certificate in the sandbox, so it asks the
  // registry over plain http and the sandbox's proxy makes the https
  // request.
  describe("pnpm's registry", () => {
    const registryFile = (place: SandboxPlace & { cacheDir: string }): string =>
      path.join(real(place.cacheDir), "agency-sandbox", "pnpm-userconfig");

    it("is named in a user config file, below the project's own, when the list allows it", () => {
      const { place } = fixture();
      for (const hosts of [["registry.npmjs.org"], ["*.npmjs.org"]]) {
        const sandbox = sandboxOf({ ...place, hosts });
        expect(sandbox.environment).toMatchObject({
          pnpm_config_userconfig: registryFile(place),
          pnpm_config_fetch_retry_mintimeout: "100",
          pnpm_config_fetch_retry_maxtimeout: "1000",
        });
        expect(readFileSync(registryFile(place), "utf8")).toBe(
          "registry=http://registry.npmjs.org/\n",
        );
        // A variable would beat a project's own registry.
        expect(sandbox.environment).not.toHaveProperty("pnpm_config_registry");
      }
    });

    it("is left alone when the list does not allow npm's registry", () => {
      const { place } = fixture();
      for (const hosts of [[], ["example.com"], ["registry.npmjs.org:8443"]]) {
        expect(sandboxOf({ ...place, hosts }).environment).not.toHaveProperty(
          "pnpm_config_userconfig",
        );
      }
      expect(existsSync(registryFile(place))).toBe(false);
    });

    it("keeps the file read-only in every sandbox, with the registry listed or not", () => {
      const { place } = fixture();
      for (const hosts of [[], ["registry.npmjs.org"]]) {
        expect(sandboxOf({ ...place, hosts }).protected).toContain(registryFile(place));
      }
    });

    // Read-only is not enough: a command could move the folder aside and
    // put its own in its place. A pinned folder can't be renamed, and
    // can't be made from inside the sandbox, so it is made here.
    it("pins the folder that holds it, and makes it, in every sandbox", () => {
      const { place } = fixture();
      const cache = path.dirname(registryFile(place));
      expect(existsSync(cache)).toBe(false);
      for (const hosts of [[], ["registry.npmjs.org"]]) {
        expect(sandboxOf({ ...place, hosts }).pinned).toContain(cache);
        expect(existsSync(cache)).toBe(true);
      }
    });

    // A write empties a file before it fills it, and another chat's pnpm
    // may be reading it.
    it("leaves a file that already holds the line alone", () => {
      const { place } = fixture();
      sandboxOf({ ...place, hosts: ["registry.npmjs.org"] });
      const first = statSync(registryFile(place), { bigint: true }).mtimeNs;
      sandboxOf({ ...place, hosts: ["registry.npmjs.org"] });
      expect(statSync(registryFile(place), { bigint: true }).mtimeNs).toBe(first);
      // A file that holds something else is put right.
      writeFileSync(registryFile(place), "registry=http://elsewhere.test/\n");
      sandboxOf({ ...place, hosts: ["registry.npmjs.org"] });
      expect(readFileSync(registryFile(place), "utf8")).toBe(
        "registry=http://registry.npmjs.org/\n",
      );
    });

    // A command that left a link there would have the write land on its target.
    it("does not write through a link left in the file's place", () => {
      const { place, root } = fixture();
      const target = path.join(root, "outside.txt");
      writeFileSync(target, "untouched");
      mkdirSync(path.dirname(registryFile(place)), { recursive: true });
      symlinkSync(target, registryFile(place));
      const sandbox = sandboxOf({ ...place, hosts: ["registry.npmjs.org"] });
      expect(readFileSync(target, "utf8")).toBe("untouched");
      expect(sandbox.environment).not.toHaveProperty("pnpm_config_userconfig");
    });
  });

  it("`shellSandboxHere` passes the network on, and has none when given none", () => {
    const { place } = fixture();
    const folder = real(place.folder);
    // Null where this computer's own home holds the folder, which says
    // nothing of the network: only a sandbox that was built is checked.
    const plain = shellSandboxHere(folder);
    const open = shellSandboxHere(folder, { hosts: ["registry.npmjs.org"], localPorts: true });
    expect(plain === null).toBe(open === null);
    if (plain !== null && open !== null) {
      expect(plain).toMatchObject({ hosts: [], localPorts: false });
      expect(open).toMatchObject({ hosts: ["registry.npmjs.org"], localPorts: true });
      expect(open.environment).toHaveProperty("npm_config_cache");
    }
  });

  it("no cache folder leaves it out of writable", () => {
    const { place } = fixture();
    expect(sandboxOf({ ...place, cacheDir: null }).writable).toHaveLength(3);
  });

  it("protects every file that points git at another config", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    const dotGit = path.join(real(place.folder), ".git");
    const { protected: kept } = sandboxOf(place);
    for (const name of ["commondir", "config.worktree", "modules"]) {
      expect(kept).toContain(path.join(dotGit, name));
    }
  });

  // A path for each worktree made every command slow to start, so the
  // profile's patterns cover the others by name.
  it("lists no path for the other worktrees of a .git", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    git(place.folder, "commit", "-q", "--allow-empty", "-m", "one");
    git(place.folder, "worktree", "add", "-q", path.join(place.home, "wt"));
    git(place.folder, "worktree", "add", "-q", "-b", "other", path.join(place.home, "other"));
    const worktrees = path.join(real(place.folder), ".git", "worktrees");
    const { protected: kept, pinned } = sandboxOf({
      ...place,
      folder: path.join(place.home, "wt"),
    });
    expect(kept.filter((name) => name.startsWith(path.join(worktrees, "other")))).toEqual([]);
    expect(kept).toContain(path.join(worktrees, "wt", "modules"));
    expect(kept).not.toContain(path.join(worktrees, "wt"));
    expect(pinned).toEqual(expect.arrayContaining([worktrees, path.join(worktrees, "wt")]));
  });

  // No pattern matches a git folder with another name.
  it("a repo.git protects its other worktrees whole", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    git(place.folder, "commit", "-q", "--allow-empty", "-m", "one");
    const bare = path.join(place.home, "repo.git");
    git(place.home, "clone", "-q", "--bare", place.folder, bare);
    git(bare, "worktree", "add", "-q", "-b", "wt", path.join(place.home, "wt"));
    git(bare, "worktree", "add", "-q", "-b", "other", path.join(place.home, "other"));
    const worktrees = path.join(real(bare), "worktrees");
    const { protected: kept, pinned } = sandboxOf({
      ...place,
      folder: path.join(place.home, "wt"),
    });
    expect(kept).toContain(path.join(worktrees, "other"));
    expect(kept).toContain(path.join(worktrees, "wt", "commondir"));
    expect(kept).not.toContain(path.join(worktrees, "wt"));
    expect(pinned).toContain(path.join(worktrees, "wt"));
  });

  it("a subfolder of a repo pins its own .git", { timeout: GIT_TIMEOUT }, () => {
    const { place } = fixture();
    repo(place.folder);
    const sub = path.join(place.folder, "sub");
    mkdirSync(sub);
    expect(sandboxOf({ ...place, folder: sub }).pinned).toContain(path.join(real(sub), ".git"));
  });

  it("a hooksPath outside the folder is protected", { timeout: GIT_TIMEOUT }, () => {
    const { place, root } = fixture();
    repo(place.folder);
    const hooks = path.join(root, "T", "hooks");
    git(place.folder, "config", "core.hooksPath", hooks);
    expect(sandboxOf(place).protected).toContain(hooks);
  });

  it("~/.local/bin does not make all of ~/.local readable", () => {
    const { place } = fixture();
    const local = path.join(place.home, ".local");
    mkdirSync(path.join(local, "bin"), { recursive: true });
    mkdirSync(path.join(local, "lib"));
    const { readable } = sandboxOf({ ...place, searchPath: path.join(local, "bin") });
    expect(readable).toContain(real(path.join(local, "bin")));
    expect(readable).not.toContain(real(local));
  });

  it("an agent home outside home is unreadable", () => {
    const { place, root } = fixture();
    const agentHome = path.join(root, "agent");
    mkdirSync(agentHome);
    expect(sandboxOf({ ...place, agentHome }).unreadable).toContain(real(agentHome));
  });

  it("an agent home in a writable folder means no sandbox", () => {
    const { place } = fixture();
    const agentHome = path.join(place.tempDir, "agent");
    mkdirSync(agentHome);
    expect(shellSandboxFor({ ...place, agentHome })).toBeNull();
  });

  it("hides the secrets tools keep in their folders", () => {
    const { place } = fixture();
    expect(sandboxOf(place).hidden).toContain(
      path.join(real(place.home), ".cargo", "credentials.toml"),
    );
  });
});
