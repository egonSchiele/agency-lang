import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shellSandboxFor, type SandboxPlace } from "./shellSandbox.js";

// A global core.hooksPath or identity on the developer's machine must not
// reach these tests, neither through the git commands they run nor through
// the ones the implementation runs. Both read process.env.
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const [name, value] of Object.entries(GIT_ENV)) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
});
afterAll(() => {
  for (const name of Object.keys(GIT_ENV)) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

const GIT_TIMEOUT = 15_000;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "ignore",
  });
}

function real(target: string): string {
  return realpathSync(target);
}

function tempFolder(): string {
  return mkdtempSync(path.join(os.tmpdir(), "shell-sandbox-"));
}

type Fixture = { root: string; place: SandboxPlace };

/** A fresh `root` holding `home/proj`, a temp folder and a cache folder. */
function fixture(overrides: Partial<SandboxPlace> = {}): Fixture {
  const root = real(tempFolder());
  const home = path.join(root, "home");
  const folder = path.join(root, "home", "proj");
  const tempDir = path.join(root, "T");
  const cacheDir = path.join(root, "C");
  for (const dir of [folder, tempDir, cacheDir, path.join(home, ".agency-agent")]) {
    mkdirSync(dir, { recursive: true });
  }
  const place: SandboxPlace = {
    folder,
    home,
    agentHome: path.join(home, ".agency-agent"),
    tempDir,
    cacheDir,
    searchPath: "",
    ...overrides,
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
      real(place.cacheDir),
    ]);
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
});
