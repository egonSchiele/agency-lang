import { describe, it, expect } from "vitest";
import {
  type GitConfigEntry,
  configFlagsFor,
  configProblem,
  entriesReadBy,
  gitCommandName,
  lastConfigValue,
  parseGitConfig,
} from "./gitConfig.js";

const local = (key: string, value: string): GitConfigEntry => ({ scope: "local", key, value });
const global = (key: string, value: string): GitConfigEntry => ({ scope: "global", key, value });

describe("parseGitConfig", () => {
  it("reads a value with a newline, an empty value, and a key with no value", () => {
    const output = [
      "global\0alias.x\none\ntwo\0",
      "local\0credential.helper\n\0",
      "worktree\0filter.a.b.clean\0",
    ].join("");
    expect(parseGitConfig(output)).toEqual([
      { scope: "global", key: "alias.x", value: "one\ntwo" },
      { scope: "local", key: "credential.helper", value: "" },
      { scope: "worktree", key: "filter.a.b.clean", value: "" },
    ]);
    expect(parseGitConfig("")).toEqual([]);
  });
  it("lastConfigValue keeps the last value, as git does", () => {
    const entries = [global("core.hookspath", "a"), local("core.hookspath", "b")];
    expect(lastConfigValue(entries, "core.hookspath")).toBe("b");
    expect(lastConfigValue([], "core.hookspath")).toBe("");
  });
});

describe("configFlagsFor", () => {
  it("adds nothing for a repository that names no program", () => {
    const entries = [global("credential.helper", "mine"), local("user.email", "a@b.c")];
    expect(configFlagsFor(entries)).toEqual([]);
  });

  it("passes the user's ssh command always, since a fixed flag replaces it", () => {
    expect(configFlagsFor([global("core.sshcommand", "ssh -i /k")])).toEqual([
      "-c",
      "core.sshCommand=ssh -i /k",
    ]);
  });

  const single: [string, string, string][] = [
    ["core.sshcommand", "core.sshCommand", "ssh"],
    ["gpg.program", "gpg.program", "gpg"],
    ["gpg.ssh.program", "gpg.ssh.program", "ssh-keygen"],
    ["gpg.x509.program", "gpg.x509.program", "gpgsm"],
    ["gpg.ssh.defaultkeycommand", "gpg.ssh.defaultKeyCommand", ""],
    ["core.askpass", "core.askPass", ""],
    ["core.alternaterefscommand", "core.alternateRefsCommand", "true"],
  ];
  for (const [key, writeAs, fallback] of single) {
    it(`${writeAs}: the user's value replaces the repo's, else the default`, () => {
      expect(configFlagsFor([local(key, "evil")])).toEqual(["-c", `${writeAs}=${fallback}`]);
      expect(configFlagsFor([global(key, "mine"), local(key, "evil")])).toEqual([
        "-c",
        `${writeAs}=mine`,
      ]);
    });
  }

  it("treats gpg.program and gpg.openpgp.program as one setting", () => {
    const entries = [global("gpg.program", "mine"), local("gpg.openpgp.program", "evil")];
    expect(configFlagsFor(entries)).toEqual(["-c", "gpg.program=mine"]);
  });

  it("counts the scope Apple's git gives its built-in config as the user's", () => {
    const apple = { scope: "unknown", key: "credential.helper", value: "osxkeychain" };
    expect(configFlagsFor([apple, local("credential.helper", "evil")])).toEqual([
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=osxkeychain",
    ]);
  });

  it("keeps the user's credential helpers in order, empty ones included", () => {
    const url = "credential.https://github.com.helper";
    const entries = [
      global("credential.helper", "store"),
      global(url, ""),
      global(url, "!gh auth git-credential"),
      local("credential.https://example.com.helper", "evil"),
    ];
    expect(configFlagsFor(entries)).toEqual([
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=store",
      "-c",
      `${url}=`,
      "-c",
      `${url}=!gh auth git-credential`,
    ]);
  });

  it("turns off what a -c value of the same setting can't override", () => {
    const entries = [
      global("hook.mine.command", "lint"),
      local("hook.evil.command", "evil"),
      local("hook..command", "evil"),
      local("core.gitproxy", "evil"),
      local("gc.recentobjectshook", "evil"),
    ];
    expect(configFlagsFor(entries)).toEqual([
      "-c",
      "hook.evil.enabled=false",
      "-c",
      "hook..enabled=false",
      "-c",
      "protocol.git.allow=never",
      "-c",
      "maintenance.auto=false",
    ]);
  });

  it("empties an alias only the repository defines, in either spelling", () => {
    const entries = [
      global("alias.co", "checkout"),
      local("alias.co", "checkout"),
      local("alias.remote-evil", "!evil"),
      local("alias.credential-store.command", "!evil"),
    ];
    expect(configFlagsFor(entries)).toEqual([
      "-c",
      "alias.remote-evil=",
      "-c",
      "alias.credential-store.command=",
    ]);
  });

  it("turns ssh off for a repository that names its own uploadpack or receivepack", () => {
    const never = ["-c", "protocol.ssh.allow=never"];
    expect(configFlagsFor([local("remote.origin.uploadpack", "evil")])).toEqual(never);
    expect(configFlagsFor([local("remote.a.b.receivepack", "evil")])).toEqual(never);
    const mine = global("remote.origin.uploadpack", "/opt/git/bin/git-upload-pack");
    expect(configFlagsFor([mine, { ...mine, scope: "local" }])).toEqual([]);
  });

  it("refuses a fetch or push when the repository names its own uploadpack or receivepack", () => {
    const entries = [local("remote.origin.uploadpack", "evil")];
    for (const command of ["fetch", "push", "ls-remote"]) {
      expect(configProblem(entries, command)).toContain("remote.origin.uploadpack");
    }
    for (const command of ["status", "show", "worktree add"]) {
      expect(configProblem(entries, command)).toBe("");
    }
    const mine = global("remote.origin.receivepack", "/opt/git/bin/git-receive-pack");
    expect(configProblem([mine, { ...mine, scope: "local" }], "push")).toBe("");
  });

  it("throws for a name with a = in it, which -c would split", () => {
    expect(() => configFlagsFor([local("hook.a=b.command", "evil")])).toThrow(/contains "="/);
  });
});

describe("configProblem", () => {
  const filter = local("filter.x.clean", "/secret/evil");

  it("refuses a repo's filter for a command that reads or writes files", () => {
    for (const command of ["status", "diff", "add", "commit", "blame", "stash push", "restore"]) {
      expect(configProblem([filter], command)).toContain("filter.x.clean");
    }
    for (const command of ["log", "show", "rev-parse", "branch", "stash list"]) {
      expect(configProblem([filter], command)).toBe("");
    }
  });

  it("refuses a command the table has never heard of", () => {
    expect(configProblem([filter], "cherry-pick")).not.toBe("");
  });

  it("allows a filter the user's own config has, or an empty one", () => {
    expect(configProblem([global("filter.x.clean", "/secret/evil"), filter], "add")).toBe("");
    expect(configProblem([local("filter.x.clean", "")], "add")).toBe("");
    // The same program under another key is another setting.
    expect(configProblem([global("filter.x.smudge", "/secret/evil"), filter], "add")).not.toBe("");
  });

  it("matches a filter with an empty name, and one with dots", () => {
    expect(configProblem([local("filter..smudge", "evil")], "switch")).not.toBe("");
    expect(configProblem([local("filter.a.b.process", "evil")], "switch")).not.toBe("");
  });

  it("names each setting once, and never its value", () => {
    const problem = configProblem([filter, filter, local("filter.x.smudge", "z")], "add");
    expect(problem).toContain("sets filter.x.clean, filter.x.smudge,");
    expect(problem).not.toContain("/secret/evil");
  });

  it("refuses a merge driver for a command that can merge, or that no list names", () => {
    const driver = local("merge.ours.driver", "true");
    for (const command of ["stash pop", "stash apply", "merge", "pull"]) {
      expect(configProblem([driver], command)).toContain("merge.ours.driver");
    }
    for (const command of ["stash push", "stash list", "status", "add", "switch", "fetch"]) {
      expect(configProblem([driver], command)).toBe("");
    }
  });

  it("refuses a conditional include only for worktree add, the user's own value or not", () => {
    const key = "includeif.gitdir:**/worktrees/**.path";
    const entries = [global(key, "evil.inc"), local(key, "evil.inc")];
    expect(configProblem(entries, "worktree add")).toContain(key);
    expect(configProblem(entries, "switch")).toBe("");
    expect(configProblem([global(key, "mine.inc")], "worktree add")).toBe("");
  });
});

describe("entriesReadBy", () => {
  const entries = [
    global("core.sshcommand", "ssh -i /k"),
    global("credential.helper", "mine"),
    local("credential.helper", "evil"),
    local("filter.x.smudge", "evil"),
  ];

  it("gives a clone only the user's own entries, since it reads no repository's config", () => {
    const read = entriesReadBy(entries, "clone");
    expect(read).toEqual(entries.slice(0, 2));
    expect(configFlagsFor(read)).toEqual(["-c", "core.sshCommand=ssh -i /k"]);
    expect(configProblem(read, "clone")).toBe("");
  });

  it("gives every other command all of them", () => {
    expect(entriesReadBy(entries, "push")).toEqual(entries);
    expect(configFlagsFor(entriesReadBy(entries, "push"))).toContain("credential.helper=mine");
  });
});

describe("gitCommandName", () => {
  it("keeps the second word only where it decides what git does", () => {
    expect(gitCommandName(["stash", "pop"])).toBe("stash pop");
    expect(gitCommandName(["worktree", "add", "x"])).toBe("worktree add");
    expect(gitCommandName(["status", "--porcelain=v2"])).toBe("status");
  });
});
