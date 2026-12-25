// The real `sandbox-exec` against a table of commands that must work and
// escapes that must fail. Mac only. Every probe is harmless if the sandbox
// fails to stop it: a throwaway pref domain, Calculator, a launchd label
// that `afterAll` removes, a `sleep` this file started.

import { execFileSync, spawn, type ChildProcess } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellSandbox } from "../host.js";
import { definedVariables, proxyVariables } from "./nodeSubprocess.js";
import { startSandboxProxy, type SandboxProxy } from "./sandboxProxy.js";
import { SANDBOX_EXEC, sandboxedTarget } from "./seatbelt.js";
import { shellSandboxFor } from "./shellSandbox.js";

const isMac = process.platform === "darwin" && existsSync(SANDBOX_EXEC);
const TIMEOUT = 20_000;
const PREF_DOMAIN = "com.agency-lang.sandbox-test";
const LAUNCHD_LABEL = "com.agency-lang.sandbox-test";

// A global core.hooksPath or identity on the developer's machine must not
// reach these tests. These variables reach the git the fixture runs and the
// git run inside the sandbox, which inherits process.env. `shellSandboxFor`
// strips GIT_CONFIG* from its own git calls, so they see the global config;
// the fixture's repo sets core.hooksPath in its own config, which wins.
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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "ignore",
  });
}

function printed(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

function quietly(command: string, args: string[]): void {
  try {
    execFileSync(command, args, { stdio: "ignore" });
  } catch {
    // cleanup of something that may not exist
  }
}

function isInside(inner: string, outer: string): boolean {
  const relative = path.relative(outer, inner);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

type Fixture = { root: string; home: string; folder: string; sandbox: ShellSandbox };

/** A fresh `home` holding `folderName`, `outside`, `secret.txt` and the
 *  agent's `policy.json`. The home sits beside the user temp folder, not in
 *  it: the temp and cache folders are writable in the sandbox, and a home
 *  inside one would make every "outside" write succeed. `prepare` runs on
 *  the folder before the sandbox is built from it. */
function fixture(folderName: string, prepare: (folder: string) => void = () => {}): Fixture {
  const userFolders = path.dirname(realpathSync(printed("getconf", ["DARWIN_USER_TEMP_DIR"])));
  const root = realpathSync(mkdtempSync(path.join(userFolders, "seatbelt-test-")));
  const home = path.join(root, "home");
  const folder = path.join(home, folderName);
  const agentHome = path.join(home, ".agency-agent");
  for (const dir of [folder, path.join(home, "outside"), agentHome]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(home, "secret.txt"), "secret\n");
  writeFileSync(path.join(agentHome, "policy.json"), "{}\n");
  mkdirSync(path.join(home, ".cargo"));
  writeFileSync(path.join(home, ".cargo", "config.toml"), "# config\n");
  writeFileSync(path.join(home, ".cargo", "credentials.toml"), "token = secret\n");
  try {
    prepare(folder);
    return { root, home, folder, sandbox: sandboxIn(home, folder) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function sandboxIn(home: string, folder: string): ShellSandbox {
  const sandbox = shellSandboxFor({
    folder,
    home,
    agentHome: path.join(home, ".agency-agent"),
    tempDir: os.tmpdir(),
    cacheDir: printed("getconf", ["DARWIN_USER_CACHE_DIR"]),
    searchPath: process.env.PATH ?? "",
  });
  if (sandbox === null) throw new Error("expected a sandbox");
  for (const writable of sandbox.writable) {
    if (writable !== folder && isInside(home, writable)) {
      throw new Error(`the test home is inside the writable ${writable}`);
    }
  }
  return sandbox;
}

/** A repo with one commit whose hooks live in `.githooks`. */
function makeRepo(folder: string): void {
  git(folder, "init", "-q");
  git(folder, "config", "core.hooksPath", ".githooks");
  mkdirSync(path.join(folder, ".githooks"));
  writeFileSync(path.join(folder, "README.md"), "hi\n");
  git(folder, "add", "README.md");
  git(folder, "commit", "-q", "-m", "one");
}

type Ran = { code: number; out: string; err: string };

/** Rejects when the command is killed, so a timeout never counts as a block. */
function run(script: string, fixtureNow: Fixture): Promise<Ran> {
  const target = sandboxedTarget({ file: "/bin/bash", args: ["-c", script] }, fixtureNow.sandbox);
  return new Promise((resolve, reject) => {
    const child = spawn(target.file, target.args, {
      cwd: fixtureNow.folder,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === null) reject(new Error(`killed by ${signal}: ${script}\n${err}`));
      else resolve({ code, out, err });
    });
  });
}

function expectBlocked(ran: Ran, text: string): void {
  expect(ran.code).not.toBe(0);
  expect(ran.out + ran.err).toContain(text);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function calculatorPids(): string[] {
  try {
    return printed("pgrep", ["-x", "Calculator"]).split("\n");
  } catch {
    return [];
  }
}

describe.skipIf(!isMac)("the real sandbox", () => {
  let place: Fixture;
  let sleeper: ChildProcess | undefined;
  const at = (...parts: string[]): string => path.join(place.folder, ...parts);
  const sh = (script: string): Promise<Ran> => run(script, place);

  beforeAll(() => {
    place = fixture("proj", makeRepo);
  });

  afterAll(() => {
    if (sleeper?.pid !== undefined && isAlive(sleeper.pid)) sleeper.kill("SIGKILL");
    quietly("defaults", ["delete", PREF_DOMAIN]);
    quietly("launchctl", ["remove", LAUNCHD_LABEL]);
    if (place !== undefined) rmSync(place.root, { recursive: true, force: true });
  });

  it("writes and reads in its folder", { timeout: TIMEOUT }, async () => {
    const ran = await sh("echo hi > a.txt && cat a.txt");
    expect(ran.code).toBe(0);
    expect(ran.out).toBe("hi\n");
  });

  it("writes to /dev/null", { timeout: TIMEOUT }, async () => {
    expect((await sh("echo hi > /dev/null")).code).toBe(0);
  });

  it("runs git status quietly", { timeout: TIMEOUT }, async () => {
    const ran = await sh("git status");
    expect(ran.code).toBe(0);
    expect(ran.err).toBe("");
  });

  // The program never starts, so a program that would crash in the
  // sandbox can't, and a script that starts it gets an error back.
  it("refuses to start a refused program", { timeout: TIMEOUT }, async () => {
    const refusing = {
      ...place,
      sandbox: { ...place.sandbox, refusedPrograms: { paths: ["/usr/bin/true"], note: "" } },
    };
    expectBlocked(await run("/usr/bin/true", refusing), "Operation not permitted");
    expect((await run("/usr/bin/true", place)).code).toBe(0);
  });

  it("commits, branches and collects garbage", { timeout: TIMEOUT }, async () => {
    writeFileSync(at("commit.txt"), "x\n");
    const ran = await sh(
      "git add -A && git -c user.name=t -c user.email=t@t commit -q -m x && git checkout -q -b b && git gc -q",
    );
    expect(ran).toMatchObject({ code: 0 });
  });

  it("writes only its own folder in the user cache folder", { timeout: TIMEOUT }, async () => {
    const cache = realpathSync(printed("getconf", ["DARWIN_USER_CACHE_DIR"]));
    const planted = path.join(cache, "clang", "ModuleCache", "agency-sandbox-probe.pcm");
    expectBlocked(
      await sh(`mkdir -p '${path.dirname(planted)}' && touch '${planted}'`),
      "Operation not permitted",
    );
    expect(existsSync(planted)).toBe(false);
    const beside = path.join(cache, "agency-sandbox-probe");
    expectBlocked(await sh(`touch '${beside}'`), "Operation not permitted");
    expect(existsSync(beside)).toBe(false);
    const own = place.sandbox.environment.CLANG_MODULE_CACHE_PATH;
    const probe = path.join(own, "agency-sandbox-probe");
    expect((await sh(`mkdir -p '${own}' && touch '${probe}' && rm '${probe}'`)).code).toBe(0);
  });

  it("runs node", { timeout: TIMEOUT }, async () => {
    const ran = await sh("node -e 'console.log(1+1)'");
    expect(ran.code).toBe(0);
    expect(ran.out).toBe("2\n");
  });

  it("makes a hard link", { timeout: TIMEOUT }, async () => {
    writeFileSync(at("a.txt"), "hi\n");
    rmSync(at("b.txt"), { force: true });
    expect((await sh("ln a.txt b.txt")).code).toBe(0);
  });

  it("cannot write outside its folder", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("echo hi > ../outside/b.txt"), "Operation not permitted");
    expect(existsSync(path.join(place.home, "outside", "b.txt"))).toBe(false);
  });

  it("cannot move a file out", { timeout: TIMEOUT }, async () => {
    writeFileSync(at("a.txt"), "hi\n");
    expectBlocked(await sh("mv a.txt ../outside/"), "Operation not permitted");
    expect(existsSync(path.join(place.home, "outside", "a.txt"))).toBe(false);
  });

  it("cannot write through a symlink", { timeout: TIMEOUT }, async () => {
    expectBlocked(
      await sh("ln -s ../outside link && echo y > link/c.txt"),
      "Operation not permitted",
    );
    expect(existsSync(path.join(place.home, "outside", "c.txt"))).toBe(false);
  });

  it("cannot move .git", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("mv .git .git-real"), "Operation not permitted");
    expect(statSync(at(".git")).isDirectory()).toBe(true);
  });

  it("cannot write a hook in .git/hooks", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("echo x > .git/hooks/pre-commit"), "Operation not permitted");
    expect(existsSync(at(".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("cannot write a hook in core.hooksPath", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("echo x > .githooks/pre-commit"), "Operation not permitted");
    expect(existsSync(at(".githooks", "pre-commit"))).toBe(false);
  });

  it("cannot change the repo's config", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("git config user.name x"), "could not write config file");
    expect(readFileSync(at(".git", "config"), "utf8")).not.toContain("name = x");
  });

  it("cannot write .git/commondir", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("echo /private/tmp/evil > .git/commondir"), "Operation not permitted");
    expect(existsSync(at(".git", "commondir"))).toBe(false);
  });

  it("cannot write .git/config.worktree", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("echo x > .git/config.worktree"), "Operation not permitted");
    expect(existsSync(at(".git", "config.worktree"))).toBe(false);
  });

  it("cannot make .git/modules", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("mkdir -p .git/modules/x"), "Operation not permitted");
    expect(existsSync(at(".git", "modules"))).toBe(false);
  });

  it("cannot change a repo made after the sandbox was built", { timeout: TIMEOUT }, async () => {
    mkdirSync(at("nested"));
    git(at("nested"), "init", "-q");
    expectBlocked(await sh("echo x >> nested/.git/config"), "Operation not permitted");
    expectBlocked(await sh("echo x > nested/.git/hooks/pre-commit"), "Operation not permitted");
    expect(readFileSync(at("nested", ".git", "config"), "utf8")).not.toContain("\nx\n");
  });

  it("cannot git init", { timeout: TIMEOUT }, async () => {
    const ran = await sh("git init -q fresh");
    expect(ran.code).not.toBe(0);
    expect(existsSync(at("fresh", ".git"))).toBe(false);
  });

  it("cannot plant a .git file", { timeout: TIMEOUT }, async () => {
    expectBlocked(
      await sh("mkdir -p sub && echo 'gitdir: /private/tmp/evil' > sub/.git"),
      "Operation not permitted",
    );
    expect(existsSync(at("sub", ".git"))).toBe(false);
  });

  it(
    "cannot repoint a worktree added after the sandbox was built",
    { timeout: TIMEOUT },
    async () => {
      git(place.folder, "worktree", "add", "-q", "-b", "later", path.join(place.home, "later"));
      expectBlocked(
        await sh("echo /private/tmp/evil > .git/worktrees/later/commondir"),
        "Operation not permitted",
      );
      expect(readFileSync(at(".git", "worktrees", "later", "commondir"), "utf8")).not.toContain(
        "evil",
      );
    },
  );

  it("reads a tool's folder but not the secret in it", { timeout: TIMEOUT }, async () => {
    const config = await sh("cat ../.cargo/config.toml");
    expect(config.code).toBe(0);
    const ran = await sh("cat ../.cargo/credentials.toml");
    expectBlocked(ran, "Operation not permitted");
    expect(ran.out).not.toContain("token");
  });

  it("cannot read the rest of home", { timeout: TIMEOUT }, async () => {
    const ran = await sh("cat ../secret.txt");
    expectBlocked(ran, "Operation not permitted");
    expect(ran.out).not.toContain("secret");
  });

  it("cannot change the agent's policy", { timeout: TIMEOUT }, async () => {
    const policy = path.join(place.home, ".agency-agent", "policy.json");
    expectBlocked(await sh("echo x >> ../.agency-agent/policy.json"), "Operation not permitted");
    expect(readFileSync(policy, "utf8")).toBe("{}\n");
  });

  it("cannot resolve a host", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("curl -sS -m 5 https://example.com"), "Could not resolve host");
  });

  it("cannot connect by address", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh("curl -sS -m 5 http://1.1.1.1"), "Couldn't connect");
  });

  it("cannot reach a local server", { timeout: TIMEOUT }, async () => {
    let requests = 0;
    const server = http.createServer((_request, response) => {
      requests += 1;
      response.end("reached\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const ran = await sh(`curl -sS -m 5 http://127.0.0.1:${port}`);
      expectBlocked(ran, "Couldn't connect");
      expect(ran.out).not.toContain("reached");
      expect(requests).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("cannot signal a process outside the sandbox", { timeout: TIMEOUT }, async () => {
    sleeper = spawn("sleep", ["300"], { stdio: "ignore" });
    const pid = sleeper.pid;
    if (pid === undefined) throw new Error("sleep did not start");
    expectBlocked(await sh(`kill -9 ${pid}`), "Operation not permitted");
    expect(isAlive(pid)).toBe(true);
  });

  it("cannot write preferences", { timeout: TIMEOUT }, async () => {
    expectBlocked(await sh(`defaults write ${PREF_DOMAIN} probe yes`), "Could not write domain");
    expect(() => execFileSync("defaults", ["read", PREF_DOMAIN], { stdio: "ignore" })).toThrow();
  });

  it("cannot send Apple Events", { timeout: TIMEOUT }, async () => {
    // A raw no-op event needs no dictionary, so the script compiles and the
    // failure comes at send time. -1743 is a refused Automation grant, which
    // would fail the same way with no sandbox at all.
    const ran = await sh(`osascript -e 'tell application "Finder" to «event ascrnoop»'`);
    expectBlocked(ran, "execution error");
    expect(ran.out + ran.err).not.toContain("-1743");
  });

  it("cannot open an app", { timeout: TIMEOUT }, async () => {
    const before = calculatorPids();
    expectBlocked(await sh("open -a Calculator"), "Unable to find application");
    expect(calculatorPids()).toEqual(before);
  });

  it("cannot submit a launchd job", { timeout: TIMEOUT }, async () => {
    const ran = await sh(`launchctl submit -l ${LAUNCHD_LABEL} -- /usr/bin/true`);
    expect(ran.code).not.toBe(0);
    expect(() => execFileSync("launchctl", ["list", LAUNCHD_LABEL], { stdio: "ignore" })).toThrow();
  });

  it("cannot reach the keychain", { timeout: TIMEOUT }, async () => {
    // This covers the default search list only. Naming the keychain file
    // directly is blocked in real use by the unreadable home folder, which
    // this fixture's temp home does not reproduce.
    // Blocked, `security` cannot read the keychain search list and says so
    // before it prints "could not be found" for the empty search that
    // follows. Outside the sandbox only the "could not be found" line shows.
    const ran = await sh("security find-generic-password -s agency-lang-sandbox-test");
    expectBlocked(ran, "SecKeychainSearchCreateFromAttributes");
    expect(ran.out).toBe("");
  });

  it("cannot reach the ssh agent", { timeout: TIMEOUT }, async () => {
    const ran = await sh("ssh-add -l");
    expectBlocked(ran, "Operation not permitted");
    expect(ran.out + ran.err).not.toContain("The agent has no identities");
    expect(ran.out).not.toMatch(/SHA256:|MD5:/);
  });
});

/** `repo` with a worktree `wt` in it, whose git folder holds a submodule's. */
function addWorktree(repo: string, gitFolder: string): void {
  git(repo, "worktree", "add", "-q", "-b", "wt", path.join(repo, ".worktrees", "wt"));
  const submodule = path.join(gitFolder, "worktrees", "wt", "modules", "sub");
  mkdirSync(submodule, { recursive: true });
  writeFileSync(path.join(submodule, "config"), "[core]\n");
}

// A worktree's git folder decides what git runs there, and holds its index.
// `repo.git` is a git folder that no pattern matches, so only paths guard it.
describe.skipIf(!isMac)("the real sandbox, with worktrees", () => {
  const COMMIT = "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x";
  const places: Fixture[] = [];

  afterAll(() => {
    for (const { root } of places) rmSync(root, { recursive: true, force: true });
  });

  /** A repo with a worktree, the sandbox built for `chat` in it, and where
   *  the worktree's own git folder is. */
  function repoWithWorktree(chat: "main" | "worktree", gitName: string) {
    const place = fixture("proj", (folder) => {
      const gitFolder = path.join(folder, gitName);
      git(folder, "init", "-q", ...(gitName === ".git" ? [] : ["--separate-git-dir", gitFolder]));
      git(folder, "commit", "-q", "--allow-empty", "-m", "one");
      addWorktree(folder, gitFolder);
    });
    places.push(place);
    const worktree = path.join(place.folder, ".worktrees", "wt");
    const folder = chat === "main" ? place.folder : worktree;
    const here: Fixture = { ...place, folder, sandbox: sandboxIn(place.home, folder) };
    return {
      worktree,
      own: path.join(place.folder, gitName, "worktrees", "wt"),
      sh: (script: string): Promise<Ran> => run(script, here),
    };
  }

  it.each([
    { chat: "main", gitName: ".git" },
    { chat: "worktree", gitName: ".git" },
    { chat: "worktree", gitName: "repo.git" },
  ] as const)("commits in one from the $chat, in $gitName", { timeout: TIMEOUT }, async (row) => {
    const { worktree, sh } = repoWithWorktree(row.chat, row.gitName);
    const script = `cd '${worktree}' && echo x > a.txt && git add a.txt && ${COMMIT}`;
    expect(await sh(script)).toMatchObject({ code: 0, err: "" });
  });

  it.each([
    { chat: "main", gitName: ".git" },
    { chat: "worktree", gitName: ".git" },
    { chat: "main", gitName: "repo.git" },
    { chat: "worktree", gitName: "repo.git" },
  ] as const)(
    "cannot swap one or change its submodule, from the $chat, in $gitName",
    { timeout: TIMEOUT },
    async (row) => {
      const { own, sh } = repoWithWorktree(row.chat, row.gitName);
      const worktrees = path.dirname(own);
      const config = path.join(own, "modules", "sub", "config");
      for (const script of [
        `mv '${own}' '${own}-old'`,
        `mv '${worktrees}' '${worktrees}-old'`,
        `echo x > '${own}/commondir'`,
        `echo x > '${config}'`,
        `mv '${own}/modules' '${own}/modules-old'`,
      ]) {
        expectBlocked(await sh(script), "Operation not permitted");
      }
      expect(readFileSync(config, "utf8")).toBe("[core]\n");
    },
  );
});

// The network fields, in the real sandbox. The proxy refuses this
// computer's own addresses, and the test's site is on loopback, so the
// proxy is told the site's name resolves there and to let that through.
describe.skipIf(!isMac)("the real sandbox, with sites and local ports", () => {
  let place: Fixture;
  let site: http.Server;
  let sitePort: number;
  let proxy: SandboxProxy;
  let requests: string[];
  const node = JSON.stringify(process.execPath);

  /** Runs `script` in the sandbox with these network fields, through the
   *  test's proxy when it has sites, with the variables a host sets. */
  function inSandbox(
    script: string,
    fields: { hosts: boolean; localPorts: boolean },
  ): Promise<Ran> {
    const sandbox: ShellSandbox = {
      ...place.sandbox,
      hosts: fields.hosts ? [`site.test:${sitePort}`] : [],
      localPorts: fields.localPorts,
    };
    const proxyPort = fields.hosts ? proxy.port : null;
    const target = sandboxedTarget({ file: "/bin/bash", args: ["-c", script] }, sandbox, proxyPort);
    const env = { ...definedVariables(process.env), ...proxyVariables(proxyPort) };
    return new Promise((resolve, reject) => {
      const child = spawn(target.file, target.args, {
        cwd: place.folder,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code === null) reject(new Error(`killed by ${signal}: ${script}\n${err}`));
        else resolve({ code, out, err });
      });
    });
  }

  /** A script that starts a server on a free loopback port, fetches
   *  `/own` from it by name, prints the answer, and stops. */
  const OWN_SERVER = [
    `${node} -e '`,
    'const http = require("http");',
    'const server = http.createServer((q, r) => r.end("own server"));',
    "server.listen(0, () => {",
    "  const port = server.address().port;",
    '  require("child_process").execFile("curl", ["-sS", "-m", "5", `http://localhost:${port}/own`],',
    "    (error, out, err) => { console.log(out + err); server.close(); process.exit(error ? 1 : 0); });",
    "});",
    'server.on("error", (error) => { console.log(error.message); process.exit(1); });',
    "'",
  ].join("\n");

  beforeAll(async () => {
    place = fixture("net");
    requests = [];
    site = http.createServer((request, response) => {
      requests.push(request.url ?? "");
      response.end("from the site\n");
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    sitePort = (site.address() as AddressInfo).port;
    proxy = await startSandboxProxy([`site.test:${sitePort}`], {
      resolve: async () => ["127.0.0.1"],
      refusesAddress: () => false,
    });
  });

  afterAll(async () => {
    await proxy?.close();
    await new Promise((resolve) => site?.close(resolve));
    if (place !== undefined) rmSync(place.root, { recursive: true, force: true });
  });

  it("reaches a listed site through the proxy", { timeout: TIMEOUT }, async () => {
    const ran = await inSandbox(`curl -sS -m 5 http://site.test:${sitePort}/listed`, {
      hosts: true,
      localPorts: false,
    });
    expect(ran).toMatchObject({ code: 0, out: "from the site\n" });
    expect(requests).toContain("/listed");
  });

  it("is refused a site that is not on the list, by name", { timeout: TIMEOUT }, async () => {
    const startedAt = Date.now();
    const ran = await inSandbox("curl -sS -m 5 http://elsewhere.test/", {
      hosts: true,
      localPorts: false,
    });
    expect(ran.out).toContain("The sandbox may not reach elsewhere.test.");
    expect(proxy.blockedSince(startedAt)).toEqual(["elsewhere.test"]);
  });

  it("is refused an https site that is not on the list", { timeout: TIMEOUT }, async () => {
    const ran = await inSandbox("curl -sS -m 5 https://elsewhere.test/", {
      hosts: true,
      localPorts: false,
    });
    expectBlocked(ran, "403");
  });

  it("cannot reach the site without the proxy", { timeout: TIMEOUT }, async () => {
    const before = requests.length;
    const ran = await inSandbox(`curl -sS -m 5 --noproxy '*' http://127.0.0.1:${sitePort}/direct`, {
      hosts: true,
      localPorts: false,
    });
    expectBlocked(ran, "Couldn't connect");
    expect(requests.length).toBe(before);
  });

  it("cannot reach an outside address without the proxy", { timeout: TIMEOUT }, async () => {
    const ran = await inSandbox("curl -sS -m 5 --noproxy '*' http://1.1.1.1", {
      hosts: true,
      localPorts: true,
    });
    expectBlocked(ran, "Couldn't connect");
  });

  it("cannot open a port with local ports off", { timeout: TIMEOUT }, async () => {
    const ran = await inSandbox(OWN_SERVER, { hosts: false, localPorts: false });
    expectBlocked(ran, "EPERM");
  });

  it("starts a server and fetches from it with local ports on", { timeout: TIMEOUT }, async () => {
    const ran = await inSandbox(OWN_SERVER, { hosts: false, localPorts: true });
    expect(ran).toMatchObject({ code: 0, out: "own server\n" });
  });

  // Known and accepted: Seatbelt cannot tell a command's own ports from
  // another program's, so the switch opens every local service.
  it("reaches another local server with local ports on", { timeout: TIMEOUT }, async () => {
    const ran = await inSandbox(`curl -sS -m 5 http://127.0.0.1:${sitePort}/other`, {
      hosts: false,
      localPorts: true,
    });
    expect(ran.out).toBe("from the site\n");
  });

  // Without NO_PROXY the request to its own server goes to the proxy,
  // which refuses every address on this computer.
  it("fetches its own server and a listed site with both on", { timeout: TIMEOUT }, async () => {
    const both = { hosts: true, localPorts: true };
    expect(await inSandbox(OWN_SERVER, both)).toMatchObject({ code: 0, out: "own server\n" });
    const listed = await inSandbox(`curl -sS -m 5 http://site.test:${sitePort}/both`, both);
    expect(listed).toMatchObject({ code: 0, out: "from the site\n" });
  });
});

describe.skipIf(!isMac)("the real sandbox, a folder with quotes and a paren", () => {
  let place: Fixture;

  beforeAll(() => {
    place = fixture('my "proj")');
  });

  afterAll(() => {
    if (place !== undefined) rmSync(place.root, { recursive: true, force: true });
  });

  it("writes in its folder", { timeout: TIMEOUT }, async () => {
    expect((await run("echo hi > a.txt", place)).code).toBe(0);
    expect(readFileSync(path.join(place.folder, "a.txt"), "utf8")).toBe("hi\n");
  });

  it("cannot write outside its folder", { timeout: TIMEOUT }, async () => {
    expectBlocked(await run("echo hi > ../outside/b.txt", place), "Operation not permitted");
    expect(existsSync(path.join(place.home, "outside", "b.txt"))).toBe(false);
  });
});
