import { describe, it, expect } from "vitest";
import picomatch from "picomatch";
import {
  builtinPolicy,
  builtinPolicyNames,
  BUILTIN_POLICIES,
  approveAllPolicy,
  portableBuiltinPolicy,
  withWritesPolicy,
} from "./builtinPolicies.js";
import { checkPolicyExplicit, type Policy, type PolicyDirs } from "./policy.js";

describe("builtinPolicy", () => {
  it("resolves 'recommended' with reads scoped by token and no write rule", () => {
    const p = builtinPolicy("recommended", "/tmp/base");
    expect(p).not.toBeNull();
    // Both rules are tokens the matcher resolves at match time, so a saved
    // copy pins neither the launch directory nor the install path.
    const scope = [
      { match: { dir: "{.,./**}" }, action: "approve" },
      { match: { dir: "{<agency>/stdlib/**,<agency>/dist/**}" }, action: "approve" },
      {
        match: {
          dir: "{<agent-home>/skills,<agent-home>/skills/**,<agent-home>/tools,<agent-home>/tools/**,<agent-home>/memory,<agent-home>/memory/**,<agent-home>/scratch/*,<agent-home>/scratch/*/**}",
        },
        action: "approve",
      },
      {
        match: {
          dir: "{<home>/.claude/skills,<home>/.claude/skills/**,./.claude/skills,./.claude/skills/**}",
        },
        action: "approve",
      },
    ];
    for (const effect of ["std::readBinary", "std::ls", "std::glob", "std::grep"]) {
      expect(p![effect]).toEqual(scope);
    }
    // A plain read also gets the settings file, by name. The tree-searching
    // effects carry no filename, so they do not.
    expect(p!["std::read"]).toEqual([
      ...scope,
      { match: { dir: "<agent-home>", filename: "settings.json" }, action: "approve" },
    ]);
    // The only write approved is in the agent's scratch folder.
    // settings.json is executable configuration: an mcpServers entry is a
    // command the next agent start spawns, so saving it asks like any
    // other write.
    const inScratch = [
      { match: { dir: "{<agent-home>/scratch/*,<agent-home>/scratch/*/**}" }, action: "approve" },
    ];
    expect(p!["std::write"]).toEqual(inScratch);
    expect(p!["std::writeBinary"]).toEqual(inScratch);
    expect(p!["std::edit"]).toEqual(inScratch);
  });

  it("approves file work in the agent's scratch folder and nowhere else in the home", () => {
    const dirs: PolicyDirs = {
      cwd: "/work",
      agentHome: "/home/me/.agency-agent",
      home: "/home/me",
      agencyInstallDir: null,
    };
    const ask = (effect: string, data: Record<string, string>) => ({
      effect,
      message: "",
      data,
      origin: "test",
    });
    const scratch = "/home/me/.agency-agent/scratch";
    for (const name of ["recommended", "with-writes"]) {
      const policy = builtinPolicy(name, "/work")!;
      const check = (effect: string, data: Record<string, string>) =>
        checkPolicyExplicit(policy, ask(effect, data), dirs);
      const approved = { type: "approve" };
      const asks = (effect: string, data: Record<string, string>) =>
        expect(check(effect, data)?.type, `${name} ${effect}`).not.toBe("approve");
      // A run's own folder, and the folders inside it.
      const own = `${scratch}/s1`;
      expect(check("std::write", { dir: own, filename: "out.log" }), name).toEqual(approved);
      expect(check("std::write", { dir: `${own}/sub`, filename: "a" }), name).toEqual(approved);
      expect(check("std::edit", { dir: own, filename: "a" }), name).toEqual(approved);
      expect(check("std::mkdir", { dir: own }), name).toEqual(approved);
      expect(check("std::remove", { target: `${own}/a` }), name).toEqual(approved);
      expect(check("std::remove", { target: own }), name).toEqual(approved);
      expect(check("std::read", { dir: own, filename: "a" }), name).toEqual(approved);
      expect(check("std::grep", { dir: own }), name).toEqual(approved);
      expect(check("std::ls", { dir: own }), name).toEqual(approved);
      // `scratch` itself asks. It holds every earlier run's folder, so a
      // listing or a search of it would find them, and removing it would
      // delete them.
      asks("std::write", { dir: scratch, filename: "out.log" });
      asks("std::grep", { dir: scratch });
      asks("std::ls", { dir: scratch });
      asks("std::glob", { dir: scratch });
      asks("std::read", { dir: scratch, filename: "*" });
      asks("std::remove", { target: scratch });
      // The rest of the home still asks: settings.json decides what the
      // next start runs, and policy.json is the policy.
      const home = "/home/me/.agency-agent";
      asks("std::write", { dir: home, filename: "settings.json" });
      asks("std::write", { dir: home, filename: "policy.json" });
      asks("std::write", { dir: `${home}/skills`, filename: "x.md" });
      // A write to the shared temp folder still asks.
      asks("std::write", { dir: "/tmp", filename: "out.log" });
    }
  });

  it("approves a public https GET or HEAD through std::http under 'recommended' and nothing else", () => {
    const p = builtinPolicy("recommended", "/tmp/base")!;
    for (const effect of ["std::http::fetch", "std::http::fetchJSON", "std::http::fetchMarkdown"]) {
      const rules = p[effect];
      expect(rules).toHaveLength(1);
      const { method, scheme, network } = rules[0].match!;
      expect(rules[0].action).toBe("approve");
      expect(picomatch.isMatch("GET", method!)).toBe(true);
      expect(picomatch.isMatch("HEAD", method!)).toBe(true);
      for (const sends of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect(picomatch.isMatch(sends, method!)).toBe(false);
      }
      // Plain http and a host on this machine or its network still ask.
      expect(scheme).toBe("https");
      expect(network).toBe("public");
    }
    // The rule is recommended's, not minimal's.
    expect(builtinPolicy("minimal", "/tmp/base")!["std::http::fetchMarkdown"]).toBeUndefined();
    // with-writes is recommended plus writes, so it carries the rule too.
    expect(builtinPolicy("with-writes", "/tmp/base")!["std::http::fetchMarkdown"]).toEqual(
      p["std::http::fetchMarkdown"],
    );
  });

  it("reads the agent's own settings file and nothing else beside it", () => {
    const read = builtinPolicy("recommended", "/tmp/base")!["std::read"];
    const rule = read[read.length - 1].match!;
    // The rule names the file. Matching the directory alone would cover
    // every one of these, which is the point of naming it.
    expect(rule.filename).toBe("settings.json");
    for (const other of ["policy.json", "session-policy.json", "history"]) {
      expect(picomatch.isMatch(other, rule.filename!)).toBe(false);
    }
    // The gated subtrees are not the agent home's own directory, so the
    // `dir` half does not reach them either.
    for (const sub of ["<agent-home>/skills", "<agent-home>/tools/greetHindi"]) {
      expect(picomatch.isMatch(sub, rule.dir!)).toBe(false);
    }
  });

  it("reads the agent's skills, tools, and memory, and none of its conversations", () => {
    const home = builtinPolicy("recommended", "/tmp/base")!["std::grep"][2].match!.dir!;
    for (const dir of [
      "<agent-home>/skills",
      "<agent-home>/memory/2026-09",
      "<agent-home>/tools/greetHindi",
    ]) {
      expect(picomatch.isMatch(dir, home)).toBe(true);
    }
    // A grep of the home itself searches sessions/ and history too, so
    // the root is out of scope along with them.
    for (const dir of [
      "<agent-home>",
      "<agent-home>/sessions",
      "<agent-home>/sessions/project-a",
    ]) {
      expect(picomatch.isMatch(dir, home)).toBe(false);
    }
  });

  it("reads the Claude Code skill folders and nothing else in the home", () => {
    const skills = builtinPolicy("recommended", "/tmp/base")!["std::grep"][3].match!.dir!;
    for (const dir of [
      "<home>/.claude/skills",
      "<home>/.claude/skills/review-pr",
      "./.claude/skills",
      "./.claude/skills/normal",
    ]) {
      expect(picomatch.isMatch(dir, skills)).toBe(true);
    }
    for (const dir of ["<home>", "<home>/.ssh", "<home>/.claude", "./.claude/commands"]) {
      expect(picomatch.isMatch(dir, skills)).toBe(false);
    }
  });

  it("scopes every scan like a read under 'recommended' and omits them under 'minimal'", () => {
    const scans = ["std::toolbox::scan", "std::skills::skillsDir", "std::skills::commandsDir"];
    for (const effect of scans) {
      expect(builtinPolicy("recommended", "/tmp/base")![effect]).toEqual(
        builtinPolicy("recommended", "/tmp/base")!["std::grep"],
      );
      expect(builtinPolicy("minimal", "/tmp/base")![effect]).toBeUndefined();
    }
  });

  it("approves the toolbox's own file work only under the agent home's toolbox", () => {
    const housekeeping = [
      "std::toolbox::recordUse",
      "std::toolbox::writeFile",
      "std::toolbox::createStaging",
      "std::toolbox::removeStaging",
      "std::toolbox::removeStagedFile",
    ];
    for (const effect of housekeeping) {
      expect(builtinPolicy("recommended", "/tmp/base")![effect]).toEqual([
        { match: { dir: "<agent-home>/tools/**" }, action: "approve" },
      ]);
      expect(builtinPolicy("minimal", "/tmp/base")![effect]).toBeUndefined();
    }
  });

  it("approves a shell line that only prints under 'recommended' and not under 'minimal'", () => {
    expect(builtinPolicy("recommended", "/tmp/base")!["std::bash::readonly"]).toEqual([
      { action: "approve" },
    ]);
    expect(builtinPolicy("minimal", "/tmp/base")!["std::bash::readonly"]).toBeUndefined();
  });

  it("approves reading a variable that holds no secret under 'recommended' only", () => {
    const dirs: PolicyDirs = {
      cwd: "/work",
      agentHome: "/work/agent-home",
      home: "/home/me",
      agencyInstallDir: null,
    };
    const read = (name: string) => ({
      effect: "std::env",
      message: "",
      data: { name },
      origin: "test",
    });
    const recommended = builtinPolicy("recommended", "/work")!;
    for (const name of ["HOME", "PATH", "TMPDIR"]) {
      expect(checkPolicyExplicit(recommended, read(name), dirs), name).toEqual({ type: "approve" });
    }
    // The variables the data connectors read for themselves.
    for (const name of ["WIKIDATA_USER_AGENT", "SEC_USER_AGENT", "FRED_API_KEY"]) {
      expect(checkPolicyExplicit(recommended, read(name), dirs), name).toEqual({ type: "approve" });
    }
    // A name that only looks like one on the list, and a secret.
    for (const name of ["GITHUB_TOKEN", "HOMEX", "MY_HOME", "home", "HOME,PWD", "FRED_API_KEYS"]) {
      expect(checkPolicyExplicit(recommended, read(name), dirs)?.type, name).not.toBe("approve");
    }
    const minimal = builtinPolicy("minimal", "/work")!;
    expect(checkPolicyExplicit(minimal, read("HOME"), dirs)?.type).not.toBe("approve");
  });

  it("leaves the toolbox review and save to the prompt", () => {
    expect(builtinPolicy("recommended", "/tmp/base")!["std::toolbox::review"]).toBeUndefined();
    expect(builtinPolicy("recommended", "/tmp/base")!["std::toolbox::save"]).toBeUndefined();
  });

  it("approves GitHub reads under 'recommended' and leaves every GitHub write to the prompt", () => {
    const reads = [
      "std::github::prGet",
      "std::github::prList",
      "std::github::prDiff",
      "std::github::prFiles",
      "std::github::prReviewList",
      "std::github::prReviewCommentList",
      "std::github::prChecks",
      "std::github::issueGet",
      "std::github::issueList",
      "std::github::issueCommentList",
      "std::github::issueSearch",
      "std::github::runGet",
      "std::github::runLog",
      "std::github::runJobs",
      "std::github::runList",
      "std::github::checkRunAnnotations",
    ];
    const writes = [
      "std::github::prReviewComment",
      "std::github::prReview",
      "std::github::prApprove",
      "std::github::issueCreate",
      "std::github::issueComment",
      "std::github::issueUpdate",
      "std::github::issueLabel",
    ];
    const recommended = builtinPolicy("recommended", "/tmp/base")!;
    const minimal = builtinPolicy("minimal", "/tmp/base")!;
    for (const effect of reads) {
      expect(recommended[effect]).toEqual([{ action: "approve" }]);
      expect(minimal[effect]).toBeUndefined();
    }
    for (const effect of writes) {
      expect(recommended[effect]).toBeUndefined();
      expect(minimal[effect]).toBeUndefined();
    }
  });

  it("leaves the save, review, and provider-load gates undecided under every built-in but approve-all", () => {
    for (const name of ["recommended", "minimal", "with-writes"]) {
      const p = builtinPolicy(name, "/tmp/base")!;
      for (const effect of [
        "std::skills::save",
        "std::skills::review",
        "std::toolbox::save",
        "std::toolbox::review",
        "std::workflow::save",
        "std::workflow::review",
        "std::llm::registerProvider",
      ]) {
        expect(p[effect]).toBeUndefined();
      }
    }
  });

  it("resolves 'minimal' with memory approved but reads absent", () => {
    const p = builtinPolicy("minimal", "/tmp/base");
    expect(p!["std::memory::remember"]).toEqual([{ action: "approve" }]);
    expect(p!["std::read"]).toBeUndefined();
  });

  it("scopes 'with-writes' effects on their correct path fields", () => {
    const p = withWritesPolicy("/work");
    const scope = "{/work,/work/**}";
    // dir field. The agent home is not in scope here either: the settings
    // file is written by the same std::write, and a project scope is no
    // reason to stop asking about it.
    const write = p!["std::write"];
    expect(write[write.length - 1]).toEqual({ match: { dir: scope }, action: "approve" });
    // target field (remove) — a fat-fingered "dir" here would silently disable scoping
    const remove = p!["std::remove"];
    expect(remove[remove.length - 1]).toEqual({ match: { target: scope }, action: "approve" });
    // src + dest fields (copy/move)
    const copy = p!["std::copy"];
    expect(copy[copy.length - 1]).toEqual({
      match: { src: scope, dest: scope },
      action: "approve",
    });
    // cwd field (git)
    expect(p!["std::git::commit"]).toEqual([{ match: { cwd: scope }, action: "approve" }]);
  });

  it("with-writes approves a worktree add in its folder, and no push, fetch or pull request", () => {
    const dirs: PolicyDirs = {
      cwd: "/base",
      agentHome: "/home/me/.agency-agent",
      home: "/home/me",
      agencyInstallDir: null,
    };
    const policy = builtinPolicy("with-writes", "/base")!;
    const check = (effect: string, data: Record<string, string>) =>
      checkPolicyExplicit(policy, { effect, message: "", data, origin: "test" }, dirs);
    expect(check("std::git::worktreeAdd", { cwd: "/base/sub" })).toEqual({ type: "approve" });
    expect(check("std::git::push", { cwd: "/base/sub" })?.type).not.toBe("approve");
    expect(check("std::git::fetch", { cwd: "/base/sub" })?.type).not.toBe("approve");
    expect(check("std::git::clone", { cwd: "/base/sub" })?.type).not.toBe("approve");
    expect(check("std::github::prCreate", { owner: "o", repo: "r" })?.type).not.toBe("approve");
    expect(BUILTIN_POLICIES.find((p) => p.name === "with-writes")?.description).toBe(
      "recommended + auto-approve file writes and local git changes (a worktree add included), scoped to the current directory and its children. Pushes, fetches and pull requests still ask.",
    );
  });

  it("scopes with-writes literally even when baseDir has glob metacharacters", () => {
    const p = withWritesPolicy("/a,b");
    const write = p!["std::write"];
    const pattern = write[write.length - 1].match!.dir!;
    // Inside the real directory: matches. Widened brace alternatives (/a, b): not.
    expect(picomatch.isMatch("/a,b/file.txt", pattern)).toBe(true);
    expect(picomatch.isMatch("/a/file.txt", pattern)).toBe(false);
    expect(picomatch.isMatch("b", pattern)).toBe(false);
  });

  // The agent's policy files decide what runs without asking. With the
  // agent home inside the launch directory, with-writes' scope covers it.
  it("approves no write to the agent's policy files under any built-in but approve-all", () => {
    const dirs: PolicyDirs = {
      cwd: "/work",
      agentHome: "/work/agent-home",
      home: "/home/me",
      agencyInstallDir: null,
    };
    const raised = (effect: string, data: Record<string, string>) => ({
      effect,
      message: "",
      data,
      origin: "test",
    });
    const policyDir = "/work/agent-home/session-policies";
    const libraryDir = "/work/agent-home/policies";
    const writes = [
      ...["std::write", "std::writeBinary", "std::edit"].flatMap((effect) => [
        raised(effect, { dir: policyDir, filename: "s1.json" }),
        raised(effect, { dir: libraryDir, filename: "strict.json" }),
        raised(effect, { dir: libraryDir, filename: "strict.meta.json" }),
        raised(effect, { dir: "/work/agent-home", filename: "policy.json" }),
        raised(effect, { dir: "/work/agent-home", filename: "session-policy.json" }),
      ]),
      raised("std::mkdir", { dir: policyDir }),
      raised("std::mkdir", { dir: libraryDir }),
    ];
    const policies = ["recommended", "minimal", "with-writes"].map((name) => ({
      name,
      policy: builtinPolicy(name, "/work")!,
    }));
    policies.push({ name: "portable with-writes", policy: portableBuiltinPolicy("with-writes")! });
    for (const { name, policy: p } of policies) {
      for (const write of writes) {
        const decided = checkPolicyExplicit(p, write, dirs);
        expect(decided?.type, `${name} ${write.effect} ${JSON.stringify(write.data)}`).not.toBe(
          "approve",
        );
      }
    }
    // The rest of the agent home is still in with-writes' scope.
    const other = raised("std::write", { dir: "/work/agent-home/notes", filename: "a.md" });
    expect(checkPolicyExplicit(builtinPolicy("with-writes", "/work")!, other, dirs)).toEqual({
      type: "approve",
    });
  });

  // A remove, a copy onto, or a move of a policy file changes it as surely
  // as a write: with no session file the run falls back to policy.json.
  it("leaves a remove, copy or move of the agent's policy files to the prompt under with-writes", () => {
    const dirs: PolicyDirs = {
      cwd: "/work",
      agentHome: "/work/agent-home",
      home: "/home/me",
      agencyInstallDir: null,
    };
    const raised = (effect: string, data: Record<string, string>) => ({
      effect,
      message: "",
      data,
      origin: "test",
    });
    const p = builtinPolicy("with-writes", "/work")!;
    const ordinary = "/work/p.json";
    for (const file of [
      "/work/agent-home/session-policies/s1.json",
      "/work/agent-home/session-policies",
      "/work/agent-home/policies/strict.json",
      "/work/agent-home/policies",
      "/work/agent-home/policy.json",
      "/work/agent-home/session-policy.json",
      "/work/agent-home",
    ]) {
      for (const changed of [
        raised("std::remove", { target: file }),
        raised("std::copy", { src: ordinary, dest: file }),
        raised("std::move", { src: file, dest: "/work/elsewhere.json" }),
        raised("std::move", { src: ordinary, dest: file }),
      ]) {
        expect(
          checkPolicyExplicit(p, changed, dirs),
          `${changed.effect} ${JSON.stringify(changed.data)}`,
        ).toEqual({ type: "propagate" });
      }
    }
    // Ordinary files in scope are still approved, the agent home's others included.
    for (const changed of [
      raised("std::remove", { target: ordinary }),
      raised("std::remove", { target: "/work/agent-home/notes/a.md" }),
      raised("std::copy", { src: "/work/agent-home/policy.json", dest: ordinary }),
      raised("std::move", { src: ordinary, dest: "/work/q.json" }),
    ]) {
      expect(
        checkPolicyExplicit(p, changed, dirs),
        `${changed.effect} ${JSON.stringify(changed.data)}`,
      ).toEqual({ type: "approve" });
    }
  });

  it("resolves 'approve-all' to a single wildcard approve", () => {
    expect(builtinPolicy("approve-all", "/x")).toEqual(approveAllPolicy);
    expect(approveAllPolicy).toEqual({ "*": [{ action: "approve" }] });
  });

  it("returns null for an unknown name", () => {
    expect(builtinPolicy("bogus", "/x")).toBeNull();
  });

  it("lists the four built-in names", () => {
    expect(builtinPolicyNames()).toEqual(["recommended", "minimal", "with-writes", "approve-all"]);
    expect(BUILTIN_POLICIES).toHaveLength(4);
  });
});

describe("portableBuiltinPolicy", () => {
  const dirsIn = (cwd: string): PolicyDirs => ({
    cwd,
    agentHome: "/home/me/.agency-agent",
    home: "/home/me",
    agencyInstallDir: null,
  });
  const decide = (policy: Policy, effect: string, data: Record<string, unknown>, cwd: string) =>
    checkPolicyExplicit(policy, { effect, message: "m", data, origin: "std::fs" }, dirsIn(cwd))
      ?.type ?? "propagate";

  it("portable with-writes approves writes, removes and git in whatever folder the run is in", () => {
    const policy = portableBuiltinPolicy("with-writes")!;
    for (const cwd of ["/work/a", "/work/b"]) {
      expect(decide(policy, "std::write", { dir: `${cwd}/src`, filename: "x" }, cwd)).toBe(
        "approve",
      );
      expect(decide(policy, "std::remove", { target: `${cwd}/x` }, cwd)).toBe("approve");
      expect(decide(policy, "std::move", { src: `${cwd}/x`, dest: `${cwd}/y` }, cwd)).toBe(
        "approve",
      );
      expect(decide(policy, "std::git::commit", { cwd }, cwd)).toBe("approve");
    }
    expect(decide(policy, "std::write", { dir: "/elsewhere", filename: "x" }, "/work/a")).not.toBe(
      "approve",
    );
    expect(decide(policy, "std::remove", { target: "/elsewhere/x" }, "/work/a")).not.toBe(
      "approve",
    );
  });

  it("portable minimal, recommended and approve-all equal the built-ins", () => {
    for (const name of ["minimal", "recommended", "approve-all"]) {
      expect(portableBuiltinPolicy(name)).toEqual(builtinPolicy(name, "/x"));
    }
  });

  it("portableBuiltinPolicy of an unknown name is null", () => {
    expect(portableBuiltinPolicy("nope")).toBeNull();
  });
});

// `agency agent --policy with-writes` builds the policy with the run's
// folder as `baseDir`. Built on `.`, the home-folder guard covers a run in
// `~`: no write to `~/.ssh` or the agent home is approved.
describe("with-writes in a run started in the home folder", () => {
  const home: PolicyDirs = {
    cwd: "/home/me",
    agentHome: "/home/me/.agency-agent",
    home: "/home/me",
    agencyInstallDir: null,
  };
  const write = (dir: string, filename: string) => ({
    effect: "std::write",
    message: "m",
    data: { dir, filename },
    origin: "std::fs",
  });
  const decide = (dir: string, filename: string) =>
    checkPolicyExplicit(builtinPolicy("with-writes", "/home/me")!, write(dir, filename), home)
      ?.type ?? "propagate";

  it("builtinPolicy builds with-writes on `.`, whatever folder it is given", () => {
    expect(builtinPolicy("with-writes", "/home/me")).toEqual(portableBuiltinPolicy("with-writes"));
  });

  it("does not approve a write to ~/.ssh/authorized_keys", () => {
    expect(decide("/home/me/.ssh", "authorized_keys")).not.toBe("approve");
  });

  it("does not approve a write to the agent home's settings.json", () => {
    expect(decide("/home/me/.agency-agent", "settings.json")).not.toBe("approve");
  });

  it("still approves a write in a project folder under the home folder", () => {
    expect(decide("/home/me/code/proj/src", "a.ts")).toBe("approve");
  });
});
