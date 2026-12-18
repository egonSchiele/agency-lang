import {
  AGENCY_INSTALL_DIR_PLACEHOLDER as INSTALL,
  AGENT_HOME_PLACEHOLDER as AGENT_HOME,
  HOME_PLACEHOLDER as HOME,
  type Policy,
  type PolicyRule,
  escapeGlob,
  REST_OF_LIST,
} from "./policy.js";

/** Read-only `agency` subcommands the code agent runs via its exec-based
 *  `agencyCli` tool. Matched on the program and its first argument, with
 *  any arguments after it (no shell chaining). `agencyCli` starts the
 *  program for these alone: any other (lint, compile, ...) has no rule
 *  here, so it goes through the shell tool, which can plan it. */
export const AGENCY_SAFE_SUBCOMMANDS = [
  "parse",
  "ast",
  "typecheck",
  "tc",
  "help",
  "preprocess",
  "definition",
  "diagnostics",
  "doc",
  "effects",
  "literate",
];

function agencyExecApproveRules(): PolicyRule[] {
  return AGENCY_SAFE_SUBCOMMANDS.map((sub) => ({
    match: { command: "agency", args: [sub, REST_OF_LIST] },
    action: "approve" as const,
  }));
}

const approve: PolicyRule[] = [{ action: "approve" }];

// The agent's scratch folders. Each run of the agent makes its own folder
// under `<agent-home>/scratch` and names it to the model as the place for
// temporary files, so that a build log or a PR body need not go to
// `/tmp`, which is shared with every other program. Nothing reads these
// folders as configuration or code, unlike the rest of the home, so file
// work in them is approved.
//
// The rules match a folder below `scratch` and everything in it, never
// `scratch` itself. A run knows its own folder's name, a timestamp and a
// random number, from its prompt. Finding another run's folder means
// listing or searching `scratch`, and that asks. So does `rm -r` of it.
const AGENT_SCRATCH_DIRS = [`${AGENT_HOME}/scratch/*`, `${AGENT_HOME}/scratch/*/**`];
const AGENT_SCRATCH_SCOPE = `{${AGENT_SCRATCH_DIRS.join(",")}}`;

// Where the read-only file tools may look without asking. The launch
// directory. The agency install itself, because the agent's docs tools
// (`agencyGuide` and friends) and bundled skills are plain reads of
// shipped files. Three directories of the agent home: the skills and
// tools it has learned, and its memory. And the scratch folders above.
//
// The home as a whole is deliberately not in scope. `sessions/` and
// `history` hold earlier conversations, often from other projects, and
// these rules also cover `std::grep`, `std::glob`, and `std::ls`, which
// search a whole tree. With the home in scope, text injected into one
// project could have the agent grep every earlier conversation and put
// what it found into a web search, which this same policy approves, and
// the user would not be asked at any step. `scratch` itself is left out
// for the same reason: it holds the temporary files of earlier runs.
//
// All of these are placeholders the matcher expands at match time
// (`.` to the process cwd, `<agency>` to the package root,
// `<agent-home>` to the agent home, see
// docs/dev/agents/approval-policies.md), so a saved copy of this policy
// keeps meaning "wherever the agent runs, wherever agency is installed
// now". Reads anywhere else fall through: a prompt in an interactive
// session, an automatic rejection in a headless one.
const AGENT_HOME_READ_DIRS = ["skills", "tools", "memory"]
  .flatMap((name) => [`${AGENT_HOME}/${name}`, `${AGENT_HOME}/${name}/**`])
  .concat(AGENT_SCRATCH_DIRS)
  .join(",");

/** Approve file work in the agent's scratch folder, matched on `field`:
 *  `dir` for a write, an edit, and a mkdir, `target` for a remove. */
function agentScratchApprove(field: string): PolicyRule[] {
  return [{ match: { [field]: AGENT_SCRATCH_SCOPE }, action: "approve" }];
}

// Claude Code skill folders: the personal one in the user's home, and the
// launch directory's own project folder. `./**` reaches the project one
// too, except in a run launched in the home folder, where a `.` rule does
// not reach dot folders; naming it keeps it readable there. A project
// folder in a parent directory is not covered, so reading one of its
// skills still asks. This does not put the home in scope: the rule names
// `.claude/skills` only.
const CLAUDE_SKILL_READ_DIRS = [
  `${HOME}/.claude/skills`,
  `${HOME}/.claude/skills/**`,
  "./.claude/skills",
  "./.claude/skills/**",
].join(",");

export function readScopeRules(): PolicyRule[] {
  return [
    { match: { dir: "{.,./**}" }, action: "approve" },
    { match: { dir: `{${INSTALL}/stdlib/**,${INSTALL}/dist/**}` }, action: "approve" },
    { match: { dir: `{${AGENT_HOME_READ_DIRS}}` }, action: "approve" },
    { match: { dir: `{${CLAUDE_SKILL_READ_DIRS}}` }, action: "approve" },
  ];
}

// The agent's own settings file, read by name. Only `std::read` gets it:
// the tree-searching effects carry no filename, so a rule that names one
// cannot match them.
//
// Writing it is left to the prompt on purpose. settings.json decides
// what the next agent start runs: an `mcpServers` entry is a command,
// which `maybeLoadMcp` hands to the mcp package and the next start
// spawns, and `loadSettings` does not sanitize that field. A rule
// approving the write would let text injected into one project write
// the agent a command to run, with the user asked at no step. `/model`
// and `/preset` therefore ask before they save, like any other write.
//
// Three things beside the file are the same kind of hole, which is why
// no rule covers the directory either:
//
//   - policy.json, session-policy.json and session-policies/**. They are
//     this policy. An agent that can rewrite them can grant itself
//     anything. `ownPolicyFileRules` keeps with-writes from approving
//     them too.
//   - skills/**. A skill enters through `designSkill`'s review.
//   - tools/**. Same, through the toolbox's review and save gates.
function settingsReadRule(): PolicyRule[] {
  return [{ match: { dir: AGENT_HOME, filename: "settings.json" }, action: "approve" }];
}

// The toolbox working in its own directories under the agent home:
// runTool's use count in a tool's meta.json, the staging directory a
// draft is built in, and the draft's own files. Each is an effect of its
// own, never a std::write or std::mkdir rule on the file;
// docs/dev/agents/approval-policies.md says why. The draft's files are
// approved because writing them decides nothing: the user sees the
// finished draft at std::toolbox::review and says yes or no to it at
// std::toolbox::save, and both of those are left to the prompt.
function toolboxHousekeepingRules(): PolicyRule[] {
  return [{ match: { dir: `${AGENT_HOME}/tools/**` }, action: "approve" }];
}

export const minimalAutoApprovePolicy: Policy = {
  "std::memory::remember": approve,
  "std::memory::forget": approve,
  "std::memory::recall": approve,
  "std::memory::enableMemory": approve,
  "std::memory::disableMemory": approve,
  "std::exec": agencyExecApproveRules(),
};

// A GET of a public https page through std::http reads the web, the same
// class of action as the web searches and Wikipedia lookups below, and
// the one the research agent needs on every source. Three fields of the
// effect bound it: a POST, PUT, PATCH, or DELETE sends something; plain
// http is where local dev servers and the cloud metadata address live;
// and `network` is "local" for loopback, private, link-local, and
// carrier-grade NAT hosts (`networkOf` in lib/stdlib/http.ts), which a
// search could never reach, so neither should an approved fetch. Anything else still asks.
// docs/dev/agents/approval-policies.md says what this does and does not
// widen.
function webReadRules(): PolicyRule[] {
  return [
    { match: { method: "{GET,HEAD}", scheme: "https", network: "public" }, action: "approve" },
  ];
}

// `WIKIDATA_USER_AGENT` (stdlib/data/wikidata.agency), `SEC_USER_AGENT`
// (stdlib/data/finance/edgar.agency) and `FRED_API_KEY`
// (stdlib/data/finance/fred.agency), as one glob.
const CONNECTOR_VARIABLES = "{WIKIDATA_USER_AGENT,SEC_USER_AGENT,FRED_API_KEY}";

export const recommendedAutoApprovePolicy: Policy = {
  ...minimalAutoApprovePolicy,
  // A sandboxed subprocess: the code it runs raises its own effects back
  // through this same policy, so approving the launch grants nothing more.
  // That holds when the parent answers every interrupt, as
  // `cliPolicyHandler` does. A parent with a run policy is silent where no
  // rule matches, and the child's own `with approve` then stands, unless
  // the parent set `sandbox.unansweredChildInterrupts` to "propagate".
  "std::run": approve,
  // A shell line whose commands read no file and change nothing, such as
  // `pwd`, with every word known before it runs (stdlib/safeBash.agency).
  "std::bash::readonly": approve,
  // Running a command outside the host's shell sandbox, which the model
  // asks for after a sandboxed run failed. The command's own questions
  // still follow. Safe Bash approves it itself, but that wins only when
  // every other handler is silent: the run's policy handler is, while
  // `checkPolicy` and `cliPolicyHandler` ask or reject when no rule
  // matches. This rule makes `recommended` approve it under all three.
  "std::bash::outsideSandbox": approve,
  // Variables that hold no secret. The rule answers the `env` tool and a
  // shell line that expands one (`echo $HOME`), which ask the same question.
  "std::env": [
    {
      match: { name: "{HOME,PWD,USER,LOGNAME,SHELL,TERM,LANG,TMPDIR,PATH,HOSTNAME}" },
      action: "approve",
    },
    // The variables the data connectors read for themselves: two
    // user-agent strings and FRED's free key. Each connector approves its
    // own read, but that counts only while every other handler is silent,
    // and not at all in a child of a program that sends on what it has no
    // answer for (`sandbox.unansweredChildInterrupts`). Two of the reads
    // run when the module loads, where code cannot pause to ask. With the
    // rule, any code in the run may read these three.
    { match: { name: CONNECTOR_VARIABLES }, action: "approve" },
  ],
  // `writeSettingsFile` creates the agent home when it is missing. An
  // empty directory decides nothing, and the write into it still asks.
  "std::mkdir": [{ match: { dir: AGENT_HOME }, action: "approve" }, ...agentScratchApprove("dir")],
  // The only writes approved are in the agent's scratch folder.
  "std::write": agentScratchApprove("dir"),
  "std::writeBinary": agentScratchApprove("dir"),
  "std::edit": agentScratchApprove("dir"),
  "std::remove": agentScratchApprove("target"),
  "std::read": [...readScopeRules(), ...settingsReadRule()],
  "std::readBinary": readScopeRules(),
  "std::ls": readScopeRules(),
  "std::glob": readScopeRules(),
  "std::grep": readScopeRules(),
  "std::wikipedia::search": approve,
  "std::wikipedia::summary": approve,
  "std::wikipedia::article": approve,
  "std::http::fetch": webReadRules(),
  "std::http::fetchJSON": webReadRules(),
  "std::http::fetchMarkdown": webReadRules(),
  "std::weather": approve,
  "std::search": approve,
  "std::tavilySearch": approve,
  // A scan reads every skill, command, or tool file under a directory,
  // so it takes the read scope.
  "std::skills::skillsDir": readScopeRules(),
  "std::skills::commandsDir": readScopeRules(),
  "std::toolbox::scan": readScopeRules(),
  "std::toolbox::recordUse": toolboxHousekeepingRules(),
  "std::toolbox::writeFile": toolboxHousekeepingRules(),
  "std::toolbox::createStaging": toolboxHousekeepingRules(),
  "std::toolbox::removeStaging": toolboxHousekeepingRules(),
  "std::toolbox::removeStagedFile": toolboxHousekeepingRules(),
  "std::notify": approve,
  "std::clipboardCopy": approve,
  "std::git::status": approve,
  "std::git::log": approve,
  "std::git::diff": approve,
  "std::git::show": approve,
  "std::git::branchList": approve,
  "std::git::remoteList": approve,
  "std::git::blame": approve,
  "std::git::stashList": approve,
  // GitHub reads through the user's own token: the same class of action as
  // the git reads above and the web lookups. Every std::github write is left
  // out, so it prompts the way std::git::commit and std::write do.
  "std::github::prGet": approve,
  "std::github::prList": approve,
  "std::github::prDiff": approve,
  "std::github::prFiles": approve,
  "std::github::prReviewList": approve,
  "std::github::prReviewCommentList": approve,
  "std::github::prChecks": approve,
  "std::github::issueGet": approve,
  "std::github::issueList": approve,
  "std::github::issueCommentList": approve,
  "std::github::issueSearch": approve,
  "std::github::runGet": approve,
  "std::github::runLog": approve,
  "std::github::runJobs": approve,
  "std::github::runList": approve,
  "std::github::checkRunAnnotations": approve,
};

// Glob matching a directory and everything under it — same convention
// std::policy's buildScopedMatch uses for "approve-always-here". `baseDir` is
// escaped so only the brace/`**` in THIS pattern are treated as globs.
function dirScope(baseDir: string): string {
  const b = escapeGlob(baseDir);
  return `{${b},${b}/**}`;
}

// The agent's own policy files, left to the prompt ahead of with-writes'
// scope. That scope reaches them when the agent home is inside `baseDir`:
// AGENCY_AGENT_HOME set to a folder in the project, or the agent run from
// the home itself. `policies/` holds the named policies
// (`agentPolicyLibrary.ts`) and their meta files.
const OWN_POLICY_FOLDERS = ["session-policies", "policies"].flatMap((folder) => [
  `${AGENT_HOME}/${folder}`,
  `${AGENT_HOME}/${folder}/**`,
]);

function ownPolicyFileRules(): PolicyRule[] {
  return [
    {
      match: { dir: AGENT_HOME, filename: "{policy.json,session-policy.json}" },
      action: "propagate",
    },
    {
      match: { dir: `{${OWN_POLICY_FOLDERS.join(",")}}` },
      action: "propagate",
    },
  ];
}

// The same files for the effects that name a whole path: a remove's
// `target`, a copy's `dest`, a move's `src` and `dest`. The home itself is
// listed too, since a remove or a move of it takes the files with it, and a
// copy of a folder onto it can replace them.
const OWN_POLICY_PATHS = `{${[
  AGENT_HOME,
  `${AGENT_HOME}/policy.json`,
  `${AGENT_HOME}/session-policy.json`,
  ...OWN_POLICY_FOLDERS,
].join(",")}}`;

function ownPolicyPathRules(fields: string[]): PolicyRule[] {
  return fields.map((field): PolicyRule => ({
    match: { [field]: OWN_POLICY_PATHS },
    action: "propagate",
  }));
}

// `recommended` plus mutating file-system and git-write effects, each
// scoped to `baseDir` and its children. Matched on each effect's path
// field: `dir` (write/edit/mkdir), `target` (remove), `src`+`dest`
// (copy/move), `cwd` (git).
export function withWritesPolicy(baseDir: string): Policy {
  const scope = dirScope(baseDir);
  const dirRule: PolicyRule[] = [
    ...ownPolicyFileRules(),
    ...agentScratchApprove("dir"),
    { match: { dir: scope }, action: "approve" },
  ];
  const cwdRule: PolicyRule[] = [{ match: { cwd: scope }, action: "approve" }];
  return {
    ...recommendedAutoApprovePolicy,
    "std::write": dirRule,
    "std::writeBinary": dirRule,
    "std::edit": dirRule,
    "std::mkdir": [
      ...ownPolicyFileRules(),
      { match: { dir: AGENT_HOME }, action: "approve" },
      ...agentScratchApprove("dir"),
      { match: { dir: scope }, action: "approve" },
    ],
    "std::remove": [
      ...ownPolicyPathRules(["target"]),
      ...agentScratchApprove("target"),
      { match: { target: scope }, action: "approve" },
    ],
    "std::copy": [
      ...ownPolicyPathRules(["dest"]),
      { match: { src: scope, dest: scope }, action: "approve" },
    ],
    "std::move": [
      ...ownPolicyPathRules(["src", "dest"]),
      { match: { src: scope, dest: scope }, action: "approve" },
    ],
    "std::git::add": cwdRule,
    "std::git::commit": cwdRule,
    "std::git::checkout": cwdRule,
    "std::git::switch": cwdRule,
    "std::git::branchCreate": cwdRule,
    "std::git::branchDelete": cwdRule,
    "std::git::stashPush": cwdRule,
    "std::git::stashPop": cwdRule,
    "std::git::restore": cwdRule,
    "std::git::worktreeAdd": cwdRule,
    // No rule for std::git::push, std::git::fetch, std::git::clone or std::github::prCreate:
    // they reach another computer, so they are left to the person even here.
  };
}

// Approve every interrupt, no scoping, except a raise that asks for a
// value — no rule can answer one of those, whatever it says (see
// `isOwnPolicyIo`'s neighbours in stdlib/policy.agency). Use ONLY in a
// disposable sandbox.
export const approveAllPolicy: Policy = {
  "*": [{ action: "approve" }],
};

// Built-in names accepted by `--policy` (anything else is a file path),
// in display order with a one-line description each.
export const BUILTIN_POLICIES: { name: string; description: string }[] = [
  {
    name: "recommended",
    description:
      "Auto-approve reads under the current directory, the agency install's own docs and skills, and the agent home's learned skills, tools, and memory (plus the toolbox's own drafting and use-count files there), web/search and GET fetches, the agent reading its own settings.json, and reads and writes in the agent's scratch folder; prompt for reads elsewhere, every other write, shell, git changes, and any HTTP request that sends a body.",
  },
  {
    name: "minimal",
    description:
      "Auto-approve only memory and the safe read-only agency subcommands; prompt for everything else.",
  },
  {
    name: "with-writes",
    description:
      "recommended + auto-approve file writes and local git changes (a worktree add included), scoped to the current directory and its children. Pushes, fetches and pull requests still ask.",
  },
  {
    name: "approve-all",
    description:
      "Approve EVERY interrupt — reads, writes, shell, git, anywhere, no scoping. A raise that asks for a value (a question, a draft to review) still goes to the user, because an approval from a rule carries no answer. UNSAFE outside a disposable sandbox.",
  },
];

export function builtinPolicyNames(): string[] {
  return BUILTIN_POLICIES.map((p) => p.name);
}

// Resolve a built-in name to a concrete Policy. Returns null for an unknown
// name so the caller can fall back to treating the argument as a file path.
// `with-writes` is always built on `.`, whatever `baseDir` says: the
// matcher resolves `.` to the run's folder, and a `.` rule in a run started
// in the home folder does not reach dot folders, so `agency agent --policy
// with-writes` run in `~` never approves a write to `~/.ssh` or the agent
// home. An absolute `{~,~/**}` scope would. `baseDir` is kept for callers.
export function builtinPolicy(name: string, _baseDir: string): Policy | null {
  if (name === "minimal") return minimalAutoApprovePolicy;
  if (name === "recommended") return recommendedAutoApprovePolicy;
  if (name === "with-writes") return withWritesPolicy(".");
  if (name === "approve-all") return approveAllPolicy;
  return null;
}

/** A built-in policy that pins no folder: `with-writes` is scoped to `.`,
 *  which the matcher reads as the run's folder at match time. A policy
 *  file made from it is right for any run that uses it, in any folder,
 *  as a named policy several sessions share must be. Null for an unknown
 *  name. */
export function portableBuiltinPolicy(name: string): Policy | null {
  return builtinPolicy(name, ".");
}
