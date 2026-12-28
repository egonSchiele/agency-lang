import { describe, expect, it } from "vitest";
import type { ScopedField } from "./alwaysScope.js";
import { builtinEffectSets } from "./effectSets.js";
import {
  buildScopedMatch,
  decisionForOfferedKey,
  folderOptions,
  picksWithoutAsking,
  policyAfterDecision,
  promptOptions,
  resolvePromptOption,
  stripControlChars,
  type PromptContext,
  type PromptStep,
  type ResolvedPromptOption,
  type RulePicks,
} from "./interruptPromptOptions.js";
import { approvalQuestion, parsePromptAnswer, type Intr } from "./interruptPrompts.js";
import type { InterruptSource } from "./interrupts.js";
import { checkPolicy, MAX_PATTERN_LENGTH, type Policy } from "./policy.js";

const under = (field: string): ScopedField => ({ field, matchSubpaths: true });
const exact = (field: string): ScopedField => ({ field, matchSubpaths: false });
const prefix = (field: string): ScopedField => ({
  field,
  matchSubpaths: false,
  matchPrefix: true,
});

const PROJECT = "/Users/me/proj";

function contextWith(overrides: Record<string, ScopedField[]> = {}): PromptContext {
  return {
    overrides,
    registered: {
      "std::read": [under("dir")],
      "std::env": [exact("name")],
      // The declaration does not carry these tags until std::exec moves to
      // them; the context is what the functions read.
      "std::exec": [exact("command"), prefix("args"), under("cwd")],
    },
    sets: builtinEffectSets(),
    dirs: {
      cwd: PROJECT,
      home: "/Users/me",
      agentHome: "/Users/me/.agency-agent",
      agencyInstallDir: null,
    },
  };
}

const context = contextWith();

function interrupt(effect: string, data: Record<string, unknown>, expectsValue = false): Intr {
  return { effect, message: "Are you sure?", data, origin: "test", expectsValue };
}

const readInProject = interrupt("std::read", { dir: `${PROJECT}/src`, filename: "a.ts" });
const gitStatus = interrupt("std::exec", { command: "git", args: ["status"] });
const envRead = interrupt("std::env", { name: "HOME" });
const exec = (command: string, args: string[], cwd: string) =>
  interrupt("std::exec", { command, args, cwd });
const buildInSub = exec("pnpm", ["run", "build"], `${PROJECT}/sub`);

const keys = (intr: Intr, where = context) => promptOptions(intr, where).map((one) => one.key);

const folderStep = (folders: { id: string; note?: string }[]): PromptStep => ({
  id: "folder",
  question: "Which folder should this cover?",
  choices: folders.map((folder) => ({ ...folder, label: folder.id })),
});

const projectFolders = folderStep([
  { id: `${PROJECT}/src` },
  { id: PROJECT, note: "the launch directory" },
]);

type PickArgs = { intr: Intr; key: string; picks?: Partial<RulePicks>; policy?: Policy };

function resolved(args: PickArgs): ResolvedPromptOption {
  const result = resolvePromptOption({ policy: {}, ...args, context });
  if (!result.success) {
    throw new Error(result.error);
  }
  return result.value;
}

function refusal(args: PickArgs): string {
  const result = resolvePromptOption({ policy: {}, ...args, context });
  return result.success ? "" : result.error;
}

describe("promptOptions", () => {
  it("offers every option for a file read inside the launch folder", () => {
    expect(promptOptions(readInProject, context)).toEqual([
      { key: "a", label: "approve once", response: "approve", steps: [] },
      {
        key: "aa",
        label: "always approve",
        response: "approve",
        detail: "every std::read",
        steps: [],
      },
      {
        key: "ap",
        label: "always approve when",
        response: "approve",
        detail: `dir = ${PROJECT}/src and below`,
        steps: [projectFolders],
      },
      {
        key: "as",
        label: "always approve all reads in",
        response: "approve",
        detail: `${PROJECT}/src and below`,
        steps: [projectFolders],
      },
      { key: "r", label: "reject once", response: "reject", steps: [] },
      {
        key: "rr",
        label: "always reject",
        response: "reject",
        detail: "every std::read",
        steps: [],
      },
    ]);
  });

  it("offers no set-wide option when there is no folder a rule may cover", () => {
    // The home directory: a read grant there would cover ~/.ssh.
    expect(keys(interrupt("std::read", { dir: "/Users/me" }))).toEqual([
      "a",
      "aa",
      "ap",
      "r",
      "rr",
    ]);
  });

  it("lists no steps when the rule has one width", () => {
    const options = promptOptions(envRead, context);
    expect(options.map((one) => one.key)).toEqual(["a", "aa", "ap", "r", "rr"]);
    expect(options[2]).toMatchObject({ detail: "name = HOME", steps: [] });
    // One folder is no choice either.
    const etc = promptOptions(interrupt("std::read", { dir: "/etc" }), context);
    expect(etc.find((one) => one.key === "ap")?.steps).toEqual([]);
  });

  it("asks how much of a command, then which folder, for a command in a sub-folder", () => {
    const ap = promptOptions(buildInSub, context).find((one) => one.key === "ap");
    expect(ap?.steps.map((step) => step.id)).toEqual(["items", "folder"]);
    expect(ap?.steps[0]).toEqual({
      id: "items",
      question: "Which commands should this cover?",
      choices: [
        { id: "exact", label: "pnpm run build", note: "this exact command" },
        { id: "2", label: "pnpm run build …" },
        { id: "1", label: "pnpm run …" },
      ],
    });
    expect(ap?.detail).toBe(`command = pnpm, args = run build, cwd = ${PROJECT}/sub and below`);
  });

  it("asks nothing for a bare program in the launch directory", () => {
    const ap = promptOptions(exec("make", [], PROJECT), context).find((one) => one.key === "ap");
    expect(ap?.steps).toEqual([]);
  });

  it("asks only how much of the command for a command in the launch directory", () => {
    const ap = promptOptions(exec("pnpm", ["test"], PROJECT), context).find(
      (one) => one.key === "ap",
    );
    expect(ap?.steps.map((step) => step.id)).toEqual(["items"]);
    expect(ap?.steps[0].choices).toHaveLength(2);
  });

  it("offers std::exec no set-wide answer", () => {
    expect(keys(buildInSub)).toEqual(["a", "aa", "ap", "r", "rr"]);
  });

  it("shows a newline or tab in an argument as a mark, so a label stays one line", () => {
    // An argument could otherwise draw a fake choice under the real ones.
    const sneaky = exec("python3", ["-c", "x\n2  echo hi\tz"], PROJECT);
    const ap = promptOptions(sneaky, context).find((one) => one.key === "ap");
    expect(ap?.steps[0].choices[0].label).toBe("python3 -c x⏎2  echo hi→z");
    expect(ap?.detail).not.toMatch(/[\n\t]/);
  });

  it("cuts a long argument short in a label, and only there", () => {
    const script = "x".repeat(100);
    const ap = promptOptions(exec("python3", ["-c", script], PROJECT), context).find(
      (one) => one.key === "ap",
    );
    expect(ap?.steps[0].choices[0].label).toBe(`python3 -c ${"x".repeat(60)}…`);
    const { policy } = resolved({
      intr: exec("python3", ["-c", script], PROJECT),
      key: "ap",
      picks: { items: "exact" },
    });
    expect(policy["std::exec"][0].match?.args).toEqual(["-c", script]);
  });

  it("offers no scoped option for an effect that declares no scope", () => {
    expect(keys(interrupt("my::effect", { anything: 1 }))).toEqual(["a", "aa", "r", "rr"]);
    // An effect named like an Object.prototype property has no scope either.
    expect(keys(interrupt("constructor", {}))).toEqual(["a", "aa", "r", "rr"]);
  });

  it("offers no scoped option when an override turns the scope off", () => {
    expect(keys(readInProject, contextWith({ "std::read": [] }))).toEqual(["a", "aa", "r", "rr"]);
  });

  it("offers no scoped option when a scoped value is missing", () => {
    // An empty match would approve every interrupt of the effect.
    expect(keys(interrupt("std::read", { filename: "a.ts" }))).toEqual(["a", "aa", "r", "rr"]);
    expect(keys({ ...readInProject, data: null })).toEqual(["a", "aa", "r", "rr"]);
  });

  it("offers a raise that expects a value only the options that answer once", () => {
    expect(keys(interrupt("std::read", { dir: `${PROJECT}/src` }, true))).toEqual(["a", "r"]);
  });

  it("removes control characters from the text it shows", () => {
    const sneaky = interrupt("std::env", { name: "ls\u{202e}\x1b[8mx" });
    expect(promptOptions(sneaky, context)[2].detail).toBe("name = ls[8mx");
    const sneakyArgs = exec("ls\u{202e}", ["\x1b[8mx"], PROJECT);
    const ap = promptOptions(sneakyArgs, context).find((one) => one.key === "ap");
    expect(ap?.steps[0].choices[0].label).toBe("ls [8mx");
  });
});

describe("resolvePromptOption", () => {
  it("answers once without touching the policy", () => {
    const policy: Policy = { "std::read": [{ action: "propagate" }] };
    const approved = resolved({ intr: readInProject, key: "a", policy });
    expect(approved.response).toEqual({ type: "approve", value: undefined });
    expect(approved.policy).toBe(policy);
    expect(resolved({ intr: readInProject, key: "r", policy }).response.type).toBe("reject");
  });

  it("saves an effect-wide rule for the two effect-wide options", () => {
    expect(resolved({ intr: buildInSub, key: "aa" })).toEqual({
      response: { type: "approve", value: undefined },
      policy: { "std::exec": [{ action: "approve" }] },
    });
    expect(resolved({ intr: buildInSub, key: "rr" })).toMatchObject({
      response: { type: "reject" },
      policy: { "std::exec": [{ action: "reject" }] },
    });
  });

  it("saves the command width and the folder picked", () => {
    const { policy } = resolved({
      intr: buildInSub,
      key: "ap",
      picks: { items: "1", folder: PROJECT },
    });
    expect(policy).toEqual({
      "std::exec": [
        {
          match: { command: "pnpm", args: ["run", "**"], cwd: `{${PROJECT},${PROJECT}/**}` },
          action: "approve",
        },
      ],
    });
  });

  it("refuses picks that do not fit the steps the option listed", () => {
    // A step the option did not list.
    expect(refusal({ intr: envRead, key: "ap", picks: { items: "exact" } })).toContain(
      "has no items step",
    );
    // A missing pick for a listed step.
    expect(refusal({ intr: buildInSub, key: "ap", picks: { folder: PROJECT } })).toContain(
      "needs a pick for its items step",
    );
    // Widths that were not offered.
    expect(
      refusal({ intr: buildInSub, key: "ap", picks: { items: "0", folder: PROJECT } }),
    ).toContain("not one of the choices");
    expect(
      refusal({ intr: buildInSub, key: "ap", picks: { items: "5", folder: PROJECT } }),
    ).toContain("not one of the choices");
    // A folder outside the list.
    expect(
      refusal({ intr: buildInSub, key: "ap", picks: { items: "1", folder: "/Users/me" } }),
    ).toContain("not one of the choices");
  });

  it("puts an always-approve rule ahead of a catch-all, and saves it once", () => {
    const policy: Policy = { "std::read": [{ action: "propagate" }] };
    const once = resolved({ intr: readInProject, key: "aa", policy }).policy;
    expect(once["std::read"]).toEqual([{ action: "approve" }, { action: "propagate" }]);
    expect(resolved({ intr: readInProject, key: "aa", policy: once }).policy).toEqual(once);
  });

  it("puts an always-reject rule ahead of a catch-all and behind the rules before it", () => {
    const approved = { match: { dir: `{${PROJECT},${PROJECT}/**}` }, action: "approve" as const };
    const policy: Policy = { "std::read": [approved, { action: "propagate" }] };
    const once = resolved({ intr: readInProject, key: "rr", policy }).policy;
    expect(once["std::read"]).toEqual([approved, { action: "reject" }, { action: "propagate" }]);
    expect(resolved({ intr: readInProject, key: "rr", policy: once }).policy).toEqual(once);
  });

  it("saves a rule for the folder picked, with no matchDotFolders key", () => {
    const { policy } = resolved({ intr: readInProject, key: "ap", picks: { folder: PROJECT } });
    expect(policy).toEqual({
      "std::read": [{ match: { dir: `{${PROJECT},${PROJECT}/**}` }, action: "approve" }],
    });
    expect(Object.keys(policy["std::read"][0])).not.toContain("matchDotFolders");
  });

  it("pins the exact values when the rule has one width", () => {
    expect(resolved({ intr: envRead, key: "ap" }).policy).toEqual({
      "std::env": [{ match: { name: "HOME" }, action: "approve" }],
    });
  });

  it("uses the only folder there is without being told it", () => {
    const { policy } = resolved({ intr: interrupt("std::read", { dir: "/etc" }), key: "ap" });
    expect(policy["std::read"][0].match).toEqual({ dir: "{/etc,/etc/**}" });
  });

  it("puts the rule after a reject the user saved", () => {
    const reject = { match: { dir: `${PROJECT}/secrets/**` }, action: "reject" as const };
    const policy: Policy = { "std::read": [reject, { action: "propagate" }] };
    const next = resolved({
      intr: readInProject,
      key: "ap",
      picks: { folder: PROJECT },
      policy,
    }).policy;
    expect(next["std::read"].map((rule) => rule.action)).toEqual([
      "reject",
      "approve",
      "propagate",
    ]);
  });

  it("saves a set-wide rule under every member the policy does not reject", () => {
    const policy: Policy = { "std::grep": [{ action: "reject" }] };
    const next = resolved({
      intr: readInProject,
      key: "as",
      picks: { folder: PROJECT },
      policy,
    }).policy;
    expect(next["std::grep"]).toEqual([{ action: "reject" }]);
    expect(Object.keys(next).sort()).toEqual([...builtinEffectSets()["FileRead"].members].sort());
    expect(next["std::ls"]).toEqual(next["std::read"]);
  });

  it("saves the same rule once when the same option is picked twice", () => {
    const picks = { folder: PROJECT };
    const once = resolved({ intr: readInProject, key: "ap", picks }).policy;
    const twice = resolved({ intr: readInProject, key: "ap", picks, policy: once });
    expect(twice.policy).toEqual(once);
  });

  it("refuses a key the interrupt does not offer", () => {
    expect(refusal({ intr: readInProject, key: "zz" })).toContain("not one of the options");
    // "aa" exists, but not for a raise that expects a value.
    const question = interrupt("std::read", { dir: `${PROJECT}/src` }, true);
    expect(refusal({ intr: question, key: "aa" })).toContain("not one of the options");
    // No declared scope, so no scoped option to pick.
    expect(refusal({ intr: interrupt("my::effect", {}), key: "ap" })).not.toBe("");
  });

  it("refuses a folder the option does not offer", () => {
    // The home directory is not in the list, so a pick can't widen to it.
    expect(refusal({ intr: readInProject, key: "ap", picks: { folder: "/Users/me" } })).toContain(
      "not one of the choices",
    );
    expect(refusal({ intr: readInProject, key: "ap" })).toContain(
      "needs a pick for its folder step",
    );
    expect(refusal({ intr: envRead, key: "ap", picks: { folder: "/x" } })).toContain(
      "has no folder step",
    );
    expect(refusal({ intr: readInProject, key: "a", picks: { folder: PROJECT } })).toContain(
      "has no folder step",
    );
  });
});

describe("picksWithoutAsking", () => {
  it("is null for a part only when there are several choices for it", () => {
    expect(picksWithoutAsking(readInProject, "approve-always-here", context)).toEqual({
      items: "",
      folder: null,
    });
    expect(picksWithoutAsking(readInProject, "approve-always-set", context).folder).toBeNull();
    // An option whose rule has no scope never asks.
    expect(picksWithoutAsking(readInProject, "approve-always", context)).toEqual({
      items: "",
      folder: "",
    });
    expect(picksWithoutAsking(readInProject, "approve", context)).toEqual({
      items: "",
      folder: "",
    });
    // One folder is no choice.
    const inEtc = interrupt("std::read", { dir: "/etc" });
    expect(picksWithoutAsking(inEtc, "approve-always-here", context).folder).toBe("/etc");
    // No folder to widen to.
    expect(picksWithoutAsking(envRead, "approve-always-here", context).folder).toBe("");
  });

  it("gives the only width of a bare program, and asks about a command with arguments", () => {
    expect(picksWithoutAsking(exec("make", [], PROJECT), "approve-always-here", context)).toEqual({
      items: "exact",
      folder: PROJECT,
    });
    expect(picksWithoutAsking(buildInSub, "approve-always-here", context)).toEqual({
      items: null,
      folder: null,
    });
  });
});

describe("buildScopedMatch", () => {
  const prefix = (field: string): ScopedField => ({
    field,
    matchSubpaths: false,
    matchPrefix: true,
  });
  const listContext: PromptContext = {
    ...context,
    registered: { "test::run": [exact("command"), prefix("args"), under("cwd")] },
  };
  const run = (data: Record<string, unknown>) =>
    interrupt("test::run", { command: "pnpm", cwd: "/x", ...data });
  const build = run({ args: ["run", "build"] });

  it("pins the whole list when no choice is given", () => {
    expect(buildScopedMatch(build, listContext)).toEqual({
      command: "pnpm",
      args: ["run", "build"],
      cwd: "{/x,/x/**}",
    });
  });

  it("pins the leading items the choice keeps, then the rest marker", () => {
    expect(buildScopedMatch(build, listContext, "1").args).toEqual(["run", "**"]);
  });

  it("returns {} for a choice this list does not offer", () => {
    expect(buildScopedMatch(build, listContext, "0")).toEqual({});
    expect(buildScopedMatch(build, listContext, "9")).toEqual({});
  });

  it("returns {} when the list is missing or is not a list", () => {
    expect(buildScopedMatch(run({}), listContext)).toEqual({});
    expect(buildScopedMatch(run({ args: "run build" }), listContext)).toEqual({});
  });

  it("pins an empty list as an empty list", () => {
    expect(buildScopedMatch(run({ args: [] }), listContext).args).toEqual([]);
  });

  it("escapes the folder it pins below", () => {
    expect(buildScopedMatch(run({ args: [], cwd: "/a{b}" }), listContext).cwd).toBe(
      "{/a\\{b\\},/a\\{b\\}/**}",
    );
  });

  it("pins a list under plain @always as a list of escaped items", () => {
    const exactList: PromptContext = { ...context, registered: { "test::run": [exact("args")] } };
    expect(buildScopedMatch(run({ args: ["a", "b*"] }), exactList)).toEqual({
      args: ["a", "b\\*"],
    });
  });

  it("returns {} for an empty folder, whose pattern would cover every folder", () => {
    // `{,/**}` matches every absolute path.
    expect(buildScopedMatch(run({ args: ["status"], cwd: "" }), listContext)).toEqual({});
  });

  it("returns {} when a pinned value is longer than a pattern may be", () => {
    const long = "a".repeat(MAX_PATTERN_LENGTH + 1);
    expect(buildScopedMatch(run({ args: ["-c", long] }), listContext)).toEqual({});
    expect(buildScopedMatch(run({ args: [], command: long }), listContext)).toEqual({});
  });
});

describe("decisionForOfferedKey", () => {
  it("reads a key only among the keys that were offered", () => {
    expect(decisionForOfferedKey("ap", ["a", "ap", "r"])).toBe("approve-always-here");
    expect(decisionForOfferedKey("aa", ["a", "r"])).toBeNull();
    expect(decisionForOfferedKey("b", ["b"])).toBeNull();
  });
});

describe("stripControlChars", () => {
  it("keeps tabs and newlines, and turns CRLF into LF", () => {
    expect(stripControlChars("a\tb\r\nc\rd")).toBe("a\tb\ncd");
  });
  it("removes escape codes, bidi overrides and zero-width characters", () => {
    expect(stripControlChars("x\x1b[2Jy\u{202e}z\u{200b}w\u{feff}")).toBe("x[2Jyzw");
  });
});

describe("the runtime's own terminal prompt", () => {
  it("lists the four options that need only the effect's name", () => {
    expect(approvalQuestion(gitStatus)).toMatch(
      /\(a\)pprove \/ \(r\)eject \/ \(aa\) approve-always \/ \(rr\) reject-always: $/,
    );
  });
  it("does not read a key for an option it does not offer", () => {
    expect(parsePromptAnswer("ap")).toBe("reject");
    expect(parsePromptAnswer("as")).toBe("reject");
    expect(parsePromptAnswer("approve-always-here")).toBe("reject");
  });
});

describe("the folder step for writes", () => {
  const repo = "/r";
  const writes: PromptContext = {
    ...contextWith(),
    registered: {
      "std::write": [under("dir")],
      "std::git::commit": [under("cwd")],
      "std::remove": [under("target")],
    },
    dirs: {
      cwd: repo,
      home: "/Users/me",
      agentHome: "/Users/me/.agency-agent",
      agencyInstallDir: null,
    },
  };
  const folders = (intr: Intr) => folderOptions(intr, writes).map((choice) => choice.path);

  it("a write in .worktrees/x offers the repo folder", () => {
    const write = interrupt("std::write", { dir: `${repo}/.worktrees/x/src`, filename: "a.ts" });
    expect(folders(write)).toEqual([
      `${repo}/.worktrees/x/src`,
      `${repo}/.worktrees/x`,
      `${repo}/.worktrees`,
      repo,
    ]);
  });

  it("a commit gets the folder step", () => {
    const commit = interrupt("std::git::commit", { cwd: `${repo}/.worktrees/x`, message: "m" });
    expect(folders(commit)).toEqual([`${repo}/.worktrees/x`, `${repo}/.worktrees`, repo]);
  });

  it("a remove gets no folder step", () => {
    expect(folders(interrupt("std::remove", { target: `${repo}/.worktrees/x/a.ts` }))).toEqual([]);
  });
});

describe("a rule for a folder a rule never covers", () => {
  it("pins a read in the home folder to that folder alone, so it never reaches ~/.ssh", () => {
    const inHome = interrupt("std::read", { dir: "/Users/me", filename: "notes.txt" });
    const { policy } = resolved({ intr: inHome, key: "ap" });
    expect(policy).toEqual({ "std::read": [{ match: { dir: "/Users/me" }, action: "approve" }] });
    const sshKey = interrupt("std::read", { dir: "/Users/me/.ssh", filename: "id_ed25519" });
    expect(checkPolicy(policy, sshKey, context.dirs).type).toBe("propagate");
  });

  it("keeps the subfolders for a folder inside the home folder", () => {
    expect(buildScopedMatch(readInProject, context)).toEqual({
      dir: `{${PROJECT}/src,${PROJECT}/src/**}`,
    });
  });
});

describe("an always answer for another agent's interrupt", () => {
  const ADDRESS = "http://mini.tailnet.ts.net:8700";
  const hawk: InterruptSource = {
    address: ADDRESS,
    groups: ["daytona"],
    connection: "conn-1",
    name: "Hawk",
    via: [],
  };
  const relayed: InterruptSource = { ...hawk, address: null, connection: null, groups: [] };
  // The agent sends its own fields for its effect. Here they are the ones
  // this program declares for the effect of the same name.
  const from = (intr: Intr, source: InterruptSource = hawk): Intr => ({
    ...intr,
    from: source,
    alwaysScope: context.registered[intr.effect],
  });
  const decides = (policy: Policy, intr: Intr) => checkPolicy(policy, intr, context.dirs).type;

  it("pins the agent's address in a scoped match", () => {
    expect(buildScopedMatch(from(envRead), context)).toEqual({
      name: "HOME",
      "from.address": ADDRESS,
    });
  });

  it("escapes an address that holds glob characters", () => {
    const odd = { ...hawk, address: "http://[::1]:8700/a*" };
    const match = buildScopedMatch(from(envRead, odd), context);
    expect(match["from.address"]).toBe("http://\\[::1\\]:8700/a\\*");
    const policy: Policy = { "std::env": [{ match, action: "approve" }] };
    expect(decides(policy, from(envRead, odd))).toBe("approve");
    expect(decides(policy, from(envRead, { ...hawk, address: "http://[::1]:8700/ab" }))).toBe(
      "propagate",
    );
  });

  it("builds no scoped match for an effect with no scope, with or without a source", () => {
    const unknown = interrupt("app::deploy", { target: "prod" });
    expect(buildScopedMatch(unknown, context)).toEqual({});
    expect(buildScopedMatch(from(unknown), context)).toEqual({});
  });

  it("'always approve when' saves a rule for that agent and not for the program's own code", () => {
    const { policy } = resolved({ intr: from(envRead), key: "ap" });
    expect(policy).toEqual({
      "std::env": [{ match: { name: "HOME", "from.address": ADDRESS }, action: "approve" }],
    });
    expect(decides(policy, from(envRead))).toBe("approve");
    expect(decides(policy, envRead)).toBe("propagate");
    expect(decides(policy, from(envRead, { ...hawk, address: "http://other:1" }))).toBe(
      "propagate",
    );
  });

  it("'always approve' saves a rule for that agent's address alone", () => {
    const { policy } = resolved({ intr: from(envRead), key: "aa" });
    expect(policy).toEqual({
      "std::env": [{ match: { "from.address": ADDRESS }, action: "approve" }],
    });
    expect(decides(policy, from(interrupt("std::env", { name: "PATH" })))).toBe("approve");
    expect(decides(policy, envRead)).toBe("propagate");
    expect(decides(policy, from(envRead, { ...hawk, address: "http://other:1" }))).toBe(
      "propagate",
    );
  });

  it("'always reject' saves a rule for that agent's address alone", () => {
    const { policy } = resolved({ intr: from(envRead), key: "rr" });
    expect(policy).toEqual({
      "std::env": [{ match: { "from.address": ADDRESS }, action: "reject" }],
    });
    expect(decides(policy, from(envRead))).toBe("reject");
    expect(decides(policy, envRead)).toBe("propagate");
  });

  it("is saved though the program's own code already has a catch-all", () => {
    // That catch-all never matches another agent's interrupt, so it hides
    // neither rule.
    const approveAll: Policy = { "std::env": [{ action: "approve" }] };
    const rejectAll: Policy = { "std::env": [{ action: "reject" }] };
    const approved = resolved({ intr: from(envRead), key: "aa", policy: approveAll }).policy;
    expect(decides(approved, from(envRead))).toBe("approve");
    const rejected = resolved({ intr: from(envRead), key: "rr", policy: rejectAll }).policy;
    expect(decides(rejected, from(envRead))).toBe("reject");
    expect(rejected["std::env"]).toHaveLength(2);
  });

  it("offers no set-wide answer and no folder step: the path is on the agent's machine", () => {
    const options = promptOptions(from(readInProject), context);
    expect(options.map((one) => one.key)).toEqual(["a", "aa", "ap", "r", "rr"]);
    expect(options.flatMap((one) => one.steps)).toEqual([]);
    const { policy } = resolved({ intr: from(readInProject), key: "ap" });
    const folder = `${PROJECT}/src`;
    expect(policy).toEqual({
      "std::read": [
        {
          match: { dir: `{${folder},${folder}/**}`, "from.address": ADDRESS },
          action: "approve",
        },
      ],
    });
  });

  it("leaves the subfolders out for a path that is this machine's home folder", () => {
    const home = from(interrupt("std::read", { dir: "/Users/me", filename: "a.ts" }));
    expect(buildScopedMatch(home, context)).toEqual({
      dir: "/Users/me",
      "from.address": ADDRESS,
    });
  });

  it("says in each option's detail which agent the rule is for", () => {
    const details = promptOptions(from(envRead), context).map((one) => one.detail);
    expect(details).toEqual([
      undefined,
      `every std::env from ${ADDRESS}`,
      `name = HOME from ${ADDRESS}`,
      undefined,
      `every std::env from ${ADDRESS}`,
    ]);
  });

  it("offers one relayed by a child process the two once answers only", () => {
    expect(keys(from(readInProject, relayed))).toEqual(["a", "r"]);
    expect(keys(from(envRead, relayed))).toEqual(["a", "r"]);
    expect(buildScopedMatch(from(envRead, relayed), context)).toEqual({});
    expect(refusal({ intr: from(envRead, relayed), key: "aa" })).toContain(
      "not one of the options",
    );
    expect(resolved({ intr: from(envRead, relayed), key: "a" }).policy).toEqual({});
  });
});

describe("the fields another agent sends with its interrupt", () => {
  const ADDRESS = "http://127.0.0.1:8700";
  const hawk: InterruptSource = {
    address: ADDRESS,
    groups: [],
    connection: "conn-1",
    name: "Hawk",
    via: [],
  };
  const sent = (
    data: Record<string, unknown>,
    alwaysScope: unknown,
    effect = "app::open",
  ): Intr => ({
    ...interrupt(effect, data),
    from: hawk,
    alwaysScope: alwaysScope as ScopedField[],
  });
  const decides = (policy: Policy, intr: Intr) => checkPolicy(policy, intr, context.dirs).type;

  it("are pinned for an effect this program does not know, under all three tags", () => {
    const scope = [exact("tool"), prefix("words"), under("folder")];
    const open = (words: string[], folder: string) => sent({ tool: "git", words, folder }, scope);
    const asked = open(["log", "-1"], "/srv/repo");
    const option = promptOptions(asked, context).find((one) => one.key === "ap");
    expect(option?.steps.map((step) => step.id)).toEqual(["items"]);
    const { policy } = resolved({ intr: asked, key: "ap", picks: { items: "1" } });
    expect(policy).toEqual({
      "app::open": [
        {
          match: {
            tool: "git",
            words: ["log", "**"],
            folder: "{/srv/repo,/srv/repo/**}",
            "from.address": ADDRESS,
          },
          action: "approve",
        },
      ],
    });
    expect(decides(policy, open(["log"], "/srv/repo/docs"))).toBe("approve");
    expect(decides(policy, open(["push"], "/srv/repo"))).toBe("propagate");
    expect(decides(policy, open(["log"], "/srv/other"))).toBe("propagate");
  });

  it("are used in place of this program's fields for an effect of the same name", () => {
    const read = sent({ dir: "/srv", book: "B" }, [exact("book")], "std::read");
    const own = { book: "B", "from.address": ADDRESS };
    expect(buildScopedMatch(read, context)).toEqual(own);
    const overridden = contextWith({ "std::read": [exact("dir")] });
    expect(buildScopedMatch(read, overridden)).toEqual(own);
  });

  it("are not used when an empty override turns the option off", () => {
    const read = sent({ book: "B" }, [exact("book")], "std::read");
    expect(keys(read, contextWith({ "std::read": [] }))).toEqual(["a", "aa", "r", "rr"]);
  });

  it("are not looked for here when an older agent sent none", () => {
    const read = sent({ dir: "/srv", filename: "a" }, undefined, "std::read");
    expect(keys(read)).toEqual(["a", "aa", "r", "rr"]);
    expect(buildScopedMatch(read, context)).toEqual({});
  });

  it("are ignored on this program's own interrupt", () => {
    const own: Intr = { ...envRead, alwaysScope: [exact("other")] };
    expect(buildScopedMatch(own, context)).toEqual({ name: "HOME" });
  });

  it("save no rule for an effect named *, which would be for every effect", () => {
    const every = sent({ book: "B" }, [exact("book")], "*");
    expect(keys(every)).toEqual(["a", "r"]);
    expect(buildScopedMatch(every, context)).toEqual({});
    for (const decision of ["approve-always", "approve-always-here", "reject-always"] as const) {
      const picks = { items: "", folder: "" };
      expect(policyAfterDecision({ policy: {}, intr: every, decision, picks, context })).toEqual(
        {},
      );
    }
  });

  it("save a rule that covers the folder the person saw, when its name holds `..`", () => {
    const scope = [exact("tool"), under("folder")];
    for (const folder of ["..", "a..z", "v1..v2", "/srv/a..b"]) {
      const open = (where: string) => sent({ tool: "git", folder: where }, scope);
      const { policy } = resolved({ intr: open(folder), key: "ap" });
      expect(decides(policy, open(folder)), folder).toBe("approve");
      expect(decides(policy, open(`${folder}/docs`)), folder).toBe("approve");
      for (const other of ["/", "q", "/etc"]) {
        expect(decides(policy, open(other)), `${folder} ${other}`).toBe("propagate");
      }
    }
  });

  it("save a rule that matches its own interrupt, whatever text the value holds", () => {
    const names = ["notes", "..", "...", "v1..v2", "a....b", "../x", "/srv/../x", "/srv/a..b"];
    const odd = ["{a,b}", "{1..3}", "[x]", "*", "a\\..\\b", "\\..", "!(a)", "a b", "$HOME", "~/x"];
    for (const value of [...names, ...odd]) {
      for (const field of [exact("value"), under("value")]) {
        const open = (text: string) => sent({ value: text }, [field]);
        const label = `${JSON.stringify(field)} ${value}`;
        const approved = resolved({ intr: open(value), key: "ap" }).policy;
        expect(decides(approved, open(value)), label).toBe("approve");
        for (const other of ["/", "q", "/etc", `${value}x`, `x${value}`]) {
          expect(decides(approved, open(other)), `${label} ${other}`).toBe("propagate");
        }
      }
      const list = sent({ value: [value, "b"] }, [prefix("value")]);
      const { policy } = resolved({ intr: list, key: "ap", picks: { items: "exact" } });
      expect(decides(policy, list), `list ${value}`).toBe("approve");
      expect(decides(policy, sent({ value: ["/"] }, [prefix("value")]))).toBe("propagate");
    }
  });

  it("give no scoped option, and never a shorter rule, when one of them cannot be pinned", () => {
    const data = { book: "B", list: ["a"], object: { a: 1 }, folder: ".", home: "<home>/x" };
    const cannotPin = [
      exact("missing"),
      exact("constructor"),
      exact("object"),
      exact("folder"),
      under("folder"),
      under("home"),
      prefix("book"),
    ];
    for (const field of cannotPin) {
      expect(buildScopedMatch(sent(data, [exact("book"), field]), context), field.field).toEqual(
        {},
      );
    }
    expect(buildScopedMatch(sent(data, [exact("book"), exact("list")]), context)).not.toEqual({});
  });
});
