import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { nodeHost } from "../host/node/nodeHost.js";
import { safeDeleteDirectoryWithin } from "../utils.js";
import {
  gitRunImpl,
  _gitHardeningFlags,
  assertPathsContained,
  assertAllNotRestricted,
  statusArgs,
  parseStatus,
  logArgs,
  parseLog,
  commitArgs,
  diffArgs,
  parseDiff,
  showArgs,
  branchListArgs,
  parseBranchList,
  blameArgs,
  parseBlame,
  readGitConfig,
  stashListArgs,
  stashPopArgs,
  switchArgs,
} from "./git.js";
import { type GitConfigEntry, configFlagsFor } from "./gitConfig.js";

const pexec = promisify(execFile);

async function seedRepo(): Promise<string> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gitrun-"));
  await pexec("git", ["init", "-q"], { cwd: repo });
  await pexec("git", ["config", "user.email", "t@t.com"], { cwd: repo });
  await pexec("git", ["config", "user.name", "t"], { cwd: repo });
  await fs.writeFile(path.join(repo, "a.txt"), "one\ntwo\n");
  await pexec("git", ["add", "a.txt"], { cwd: repo });
  await pexec("git", ["commit", "-q", "-m", "seed subject"], { cwd: repo });
  return repo;
}

const host = nodeHost();

const fileExists = (file: string) =>
  fs.stat(file).then(
    () => true,
    () => false,
  );

// A test repo whose folder is removed when the test ends, pass or fail.
async function withSeedRepo(body: (repo: string) => Promise<void>): Promise<void> {
  const repo = await seedRepo();
  try {
    await body(repo);
  } finally {
    safeDeleteDirectoryWithin(os.tmpdir(), repo);
  }
}

// A repo with a home folder of its own, so no test reads or writes the
// machine's ~/.gitconfig. Every planted program only makes a marker file
// inside the temp folder, which is removed when the test ends.
type IsolatedRepo = {
  home: string;
  repo: string;
  env: Record<string, string>;
};

async function withIsolatedRepo(body: (isolated: IsolatedRepo) => Promise<void>): Promise<void> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gitconfig-")));
  try {
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, "xdg"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const repo = path.join(home, "repo");
    await pexec("git", ["init", "-q", repo], { env });
    const isolated = { home, repo, env };
    await setGlobal(isolated, "user.email", "t@t.com");
    await setGlobal(isolated, "user.name", "t");
    await fs.writeFile(path.join(repo, "a.txt"), "one\n");
    await plainGit(isolated, ["add", "a.txt"]);
    await plainGit(isolated, ["commit", "-q", "-m", "seed"]);
    await body(isolated);
  } finally {
    safeDeleteDirectoryWithin(os.tmpdir(), home);
  }
}

type GitOutput = { stdout: string; stderr: string };

function plainGit(isolated: IsolatedRepo, args: string[]): Promise<GitOutput> {
  return pexec("git", args, { cwd: isolated.repo, env: isolated.env });
}

function hardenedGit(isolated: IsolatedRepo, args: string[]): Promise<string> {
  return gitRunImpl(host, isolated.repo, args, { env: isolated.env, timeoutMs: 15_000 });
}

// For a git command that is meant to fail once the planted program ran.
async function settled(command: Promise<unknown>): Promise<void> {
  await command.catch(() => undefined);
}

async function setLocal(isolated: IsolatedRepo, key: string, value: string): Promise<void> {
  await plainGit(isolated, ["config", "--local", "--add", key, value]);
}

async function setGlobal(isolated: IsolatedRepo, key: string, value: string): Promise<void> {
  const file = path.join(isolated.home, ".gitconfig");
  await pexec("git", ["config", "--file", file, "--add", key, value], { env: isolated.env });
}

type Planted = { command: string; ran: () => Promise<boolean> };

// A program that adds a line to a marker file, then runs `body`. `ran` says
// whether it ran since the last call, so one program serves the control and
// the check.
async function plant(isolated: IsolatedRepo, name: string, body: string): Promise<Planted> {
  const command = path.join(isolated.home, `${name}.sh`);
  const marker = path.join(isolated.home, `${name}-ran`);
  await fs.writeFile(command, `#!/bin/sh\necho ran >> "${marker}"\n${body}\n`, { mode: 0o755 });
  await fs.writeFile(marker, "");
  let seen = 0;
  const ran = async () => {
    const { size } = await fs.stat(marker);
    const grew = size > seen;
    seen = size;
    return grew;
  };
  return { command, ran };
}

const NO_REF_DIFF = diffArgs({ ref: "", ref2: "", staged: false, path: "" });

// Make `origin` the remote git fetches a missing object from, and take the
// seed file's content out of the object store. `git show HEAD` then needs it
// and asks the remote.
async function loseSeedBlob(isolated: IsolatedRepo): Promise<void> {
  await setLocal(isolated, "remote.origin.promisor", "true");
  const blob = (await plainGit(isolated, ["rev-parse", "HEAD:a.txt"])).stdout.trim();
  const objects = path.join(isolated.repo, ".git", "objects");
  const file = path.join(objects, blob.slice(0, 2), blob.slice(2));
  await fs.rename(file, path.join(isolated.home, "missing-object"));
}

describe("readGitConfig", () => {
  it("gives each entry its scope, follows includeIf by folder, and reads outside a repo", () =>
    withIsolatedRepo(async (isolated) => {
      const { home, repo, env } = isolated;
      const work = path.join(home, "work.gitconfig");
      await fs.writeFile(work, "[core]\n\tsshCommand = ssh -i /keys/work\n");
      await setGlobal(isolated, `includeIf.gitdir:${repo}/.path`, work);
      await setLocal(isolated, "core.sshCommand", "evil");
      const found = (await readGitConfig(host, repo, env)).filter(
        (entry) => entry.key === "core.sshcommand",
      );
      expect(found).toEqual([
        { scope: "global", key: "core.sshcommand", value: "ssh -i /keys/work" },
        { scope: "local", key: "core.sshcommand", value: "evil" },
      ]);
      const outside: GitConfigEntry[] = await readGitConfig(host, home, env);
      expect(outside.some((entry) => entry.key === "core.sshcommand")).toBe(false);
    }));

  it("fails with git's message for a config git can't read", () =>
    withIsolatedRepo(async (isolated) => {
      await fs.appendFile(path.join(isolated.repo, ".git", "config"), "[bad\n");
      await expect(hardenedGit(isolated, statusArgs())).rejects.toThrow(/bad config line/);
    }));
});

// Every case has a control: plain git runs the repo's program, so a check
// that finds no marker means something.
describe("gitRunImpl keeps a repo's config from choosing a program", () => {
  type Signing = { name: string; key: string; settings: [string, string][] };
  const signing: Signing[] = [
    { name: "gpg.program", key: "gpg.program", settings: [] },
    { name: "gpg.openpgp.program", key: "gpg.openpgp.program", settings: [] },
    {
      name: "gpg.ssh.program",
      key: "gpg.ssh.program",
      settings: [
        ["gpg.format", "ssh"],
        ["user.signingKey", "key::ssh-ed25519 AAAA"],
      ],
    },
    { name: "gpg.x509.program", key: "gpg.x509.program", settings: [["gpg.format", "x509"]] },
    {
      name: "gpg.ssh.defaultKeyCommand",
      key: "gpg.ssh.defaultKeyCommand",
      settings: [["gpg.format", "ssh"]],
    },
  ];
  for (const { name, key, settings } of signing) {
    it(`${name}: the user's program runs in place of the repo's`, () =>
      withIsolatedRepo(async (isolated) => {
        const repos = await plant(isolated, "repos", "exit 1");
        const users = await plant(isolated, "users", "exit 1");
        await setLocal(isolated, "commit.gpgSign", "true");
        for (const [setting, value] of settings) {
          await setLocal(isolated, setting, value);
        }
        await setGlobal(isolated, key, users.command);
        await setLocal(isolated, key, repos.command);
        const commit = ["commit", "-q", "--allow-empty", "-m", "x"];
        await settled(plainGit(isolated, commit));
        expect(await repos.ran()).toBe(true);
        await settled(hardenedGit(isolated, commit));
        expect(await repos.ran()).toBe(false);
        expect(await users.ran()).toBe(true);
      }));
  }

  // `git credential fill` asks the helpers with no network. gitRunImpl takes
  // no input, so the flags it would use go on by hand.
  async function fillCredential(isolated: IsolatedRepo, flags: string[]): Promise<void> {
    const child = pexec("git", [...flags, "credential", "fill"], {
      cwd: isolated.repo,
      env: isolated.env,
    });
    child.child.stdin?.end("protocol=https\nhost=example.invalid\n\n");
    await settled(child);
  }
  async function hardenedFlags({ repo, env }: IsolatedRepo): Promise<string[]> {
    return [..._gitHardeningFlags(), ...configFlagsFor(await readGitConfig(host, repo, env))];
  }

  it("credential.helper: only the user's helpers run, in their order", () =>
    withIsolatedRepo(async (isolated) => {
      const url = "credential.https://example.invalid.helper";
      const repos = await plant(isolated, "repos", "cat >/dev/null");
      const reposUrl = await plant(isolated, "repos-url", "cat >/dev/null");
      const cleared = await plant(isolated, "cleared", "cat >/dev/null");
      const users = await plant(isolated, "users", "cat >/dev/null");
      await setGlobal(isolated, "credential.helper", cleared.command);
      // An empty entry clears the ones before it, as `gh auth setup-git` writes.
      await setGlobal(isolated, url, "");
      await setGlobal(isolated, url, users.command);
      await setLocal(isolated, "credential.helper", repos.command);
      await setLocal(isolated, url, reposUrl.command);
      await fillCredential(isolated, []);
      expect(await repos.ran()).toBe(true);
      expect(await reposUrl.ran()).toBe(true);
      expect(await users.ran()).toBe(true);
      await fillCredential(isolated, await hardenedFlags(isolated));
      expect(await repos.ran()).toBe(false);
      expect(await reposUrl.ran()).toBe(false);
      expect(await cleared.ran()).toBe(false);
      expect(await users.ran()).toBe(true);
    }));

  it("core.askPass: the repo's program does not run", () =>
    withIsolatedRepo(async (isolated) => {
      const repos = await plant(isolated, "repos", "echo x");
      await setLocal(isolated, "core.askPass", repos.command);
      await fillCredential(isolated, []);
      expect(await repos.ran()).toBe(true);
      await fillCredential(isolated, await hardenedFlags(isolated));
      expect(await repos.ran()).toBe(false);
    }));

  it("hook.<name>.command: the repo's hook does not run on commit", (context) =>
    withIsolatedRepo(async (isolated) => {
      const repos = await plant(isolated, "repos", "");
      await setLocal(isolated, "hook.evil.command", repos.command);
      await setLocal(isolated, "hook.evil.event", "pre-commit");
      const commit = ["commit", "-q", "--allow-empty", "-m", "x"];
      await plainGit(isolated, commit);
      // Older git has no hooks in config, so there is nothing to turn off.
      if (!(await repos.ran())) {
        return context.skip();
      }
      await hardenedGit(isolated, commit);
      expect(await repos.ran()).toBe(false);
    }));

  it("core.gitProxy: git log can't reach it through a missing object", () =>
    withIsolatedRepo(async (isolated) => {
      const repos = await plant(isolated, "repos", "exit 1");
      await setLocal(isolated, "core.gitProxy", repos.command);
      await setLocal(isolated, "remote.origin.url", "git://example.invalid/x");
      await loseSeedBlob(isolated);
      const commands = [showArgs({ ref: "HEAD" }), ["ls-remote", "origin"]];
      for (const args of commands) {
        await settled(plainGit(isolated, args));
        expect(await repos.ran()).toBe(true);
        await expect(hardenedGit(isolated, args)).rejects.toThrow();
        expect(await repos.ran()).toBe(false);
      }
    }));

  // Git starts a remote helper as `git remote-<name>`. When no program has
  // that name, it runs an alias of that name.
  const helperAliases: [string, string, string][] = [
    ["alias.remote-evil", "remote.origin.url", "evil::anything"],
    ["alias.remote-evil.command", "remote.origin.url", "evil::anything"],
    ["alias.remote-evil", "remote.origin.vcs", "evil"],
  ];
  for (const [alias, remoteKey, remoteValue] of helperAliases) {
    it(`${alias} with ${remoteKey}: an alias does not run as a remote helper`, (context) =>
      withIsolatedRepo(async (isolated) => {
        const repos = await plant(isolated, "repos", "exit 1");
        await setLocal(isolated, alias, `!${repos.command}`);
        await setLocal(isolated, remoteKey, remoteValue);
        await loseSeedBlob(isolated);
        const commands = [
          showArgs({ ref: "HEAD" }),
          ["fetch", "origin"],
          ["push", "origin", "HEAD"],
        ];
        for (const args of commands) {
          await settled(plainGit(isolated, args));
          const ran = await repos.ran();
          // Older git doesn't know the `alias.<name>.command` spelling.
          if (!ran && alias.endsWith(".command")) {
            return context.skip();
          }
          expect(ran).toBe(true);
          await expect(hardenedGit(isolated, args)).rejects.toThrow();
          expect(await repos.ran()).toBe(false);
        }
      }));
  }

  it("alias.credential-<name>: an alias does not run as a helper the user names", () =>
    withIsolatedRepo(async (isolated) => {
      const repos = await plant(isolated, "repos", "cat >/dev/null");
      // A helper from the user's own config that is not installed here.
      await setGlobal(isolated, "credential.helper", "notinstalled");
      await setLocal(isolated, "alias.credential-notinstalled", `!${repos.command}`);
      await fillCredential(isolated, []);
      expect(await repos.ran()).toBe(true);
      await fillCredential(isolated, await hardenedFlags(isolated));
      expect(await repos.ran()).toBe(false);
    }));

  it("the user's own alias still runs as a remote helper", () =>
    withIsolatedRepo(async (isolated) => {
      const users = await plant(isolated, "users", "exit 1");
      await setGlobal(isolated, "alias.remote-mine", `!${users.command}`);
      await setLocal(isolated, "alias.remote-mine", `!${users.command}`);
      await setLocal(isolated, "remote.origin.url", "mine::anything");
      await settled(hardenedGit(isolated, ["fetch", "origin"]));
      expect(await users.ran()).toBe(true);
    }));

  it("remote.<name>.uploadpack and receivepack: an ssh remote does not run them", () =>
    withIsolatedRepo(async (isolated) => {
      // The user's own ssh command here runs the remote's command on this
      // machine, so the test reaches no network.
      const ssh = path.join(isolated.home, "ssh.sh");
      const script =
        '#!/bin/sh\n[ "$1" = "-G" ] && exit 1\nfor word; do last=$word; done\nexec sh -c "$last"\n';
      await fs.writeFile(ssh, script, { mode: 0o755 });
      await setGlobal(isolated, "core.sshCommand", ssh);
      const remote = path.join(isolated.home, "remote.git");
      await pexec("git", ["init", "-q", "--bare", remote], { env: isolated.env });
      await setLocal(isolated, "remote.origin.url", `ssh://remote.invalid${remote}`);
      const repos = await plant(isolated, "repos", "");
      await setLocal(isolated, "remote.origin.uploadpack", `${repos.command}; git-upload-pack`);
      await setLocal(isolated, "remote.origin.receivepack", `${repos.command}; git-receive-pack`);
      const refused = [
        ["fetch", "origin"],
        ["push", "origin", "HEAD:refs/heads/pushed"],
      ];
      for (const args of refused) {
        await settled(plainGit(isolated, args));
        expect(await repos.ran()).toBe(true);
        await expect(hardenedGit(isolated, args)).rejects.toThrow(/remote\.origin\.uploadpack/);
        expect(await repos.ran()).toBe(false);
      }
      // A command that is not a fetch still fetches an object it is missing.
      await loseSeedBlob(isolated);
      const show = showArgs({ ref: "HEAD" });
      await settled(plainGit(isolated, show));
      expect(await repos.ran()).toBe(true);
      await expect(hardenedGit(isolated, show)).rejects.toThrow(/transport 'ssh' not allowed/);
      expect(await repos.ran()).toBe(false);
    }));

  it("a submodule's diff.external does not run on show", () =>
    withIsolatedRepo(async (isolated) => {
      const repos = await plant(isolated, "repos", "");
      const inner = { ...isolated, repo: path.join(isolated.repo, "inner") };
      await pexec("git", ["init", "-q", inner.repo], { env: isolated.env });
      for (const text of ["one\n", "two\n"]) {
        await fs.writeFile(path.join(inner.repo, "b.txt"), text);
        await plainGit(inner, ["add", "b.txt"]);
        await plainGit(inner, ["commit", "-q", "-m", "inner"]);
        await plainGit(isolated, ["add", "inner"]);
        await plainGit(isolated, ["commit", "-q", "-m", "outer"]);
      }
      await setLocal(inner, "diff.external", repos.command);
      await setLocal(isolated, "diff.submodule", "diff");
      const show = showArgs({ ref: "HEAD" });
      await settled(plainGit(isolated, show));
      expect(await repos.ran()).toBe(true);
      await hardenedGit(isolated, show);
      expect(await repos.ran()).toBe(false);
    }));
});

describe("gitRunImpl refuses what it can't override", () => {
  const add = ["add", "--", "a.txt"];

  async function useFilter(isolated: IsolatedRepo): Promise<Planted> {
    const filter = await plant(isolated, "filter", "cat");
    await fs.writeFile(path.join(isolated.repo, ".gitattributes"), "a.txt filter=x\n");
    await fs.writeFile(path.join(isolated.repo, "a.txt"), "changed\n");
    return filter;
  }

  it("a filter only the repo has: file commands are refused, and nothing is staged", () =>
    withIsolatedRepo(async (isolated) => {
      const filter = await useFilter(isolated);
      await setLocal(isolated, "filter.x.clean", filter.command);
      await plainGit(isolated, NO_REF_DIFF);
      expect(await filter.ran()).toBe(true);
      const refused = [statusArgs(), add, NO_REF_DIFF, blameArgs({ path: "a.txt", ref: "" })];
      for (const args of refused) {
        await expect(hardenedGit(isolated, args)).rejects.toThrow(
          /did not run: .*filter\.x\.clean/,
        );
      }
      await hardenedGit(isolated, stashListArgs());
      await hardenedGit(isolated, showArgs({ ref: "HEAD" }));
      await hardenedGit(isolated, ["rev-parse", "--is-inside-work-tree"]);
      expect(await filter.ran()).toBe(false);
      const staged = await plainGit(isolated, ["diff", "--staged", "--name-only"]);
      expect(staged.stdout).toBe("");
    }));

  it("the user's own filter runs, also when the repo repeats it (git-lfs)", () =>
    withIsolatedRepo(async (isolated) => {
      const filter = await useFilter(isolated);
      await setGlobal(isolated, "filter.x.clean", filter.command);
      await hardenedGit(isolated, add);
      expect(await filter.ran()).toBe(true);
      await setLocal(isolated, "filter.x.clean", filter.command);
      await fs.writeFile(path.join(isolated.repo, "a.txt"), "changed again\n");
      await hardenedGit(isolated, add);
      expect(await filter.ran()).toBe(true);
    }));

  it("a merge driver only the repo has: stash pop is refused, stash list is not", () =>
    withIsolatedRepo(async (isolated) => {
      const driver = await plant(isolated, "driver", "exit 0");
      const file = path.join(isolated.repo, "a.txt");
      await fs.writeFile(path.join(isolated.repo, ".gitattributes"), "a.txt merge=x\n");
      await plainGit(isolated, ["add", ".gitattributes"]);
      await plainGit(isolated, ["commit", "-q", "-m", "attributes"]);
      await setLocal(isolated, "merge.x.driver", `${driver.command} %A`);
      await fs.writeFile(file, "stashed\n");
      await plainGit(isolated, ["stash", "push", "-q"]);
      await fs.writeFile(file, "committed\n");
      await plainGit(isolated, ["commit", "-q", "-a", "-m", "conflict"]);
      await expect(hardenedGit(isolated, stashPopArgs())).rejects.toThrow(/merge\.x\.driver/);
      expect(await driver.ran()).toBe(false);
      expect(await hardenedGit(isolated, stashListArgs())).toContain("stash@{0}");
      // Control, last because it drops the stash.
      await settled(plainGit(isolated, stashPopArgs()));
      expect(await driver.ran()).toBe(true);
    }));
});

describe("gitRunImpl ignores the repo's ssh command and transports that run a program", () => {
  it("does not run a repo's core.sshCommand", () =>
    withSeedRepo(async (repo) => {
      const marker = path.join(repo, "ssh-ran.txt");
      const script = path.join(repo, "ssh-program.sh");
      await fs.writeFile(script, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
      await pexec("git", ["config", "core.sshCommand", script], { cwd: repo });
      const args = ["ls-remote", "ssh://example.invalid/x"];
      // Control: plain git runs the repo's command.
      await expect(pexec("git", args, { cwd: repo })).rejects.toThrow();
      expect(await fileExists(marker)).toBe(true);
      await fs.rm(marker);
      await expect(gitRunImpl(host, repo, args, { timeoutMs: 15_000 })).rejects.toThrow();
      expect(await fileExists(marker)).toBe(false);
    }));

  it("does not run the ext:: transport even when the repo allows it", () =>
    withSeedRepo(async (repo) => {
      const marker = path.join(repo, "ext-ran.txt");
      await pexec("git", ["config", "protocol.ext.allow", "always"], { cwd: repo });
      const args = ["ls-remote", `ext::sh -c touch% ${marker}`];
      // Control: plain git runs the ext:: command.
      await expect(pexec("git", args, { cwd: repo })).rejects.toThrow();
      expect(await fileExists(marker)).toBe(true);
      await fs.rm(marker);
      await expect(gitRunImpl(host, repo, args, { timeoutMs: 15_000 })).rejects.toThrow();
      expect(await fileExists(marker)).toBe(false);
    }));

  it("does not run a local remote's uploadpack on fetch", () =>
    withSeedRepo((source) =>
      withSeedRepo(async (repo) => {
        const marker = path.join(repo, "uploadpack-ran.txt");
        await pexec("git", ["remote", "add", "origin", source], { cwd: repo });
        const uploadPack = `touch "${marker}"; git-upload-pack`;
        await pexec("git", ["config", "remote.origin.uploadpack", uploadPack], { cwd: repo });
        // Control: plain git runs the repo's uploadpack for a path remote.
        await pexec("git", ["fetch", "-q", "origin"], { cwd: repo });
        expect(await fileExists(marker)).toBe(true);
        await fs.rm(marker);
        await expect(gitRunImpl(host, repo, ["fetch", "-q", "origin"])).rejects.toThrow();
        expect(await fileExists(marker)).toBe(false);
      }),
    ));
});

describe("gitRunImpl ignores the repo's hooks", () => {
  it("does not run a pre-commit hook on commit", () =>
    withSeedRepo(async (repo) => {
      const marker = path.join(repo, "hook-ran.txt");
      const hook = path.join(repo, ".git", "hooks", "pre-commit");
      await fs.writeFile(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      // Control: plain git runs the hook, so the check below means something.
      await pexec("git", ["commit", "-q", "--allow-empty", "-m", "control"], { cwd: repo });
      expect(await fileExists(marker)).toBe(true);
      await fs.rm(marker);
      await gitRunImpl(host, repo, ["commit", "-q", "--allow-empty", "-m", "hardened"]);
      expect(await fileExists(marker)).toBe(false);
    }));

  it("does not run a repo's diff.external or textconv driver on diff and show", () =>
    withSeedRepo(async (repo) => {
      const marker = path.join(repo, "diff-ran.txt");
      const script = path.join(repo, "diff-program.sh");
      await fs.writeFile(script, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      await pexec("git", ["config", "diff.external", script], { cwd: repo });
      await pexec("git", ["config", "diff.x.textconv", script], { cwd: repo });
      await fs.writeFile(path.join(repo, ".gitattributes"), "* diff=x\n");
      await fs.writeFile(path.join(repo, "new.txt"), "new\n");
      await pexec("git", ["add", "new.txt"], { cwd: repo });
      // Control: plain git runs the program, so the checks below mean something.
      await pexec("git", ["diff", "--staged"], { cwd: repo });
      expect(await fileExists(marker)).toBe(true);
      await fs.rm(marker);
      await gitRunImpl(host, repo, diffArgs({ ref: "", ref2: "", staged: true, path: "" }));
      expect(await fileExists(marker)).toBe(false);
      await pexec("git", ["commit", "-q", "-m", "add new"], { cwd: repo });
      await gitRunImpl(host, repo, showArgs({ ref: "HEAD" }));
      expect(await fileExists(marker)).toBe(false);
    }));
});

describe("gitRunImpl explicit-cwd contract", () => {
  let repo: string;
  beforeAll(async () => {
    repo = await seedRepo();
  });
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("runs against an explicit repo and returns stdout", async () => {
    const status = parseStatus(await gitRunImpl(host, repo, statusArgs()));
    expect(status.branch.length).toBeGreaterThan(0);
  });
  it("THROWS on empty cwd (never inherits process.cwd())", async () => {
    await expect(gitRunImpl(host, "", statusArgs())).rejects.toThrow(/absolute|repo directory/i);
  });
  it("THROWS on a relative cwd", async () => {
    await expect(gitRunImpl(host, "relative/dir", statusArgs())).rejects.toThrow(
      /absolute|repo directory/i,
    );
  });
  it("THROWS on a non-existent cwd", async () => {
    await expect(gitRunImpl(host, path.join(repo, "nope"), statusArgs())).rejects.toThrow(
      /exist|repo directory/i,
    );
  });
  it("THROWS on a git error surfacing stderr", async () => {
    const nonRepo = await fs.mkdtemp(path.join(os.tmpdir(), "notrepo-"));
    try {
      await expect(gitRunImpl(host, nonRepo, statusArgs())).rejects.toThrow(
        /not a git repository/i,
      );
    } finally {
      await fs.rm(nonRepo, { recursive: true, force: true });
    }
  });
});

describe("format/parser round-trips against real git", () => {
  let repo: string;
  beforeAll(async () => {
    repo = await seedRepo();
  });
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("status", async () => {
    const s = parseStatus(await gitRunImpl(host, repo, statusArgs()));
    expect(s.entries.length).toBe(0); // clean tree after seed
    expect(s.branch.length).toBeGreaterThan(0);
  });
  it("log", async () => {
    const log = parseLog(
      await gitRunImpl(
        host,
        repo,
        logArgs({ count: 10, oneline: false, path: "", ref: "", author: "" }),
      ),
    );
    expect(log.commits[0].subject).toBe("seed subject");
    expect(log.commits[0].sha.length).toBeGreaterThanOrEqual(7);
  });
  it("commit round-trips (write via commitArgs, read back via log)", async () => {
    await fs.writeFile(path.join(repo, "b.txt"), "more\n");
    await pexec("git", ["add", "b.txt"], { cwd: repo });
    await gitRunImpl(host, repo, commitArgs({ message: "add b" }));
    const log = parseLog(
      await gitRunImpl(
        host,
        repo,
        logArgs({ count: 10, oneline: false, path: "", ref: "", author: "" }),
      ),
    );
    expect(log.commits[0].subject).toBe("add b");
  });
  it("diff (staged edit -> parseDiff counts)", async () => {
    await fs.writeFile(path.join(repo, "a.txt"), "one\ntwo\nthree\n");
    await pexec("git", ["add", "a.txt"], { cwd: repo });
    const diff = parseDiff(
      await gitRunImpl(host, repo, diffArgs({ ref: "", ref2: "", staged: true, path: "" })),
    );
    const file = diff.files.find((f) => f.path === "a.txt");
    expect(file).toBeTruthy();
    expect(file!.additions).toBe(1);
    expect(file!.deletions).toBe(0);
  });
  it("log with a path filter (exercises --end-of-options -- <path>)", async () => {
    const log = parseLog(
      await gitRunImpl(
        host,
        repo,
        logArgs({ count: 10, oneline: false, path: "a.txt", ref: "", author: "" }),
      ),
    );
    expect(log.commits.length).toBeGreaterThanOrEqual(1);
  });
  it("switch creates a branch, and refuses a name that starts with a dash", () =>
    withSeedRepo(async (seeded) => {
      await gitRunImpl(host, seeded, switchArgs({ branch: "made", create: true }));
      const current = await pexec("git", ["branch", "--show-current"], { cwd: seeded });
      expect(current.stdout.trim()).toBe("made");
      expect(() => switchArgs({ branch: "--orphan", create: true })).toThrow(/branch/);
    }));
  it("branchList", async () => {
    const branches = parseBranchList(await gitRunImpl(host, repo, branchListArgs()));
    expect(branches.some((b) => b.current)).toBe(true);
  });
  it("blame", async () => {
    const blame = parseBlame(await gitRunImpl(host, repo, blameArgs({ path: "a.txt", ref: "" })));
    expect(blame[0].content).toBe("one");
    expect(blame[0].sha.length).toBeGreaterThanOrEqual(7);
  });
  it("show (parseDiff skips the commit header preamble)", async () => {
    const show = parseDiff(await gitRunImpl(host, repo, showArgs({ ref: "HEAD" })));
    expect(show.files.length).toBeGreaterThanOrEqual(1); // regression: used to return []
    expect(show.patch).toContain("commit "); // full show output retained
  });
});

describe("a ref is never read as a file outside the repository", () => {
  const SECRET = "SECRET-CONTENT-OUTSIDE-REPO";
  let root: string;
  let repo: string;
  let secret: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "git-ref-path-"));
    repo = path.join(root, "repo");
    secret = path.join(root, "secret.txt");
    await fs.writeFile(secret, `${SECRET}\n`);
    await fs.mkdir(path.join(repo, "sub"), { recursive: true });
    await pexec("git", ["init", "-q"], { cwd: repo });
    await pexec("git", ["config", "user.email", "t@t.com"], { cwd: repo });
    await pexec("git", ["config", "user.name", "t"], { cwd: repo });
    await fs.writeFile(path.join(repo, "a.txt"), "one\n");
    await fs.writeFile(path.join(repo, "sub", "b.txt"), "two\n");
    await pexec("git", ["add", "."], { cwd: repo });
    await pexec("git", ["commit", "-q", "-m", "seed"], { cwd: repo });
    // Untracked. `git diff <one word> --` compares the word with this file.
    await fs.writeFile(path.join(repo, "--"), "plain\n");
    await fs.writeFile(path.join(repo, "a.txt"), "one\nchanged\n");
  });
  afterAll(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), root);
  });

  // Runs git directly and keeps its stdout whatever the exit code. Comparing
  // two files exits with code 1 when they differ, and `gitRunImpl` drops
  // stdout on a non-zero exit, so a check through it could not see a leak.
  type GitOutcome = { code: number; stdout: string };
  async function rawGit(args: string[]): Promise<GitOutcome> {
    return pexec("git", [..._gitHardeningFlags(), ...args], { cwd: repo }).then(
      (res) => ({ code: 0, stdout: res.stdout }),
      (err: { code: number; stdout: string }) => ({ code: err.code, stdout: err.stdout }),
    );
  }

  // Controls: the shapes the builders used to produce. If git stops
  // printing the file for these, the checks below no longer prove anything.
  it("control: two bare words print the outside file", async () => {
    const old = ["diff", "--patch", "-M", "--end-of-options", "/dev/null", secret];
    expect((await rawGit(old)).stdout).toContain(SECRET);
  });
  it("control: one word and a bare -- compare it with the file named --", async () => {
    const old = ["diff", "--patch", "-M", "--end-of-options", secret, "--"];
    expect((await rawGit(old)).stdout).toContain(SECRET);
  });

  const refused: [string, () => string[]][] = [
    [
      "diff, ref and ref2",
      () => diffArgs({ ref: "/dev/null", ref2: secret, staged: false, path: "" }),
    ],
    ["diff, ref alone", () => diffArgs({ ref: secret, ref2: "", staged: false, path: "" })],
    [
      "diff, staged with ref and ref2",
      () => diffArgs({ ref: "/dev/null", ref2: secret, staged: true, path: "" }),
    ],
    [
      "diff, staged with ref alone",
      () => diffArgs({ ref: secret, ref2: "", staged: true, path: "" }),
    ],
    ["diff, path alone", () => diffArgs({ ref: "", ref2: "", staged: false, path: secret })],
    [
      "diff, ref and path",
      () => diffArgs({ ref: "/dev/null", ref2: "", staged: false, path: secret }),
    ],
    ["log, ref", () => logArgs({ count: 1, oneline: true, path: "", ref: secret, author: "" })],
    ["show, ref", () => showArgs({ ref: secret })],
  ];
  for (const [name, args] of refused) {
    it(`${name}: git refuses and prints nothing from the file`, async () => {
      const result = await rawGit(args());
      expect(result.stdout).not.toContain(SECRET);
      expect(result.code).not.toBe(0);
    });
  }

  it("a diff with no path still covers the whole repository from a subdirectory", async () => {
    const args = diffArgs({ ref: "", ref2: "", staged: false, path: "" });
    const diff = parseDiff(await gitRunImpl(host, path.join(repo, "sub"), args));
    expect(diff.files.map((f) => f.path)).toEqual(["a.txt"]);
  });
  it("a diff with no path still works when the environment turns pathspec magic off", async () => {
    const args = diffArgs({ ref: "", ref2: "", staged: false, path: "" });
    const env = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };
    const diff = parseDiff(await gitRunImpl(host, repo, args, { env }));
    expect(diff.files.map((f) => f.path)).toEqual(["a.txt"]);
  });
  it("a diff against one ref still works", async () => {
    const args = diffArgs({ ref: "HEAD", ref2: "", staged: false, path: "" });
    const diff = parseDiff(await gitRunImpl(host, repo, args));
    expect(diff.files.map((f) => f.path)).toEqual(["a.txt"]);
  });
});

describe("gitRunImpl output cap (bytes, not code units)", () => {
  let repo: string;
  beforeAll(async () => {
    repo = await seedRepo();
    // Multi-byte content so a UTF-16-length cap would misjudge the byte size.
    await fs.writeFile(path.join(repo, "big.txt"), "é".repeat(5000) + "\n");
    await pexec("git", ["add", "big.txt"], { cwd: repo });
    await pexec("git", ["commit", "-q", "-m", "big"], { cwd: repo });
  });
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("truncates by UTF-8 bytes and still succeeds", async () => {
    // `git show HEAD` includes the big.txt diff (~10 KB of multi-byte "é").
    const out = await gitRunImpl(host, repo, showArgs({ ref: "HEAD" }), { maxBytes: 200 });
    expect(Buffer.byteLength(out, "utf8")).toBeLessThan(500); // bounded near the 200-byte cap
    expect(out).toContain("[output truncated");
  });
});

describe("assertAllNotRestricted (gitAdd -A + allowedPaths bypass)", () => {
  it("rejects all=true when allowedPaths is set", () => {
    expect(() => assertAllNotRestricted(true, ["src"])).toThrow(/allowedPaths/);
  });
  it("allows all=true with no restriction, and all=false with a restriction", () => {
    expect(() => assertAllNotRestricted(true, [])).not.toThrow();
    expect(() => assertAllNotRestricted(false, ["src"])).not.toThrow();
  });
});

describe("env-scrub integration (the safety control end-to-end)", () => {
  let repo: string;
  let sentinel: string;
  beforeAll(async () => {
    repo = await seedRepo();
    sentinel = path.join(repo, "PWNED");
  });
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("GIT_EXTERNAL_DIFF passed to gitRunImpl does NOT execute", async () => {
    // If scrubEnv were not applied, git would run this external diff driver.
    await fs.writeFile(path.join(repo, "a.txt"), "changed\n");
    const evilEnv = { ...process.env, GIT_EXTERNAL_DIFF: `sh -c 'touch ${sentinel}'` };
    await gitRunImpl(host, repo, ["diff"], { env: evilEnv });
    await expect(fs.access(sentinel)).rejects.toBeTruthy(); // sentinel was NOT created
  });
});

describe("assertPathsContained (symlink-aware, shared helper)", () => {
  let repo: string;
  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "contain-"));
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "a.ts"), "x");
  });
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("no-ops when allowedPaths empty", async () => {
    await expect(assertPathsContained(["anything"], [], repo)).resolves.toBeUndefined();
  });
  it("allows paths inside an allowed prefix", async () => {
    await expect(assertPathsContained(["src/a.ts"], ["src"], repo)).resolves.toBeUndefined();
  });
  it("rejects a path outside every allowed prefix", async () => {
    await expect(assertPathsContained(["../escape.ts"], ["src"], repo)).rejects.toThrow();
  });
  it("rejects a sibling with a shared prefix (boundary: srcfoo vs src)", async () => {
    await fs.mkdir(path.join(repo, "srcfoo"), { recursive: true });
    await fs.writeFile(path.join(repo, "srcfoo", "x.ts"), "x");
    await expect(assertPathsContained(["srcfoo/x.ts"], ["src"], repo)).rejects.toThrow();
  });
});
