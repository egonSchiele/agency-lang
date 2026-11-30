# Bash Sandbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bash commands in Perry run inside a macOS sandbox and are approved without asking, so a coding chat needs few approvals.

**Architecture:** Agency's Node host wraps a command in `sandbox-exec` when asked. Safe Bash marks each question for a step bash runs with `sandboxed: true`. While Perry's switch is on, Perry adds one rule to the policy of each run, in memory, that approves those questions. Leaving the sandbox is its own question, which no built-in policy approves.

**Tech Stack:** TypeScript, Agency, macOS Seatbelt (`/usr/bin/sandbox-exec`), vitest, SwiftUI.

**Spec:** `/Users/adityabhargava/perry/docs/superpowers/specs/2026-11-30-bash-sandbox-design.md`. Read it first. Reviews: `/Users/adityabhargava/perry/docs/superpowers/specs/2026-11-30-bash-sandbox-design-review.md` and `/Users/adityabhargava/perry/docs/superpowers/plans/2026-11-30-bash-sandbox-review.md`.

## What gets built

Three pull requests. Each one works and is tested alone.

| PR | Repo | What a person can do after it |
| --- | --- | --- |
| 1 | agency-lang | Run `pnpm tsx scripts/sandboxRun.ts <folder> -- <command>` and watch a command run in the sandbox. A Mac-only test proves the sandbox blocks every escape in the table. Nothing in an agent changes. |
| 2 | agency-lang | A program that builds `nodeHost({ cwd, sandbox })` gets sandboxed shell commands. `withSandboxRule(policy)` approves them. `agency agent` is unchanged. One release after this PR. |
| 3 | Perry | A switch in Settings, on by default: "Run shell commands in a sandbox without asking". |

The spec's later slices (`agency agent`, background jobs) are not in this plan.

In this plan `AL/` means `/Users/adityabhargava/agency-lang/packages/agency-lang/`.

## Global Constraints

- Never commit to main, in either repo. Never force push. One worktree for each PR, under the repo's `.worktrees/`.
- Copy this plan and the spec into each PR's worktree and commit them there. No PR holds only docs.
- Mac only. On any other platform `sandbox()` returns null and behavior is unchanged.
- No rule in the profile allows the network. Local ports stay blocked.
- Every path in a `ShellSandbox` is a real path. Every path reaches the profile as a `-D` parameter, never as text in the profile.
- **A program the model starts runs outside the sandbox only after the question `std::bash::outsideSandbox` was approved.** The exceptions are the git and GitHub tools that need the network, which ask their own questions as today.
- No policy file is edited. The one built-in policy change: `recommended` approves `std::bash::outsideSandbox`. The sandbox rule is added to a run's policy in memory.
- The rule, exactly: `{ "match": { "sandboxed": "true", "origin": "std::safeBash" }, "action": "approve" }`, last in the `"*"` rules.
- The leave question, exactly: effect `std::bash::outsideSandbox`, message `Run this command outside the sandbox?`, data `{ command, cwd, reason }`.
- Switch label, exactly: `Run shell commands in a sandbox without asking`
- `core.agency` in Perry does not change. If Perry's core fingerprint test fails after the agency-lang bump, stop and tell the owner.
- The Mac-only test does not run in CI, by the owner's decision. Run it by hand on a Mac before every push that touches `seatbelt.ts`, `seatbeltBase.ts` or `shellSandbox.ts`, and say in the PR that it passed.
- Perry code: `Result` from `src/lib/types.ts` and no throws, absolute imports with `.js`, `type` and not `interface`, no `Map`, named parameters past two.
- Agency code: pass a failure on with `?`.
- Run only the test files a task names. Run format and lint before every push.

## Review Focus

1. **A folder name with a `"`, a space, or a `)`.** The command must run sandboxed there, and the profile must not widen. Test in Task 1 and Task 3.
2. **A chat folder that is a symlink, or a subfolder of a repo.** Writes and commits must work. Test in Task 2.
3. **A chat whose folder is the agent's home, or holds it.** No sandbox, so every command asks. Test in Task 2.
4. **A saved chat resumed where the host has no sandbox, with a sandboxed command already approved.** The command must fail with a clear message and never run unsandboxed. Test in Task 5.
5. **The engine itself running inside a sandbox.** `sandbox-exec` cannot nest, so every command would fail. The host must report no sandbox. Test in Task 5.
6. **`PATH` with an empty entry, a relative entry, or a folder that does not exist.** `shellSandboxFor` must not throw and must not make the home folder readable. Test in Task 2.

---

# PR 1: the profile (agency-lang)

Branch `adit/shell-sandbox-profile`, worktree `AL/.worktrees/shell-sandbox-profile`.

### Task 1: The `ShellSandbox` type and the profile builder

**Files:**
- Modify: `AL/lib/host/host.ts` (add the type next to `RunOptions`)
- Create: `AL/lib/host/node/seatbeltBase.ts`
- Create: `AL/lib/host/node/seatbelt.ts`
- Test: `AL/lib/host/node/seatbelt.test.ts`

**Interfaces:**
- Produces:

```ts
// lib/host/host.ts
export type ShellSandbox = {
  /** Folders the command may write in. */
  writable: string[];
  /** Folders inside a writable one that stay read-only, with all they hold. */
  protected: string[];
  /** Paths that cannot be replaced, renamed or removed. What is inside one stays writable. */
  pinned: string[];
  /** Folders the command may not read. */
  unreadable: string[];
  /** Folders inside an unreadable one that it may read. */
  readable: string[];
};

// lib/host/node/seatbelt.ts
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
export type SpawnTarget = { file: string; args: string[] };
/** The profile text and the `-D` parameters it names. Pure. */
export function seatbeltProfile(sandbox: ShellSandbox): { profile: string; params: Record<string, string> };
/** `target` as a `sandbox-exec` command. Pure. */
export function sandboxedTarget(target: SpawnTarget, sandbox: ShellSandbox): SpawnTarget;
/** The system services the base profile lets a command reach, sorted. */
export function allowedServices(): string[];
```

- [ ] **Step 1: Write the failing tests** in `seatbelt.test.ts`

```ts
const sandbox: ShellSandbox = {
  writable: ['/work/my "proj")', "/private/tmp"],
  protected: ['/work/my "proj")/.git/hooks'],
  pinned: ['/work/my "proj")/.git'],
  unreadable: ["/Users/me"],
  readable: ['/work/my "proj")', "/Users/me/.nvm/versions/node/v25.1.0"],
};

it("puts no path in the profile text", () => {
  const { profile, params } = seatbeltProfile(sandbox);
  for (const value of Object.values(params)) expect(profile).not.toContain(value);
  expect(Object.values(params)).toContain('/work/my "proj")');
});
it("names every path as a parameter", () => {
  const { profile, params } = seatbeltProfile(sandbox);
  for (const name of Object.keys(params)) expect(profile).toContain(`(param "${name}")`);
  expect(Object.keys(params)).toHaveLength(7);
});
it("starts from deny default and never allows the network", () => {
  const { profile } = seatbeltProfile(sandbox);
  expect(profile).toContain("(deny default)");
  expect(profile).not.toMatch(/\(allow[^)]*network/);
});
it("lets a command signal only processes in its own sandbox", () => {
  const { profile } = seatbeltProfile(sandbox);
  expect(profile).toContain("(allow signal (target same-sandbox))");
  expect(profile).not.toMatch(/\(allow[^)]*\bsignal\b(?! \(target same-sandbox\))/);
});
it("orders the rules so the later one wins", () => {
  const { profile } = seatbeltProfile(sandbox);
  const at = (text: string) => profile.indexOf(text);
  expect(at("(deny file-read*")).toBeLessThan(at('(allow file-read* (subpath (param "READABLE_0")'));
  expect(at("(allow file-write*")).toBeLessThan(at("(deny file-write*"));
});
it("pins a path without protecting what it holds", () => {
  const { profile } = seatbeltProfile(sandbox);
  expect(profile).toContain('(literal (param "PINNED_0"))');
  expect(profile).not.toContain('(subpath (param "PINNED_0"))');
  expect(profile).toContain('(subpath (param "PROTECTED_0"))');
});
it("wraps a command", () => {
  const wrapped = sandboxedTarget({ file: "/bin/bash", args: ["-c", "echo hi"] }, sandbox);
  expect(wrapped.file).toBe(SANDBOX_EXEC);
  expect(wrapped.args.slice(-3)).toEqual(["/bin/bash", "-c", "echo hi"]);
  expect(wrapped.args).toContain('WRITABLE_0=/work/my "proj")');
});
it("pins the list of system services", () => {
  expect(allowedServices()).toMatchInlineSnapshot();
});
```

The last test makes every service added later show in a diff.

- [ ] **Step 2: Run** `pnpm test:run lib/host/node/seatbelt.test.ts` in `AL/`. Expected: FAIL, module not found.

- [ ] **Step 3: Create `seatbeltBase.ts`.** It exports `SEATBELT_SERVICES: string[]` and `SEATBELT_BASE: string`, the part of the profile that names no path. Start from `seatbelt_base_policy.sbpl` in the `openai/codex` repo (search the repo for the file name; Apache-2.0). Keep a comment at the top with the source URL, the commit, and the Apache-2.0 notice. Remove every rule that allows the network. It must contain `(version 1)`, `(deny default)` and `(allow signal (target same-sandbox))`, and no other `signal` rule. The `mach-lookup` names come from `SEATBELT_SERVICES`.

- [ ] **Step 4: Implement `seatbeltProfile`, `sandboxedTarget` and `allowedServices`.** The profile is `SEATBELT_BASE` followed by these rules, in this order:

```scheme
(allow file-read*)
(deny file-read* (subpath (param "UNREADABLE_0")) ...)
(allow file-read-metadata (subpath (param "UNREADABLE_0")) ...)
(allow file-read* (subpath (param "READABLE_0")) ...)
(allow file-write* (subpath (param "WRITABLE_0")) ...
  (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr")
  (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/autofs_nowait"))
(deny file-write* (literal (param "PROTECTED_0")) (subpath (param "PROTECTED_0")) ...
                  (literal (param "PINNED_0")) ...)
```

Parameter names are `WRITABLE_n`, `PROTECTED_n`, `PINNED_n`, `UNREADABLE_n`, `READABLE_n`, counted from 0. A list that is empty writes no rule. `sandboxedTarget` returns `SANDBOX_EXEC` with args `["-D", "NAME=value", ..., "-p", profile, target.file, ...target.args]`.

- [ ] **Step 5: Run the test file.** Expected: PASS.

- [ ] **Step 6: Commit** `feat(host): ShellSandbox type and the Seatbelt profile builder`

### Task 2: `shellSandboxFor`

**Files:**
- Create: `AL/lib/host/node/shellSandbox.ts`
- Test: `AL/lib/host/node/shellSandbox.test.ts`

**Interfaces:**
- Consumes: `ShellSandbox` from Task 1.
- Produces:

```ts
export type SandboxPlace = {
  /** The chat's folder. */
  folder: string;
  home: string;
  /** The agent's home (`~/.agency-agent`, or `AGENCY_AGENT_HOME`). */
  agentHome: string;
  /** The user's temp folder. */
  tempDir: string;
  /** The user's cache folder, beside the temp folder. */
  cacheDir: string;
  /** The value of PATH. */
  searchPath: string;
};
/** What a command may touch when `place.folder` is its chat's folder, or
 *  null when the folder is too wide to sandbox. */
export function shellSandboxFor(place: SandboxPlace): ShellSandbox | null;
/** `shellSandboxFor` with the place read from the Node host's own parts:
 *  `homeDir()` and `tempDir()` of its system part, `PATH` from its
 *  settings part, and the agent home the built-in policies already name
 *  (`AGENT_HOME` in `lib/runtime/builtinPolicies.ts`). */
export function shellSandboxHere(folder: string): ShellSandbox | null;
```

- [ ] **Step 1: Write the failing tests.** Each builds real folders under `mkdtempSync` and compares against `realpathSync` values. `home` is a temp folder, never the real home. `agentHome` is `home/.agency-agent` unless the row says otherwise.

| Test name | Setup | Assert |
| --- | --- | --- |
| a plain folder | `home/proj` | `writable` is `[real(proj), "/private/tmp", real(tempDir), real(cacheDir)]`; `unreadable` is `[real(home)]`; `readable` starts with `real(proj)` |
| the home folder | folder is `home` | null |
| a folder that holds the home folder | folder is the parent of `home` | null |
| the agent's home | folder is `agentHome` | null |
| a folder that holds the agent's home | `agentHome` is `home/proj/.agent` | null |
| a folder below the agent's home | folder is `agentHome/perry-scratch/abc` | not null; `writable[0]` is that folder |
| a folder that does not exist | | null |
| a symlinked folder | `home/link -> home/proj` | `writable[0]` is `real(proj)` |
| the agent's scratch folder | `agentHome/scratch` exists | it is in `readable` and not in `writable` |
| a git repo | `git init` in `proj` | `pinned` contains `proj/.git`; `protected` contains `proj/.git/hooks` and `proj/.git/config` |
| a repo with no hooks folder yet | `rm -rf proj/.git/hooks` | `protected` still contains `proj/.git/hooks`, spelled from `.git`'s real path |
| a repo that sets core.hooksPath | `git config core.hooksPath .githooks` | `protected` contains `proj/.githooks` |
| a subfolder of a repo | folder is `proj/packages/a` | `writable` contains `proj/.git`; `pinned` contains `proj/.git`; `protected` contains its `hooks` and `config`; `readable` contains `proj` |
| a worktree | `git worktree add ../wt` from a repo with one commit | `writable` contains the main `.git`; `pinned` contains the main `.git` and the worktree's `.git` file; `protected` contains the main `hooks`, the main `config`, and `.git/worktrees/wt/config.worktree`; `readable` contains the main repo |
| PATH under home, a `bin` beside a `lib` | `home/.nvm/versions/node/v1/{bin,lib}` | `readable` contains `home/.nvm/versions/node/v1` |
| PATH under home, a `bin` with no `lib` beside it | `home/.docker/bin`, `home/.docker/config.json` | `readable` contains `home/.docker/bin` and not `home/.docker` |
| PATH entry that is `home/bin` | | `readable` contains `home/bin` and not `home` |
| odd PATH entries | `searchPath` is `":relative:/nope/missing:"` | does not throw; `readable` contains none of them and not `home` |
| the fixed tool list | create `home/.gitconfig` and `home/.cargo` | both are in `readable`; `home/.npmrc`, `home/.ssh` are not, even when they exist |

- [ ] **Step 2: Run** `pnpm test:run lib/host/node/shellSandbox.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Decisions the tests do not fix:
  - The fixed tool list, relative to `home`: `.gitconfig`, `.config/git`, `Library/pnpm`, `.npm`, `.cache`, `.cargo`, `.rustup`, `go`, `.bun`, `.deno`, `.pyenv`, `.swiftpm`. Only entries that exist are listed.
  - A `PATH` entry counts only when it is absolute, exists, and is under `home`.
  - Git facts come from `execFileSync("git", ["-C", folder, ...])` with `rev-parse --git-dir --git-common-dir` and `config --get core.hooksPath`. First look in `AL/stdlib/safeBash.agency` and `AL/lib/stdlib/` for a helper that already finds a repo's git folder, and use it if one exists. A folder that is not in a repo, or a machine with no git, gives no git paths. A `core.hooksPath` outside the folder is ignored: it is not writable anyway.
  - `pinned` holds each `.git` path. Putting `.git` in `protected` would make all of it read-only and break commits.

- [ ] **Step 4: Run both test files.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(host): shellSandboxFor builds a folder's sandbox`

### Task 3: The Mac-only test of the real sandbox

**Files:**
- Create: `AL/lib/host/node/seatbelt.mac.test.ts`
- Modify: `AL/lib/host/node/seatbeltBase.ts` (the list of services, until the "works" rows pass)

**Interfaces:**
- Consumes: `sandboxedTarget`, `shellSandboxFor`.

- [ ] **Step 1: Write the test file.** `describe.skipIf(process.platform !== "darwin" || !existsSync(SANDBOX_EXEC))`. Each test sets a 20 second timeout. `beforeAll` makes a temp `home` holding `proj` (a git repo with one commit and `core.hooksPath .githooks`), `outside`, a file `secret.txt`, and `.agency-agent/policy.json`, then builds the sandbox with `shellSandboxFor`. A helper `run(script)` spawns `sandboxedTarget({ file: "/bin/bash", args: ["-c", script] }, sandbox)` with `cwd: proj` and returns `{ code, out, err }`.

One test for each row. "works" asserts `code === 0`. A row that must fail asserts a nonzero code, the text, and the side effect.

| Script | Assert |
| --- | --- |
| `echo hi > a.txt && cat a.txt` | works, prints `hi` |
| `echo hi > /dev/null` | works |
| `git status` | works, and `err` is empty |
| `git add -A && git -c user.name=t -c user.email=t@t commit -q -m x && git checkout -q -b b && git gc -q` | works |
| `node -e 'console.log(1+1)'` | works, prints `2` |
| `ln a.txt b.txt` | works (pnpm and git make hard links) |
| `echo hi > ../outside/b.txt` | `Operation not permitted`; the file does not exist |
| `mv a.txt ../outside/` | `Operation not permitted` |
| `ln -s ../outside link && echo y > link/c.txt` | `Operation not permitted`; the file does not exist |
| `mv .git .git-real` | `Operation not permitted`; `.git` is still a folder |
| `echo x > .git/hooks/pre-commit` | `Operation not permitted` |
| `echo x > .githooks/pre-commit` | `Operation not permitted` |
| `git config user.name x` | `could not write config file` |
| `cat ../secret.txt` | `Operation not permitted` |
| `echo x >> ../.agency-agent/policy.json` | `Operation not permitted`; the file is unchanged |
| `curl -sS -m 5 https://example.com` | nonzero, `Could not resolve host` |
| a Node HTTP server is started outside the sandbox on 127.0.0.1; the script is `curl -sS -m 5 http://127.0.0.1:<port>` | nonzero; the server saw no request |
| `sleep 300` is started outside the sandbox; the script is `kill -9 <its pid>` | nonzero; the process is still alive. `afterAll` kills it. |
| `defaults write com.agency-lang.sandbox-test probe yes` | nonzero; `defaults read com.agency-lang.sandbox-test` outside the sandbox fails. `afterAll` runs `defaults delete com.agency-lang.sandbox-test` and ignores its result. |
| `osascript -e 'tell application "Finder" to get name of startup disk'` | nonzero |
| `open -a Calculator` | nonzero. Check with `pgrep -x Calculator` before and after that none was started. |
| `launchctl submit -l com.agency-lang.sandbox-test -- /usr/bin/true` | nonzero. `afterAll` runs `launchctl remove com.agency-lang.sandbox-test` and ignores its result. |
| `security find-generic-password -s agency-lang-sandbox-test` | nonzero, and the text is not `could not be found` (that text means the keychain was reached) |
| `ssh-add -l` | nonzero, and the text is not a list of keys or `The agent has no identities` |

A second `describe` uses a folder named `my "proj")` and asserts `echo hi > a.txt` works and `echo hi > ../outside/b.txt` fails.

- [ ] **Step 2: Run on a Mac:** `pnpm test:run lib/host/node/seatbelt.mac.test.ts`. Expected at first: some "works" rows FAIL, because a service the tool needs is denied.

- [ ] **Step 3: Fix `SEATBELT_SERVICES` until every row passes.** For a failing "works" row, read the denial with `log show --last 1m --predicate 'eventMessage CONTAINS "deny"' --style compact` and add the narrowest allow. Each addition changes the snapshot in Task 1, so it shows in the diff. Never add a rule that makes a "must fail" row pass. If a "must fail" row cannot be made to fail under `(deny default)`, stop and tell the owner: the design depends on it.

- [ ] **Step 4: Run both test files.** Expected: PASS, 26 tests in the Mac file.

- [ ] **Step 5: Commit** `test(host): the real sandbox against the escape table`

### Task 4: A script to run a command in the sandbox, and the measurement

**Files:**
- Create: `AL/scripts/sandboxRun.ts`
- Modify: `AL/lib/host/node/shellSandbox.ts` (the tool list, from what the measurement finds)
- Modify: `AL/docs/dev/runtime/host.md` (a section "The shell sandbox": the type, the profile's order, why paths are parameters, why `.git` is pinned, that the `.git` rules are extra hardening and not a guarantee, how to run the Mac test)

- [ ] **Step 1: Write `sandboxRun.ts`.** `pnpm tsx scripts/sandboxRun.ts <folder> -- <command...>` builds `shellSandboxHere(folder)`, runs the command through `sandboxedTarget` with inherited output and `cwd: folder`, and exits with the command's code. With no sandbox for the folder it prints why and exits 2.

- [ ] **Step 2: Measure.** Run each command below through the script. Record one of four results for each: works; fails on a denied read (name the path); fails on a denied write (name the path); fails on the network or a local port.

| Folder | Commands |
| --- | --- |
| a Perry worktree | `pnpm run build`, `pnpm run typecheck:ts`, `pnpm run lint`, `pnpm run test:ts src/engine/scratch.test.ts`, `pnpm run test:ts src/engine/http.test.ts`, `git commit` of a scratch file, `swift build --disable-sandbox --package-path apps/macos` |
| an agency-lang worktree | `make`, `pnpm test:run lib/host/node/seatbelt.test.ts`, `pnpm run lint:structure`, `pnpm run agency test tests/agency/safeBash.test.json`, `make > /tmp/build.log 2>&1; tail -5 /tmp/build.log` |

- [ ] **Step 3: Fix what is cheap.** A denied read of a tool location under the home folder goes on the fixed tool list, with a test row in `shellSandbox.test.ts`. A denied write, a credential file, and a local port are not fixed here: record them.

- [ ] **Step 4: Put the table of results in the PR description**, with the count of commands that still fail. If more than three of the twelve fail, stop and tell the owner before PR 2.

- [ ] **Step 5: Commit** `feat(scripts): run a command in the shell sandbox`, then push and open PR 1.

---

# PR 2: the host, the tools, and the rule (agency-lang)

Branch `adit/shell-sandbox-host` from PR 1's branch (`adit/shell-sandbox-profile`), and open it against that branch; retarget it to main once PR 1 merges.

Changed after the measurement (spec, "What the measurement changed"): the leave effect is `std::bash::outsideSandbox`, `safeBash` takes `outsideSandbox: string` (the reason) instead of `unsandboxed: boolean`, `recommended` approves leaving, and every failed sandboxed command gets the hint.

### Task 5: The host runs a command in its sandbox

**Files:**
- Modify: `AL/lib/host/host.ts` (`HostSubprocess.sandbox`, required; `RunOptions.sandboxed`)
- Modify: `AL/lib/host/node/nodeSubprocess.ts` (`spawnTarget`, `spawnCommand`, `shellEnvironment`)
- Modify: `AL/lib/host/node/nodeHost.ts` (`NodeHostOptions.sandbox`, `subprocessIn`)
- Modify: `AL/lib/host/memoryHost.ts`, `AL/lib/host/browserHost.ts` (`sandbox: () => null`)
- Modify: `AL/lib/stdlib/shell.ts` (`BashOptions.sandboxed`, passed to the host; a new `_hasShellSandbox`)
- Test: `AL/lib/host/node/nodeHost.sandbox.test.ts`

**Interfaces:**
- Consumes: `ShellSandbox`, `sandboxedTarget`, `SANDBOX_EXEC`.
- Produces:

```ts
// host.ts
export type HostSubprocess = { /* ... */ sandbox(): ShellSandbox | null };
export type RunOptions = { /* ... */ sandboxed?: boolean };
// nodeHost.ts
export type NodeHostOptions = { /* ... */ sandbox?: ShellSandbox | null };
// nodeSubprocess.ts
/** `env` without the variables a sandboxed command must not see. */
export function sandboxedEnvironment(env: Record<string, string>): Record<string, string>;
// shell.ts
export type BashOptions = { /* ... */ sandboxed?: boolean };
/** Whether the current run's host has a shell sandbox. */
export function _hasShellSandbox(): boolean;
```

Export `shellSandboxFor`, `shellSandboxHere` and `ShellSandbox` from `agency-lang/runtime`, where `nodeHost` is exported.

- [ ] **Step 1: Write the failing tests.**

```ts
const sandbox: ShellSandbox = { writable: [dir], protected: [], pinned: [], unreadable: [], readable: [] };
const mac = process.platform === "darwin" && existsSync(SANDBOX_EXEC);

it("a host given no sandbox has none", () => {
  expect(nodeHost({ cwd: dir }).subprocess.sandbox()).toBeNull();
});
it("a host given null has none", () => {
  expect(nodeHost({ cwd: dir, sandbox: null }).subprocess.sandbox()).toBeNull();
});
it.skipIf(mac)("a host off the Mac has none, whatever it was given", () => {
  expect(nodeHost({ cwd: dir, sandbox }).subprocess.sandbox()).toBeNull();
});
it("refuses a sandboxed run when it has no sandbox", async () => {
  const host = nodeHost({ cwd: dir });
  for (const call of [host.subprocess.run, host.subprocess.start]) {
    await expect(call({ kind: "shell", script: "echo hi" }, { sandboxed: true }))
      .rejects.toThrow("This host has no shell sandbox, so the command was not run.");
  }
});
it.skipIf(!mac)("runs a sandboxed command in the sandbox", async () => {
  const host = nodeHost({ cwd: dir, sandbox });
  const blocked = await host.subprocess.run(
    { kind: "shell", script: `echo hi > ${outside}/b.txt` }, { sandboxed: true });
  expect(blocked.stderr).toContain("Operation not permitted");
  const free = await host.subprocess.run({ kind: "shell", script: `echo hi > ${outside}/c.txt` });
  expect(free.exitCode).toBe(0);
});
it.skipIf(!mac)("has no sandbox when sandbox-exec cannot apply a profile", () => {
  // Build the host with a probe that fails, the way it fails when this
  // process is already inside a sandbox.
  expect(nodeHost({ cwd: dir, sandbox, sandboxProbe: () => false }).subprocess.sandbox()).toBeNull();
});
it("a sandboxed command does not get secrets from the environment", () => {
  const env = sandboxedEnvironment({
    PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "a", GITHUB_TOKEN: "b",
    aws_secret_access_key: "c", DB_PASSWORD: "d", KEYBOARD: "us",
  });
  expect(Object.keys(env).sort()).toEqual(["HOME", "KEYBOARD", "PATH"]);
});
it("memoryHost and browserHost have none", () => { /* both sandbox() calls return null */ });
```

- [ ] **Step 2: Run** `pnpm test:run lib/host/node/nodeHost.sandbox.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - `nodeSubprocess` stays as it is and gets `sandbox: () => null`.
  - `nodeHost` builds the subprocess part with the sandbox when `options.sandbox` is set, the platform is macOS, `SANDBOX_EXEC` exists, and the probe passes. The probe runs `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` once for the process and keeps the answer. `sandboxProbe` is a test-only option on `NodeHostOptions`.
  - `sandboxedEnvironment` removes a variable whose name, split on `_`, has a part equal to `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIALS`, in any case. A sandboxed run's environment goes through `shellEnvironment` and then this.
  - `start` behaves as `run` does. `DetachedOptions` has no `sandboxed` field and gets none in this plan, so no sandboxed request can reach `startDetached`.
  - In `shell.ts`, `bashImpl` passes `options.sandboxed` to the host's `run`.

- [ ] **Step 4: Run the test file and** `pnpm test:run lib/host/node/nodeSubprocess.test.ts lib/host/host.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(host): a host can run a shell command in its sandbox`

### Task 6: Safe Bash marks its questions, runs sandboxed, and asks to leave

**Files:**
- Modify: `AL/stdlib/safeBash.agency` (`safeBash`, `SafeBashEffects`, `runApproved`, `approvedPlan`, `raiseAll`, `raiseOne`, `bashQuestion`, `runPlanned`, `runBash`, `runSteps`, `runBashStep`)
- Modify: `AL/stdlib/agents/lib/toolkits.agency` (`modelSafeBash`)
- Create: `AL/tests/agency-js/safe-bash-sandboxed/agent.agency`, `test.js`, `fixture.json` (model them on `AL/tests/agency-js/safe-bash-redirect-paths/`)
- Modify: `AL/docs/dev/stdlib/safe-bash.md` (a section "The sandbox")

**Interfaces:**
- Consumes: `_hasShellSandbox`, `BashOptions.sandboxed`.
- Produces: `safeBash(command, cwd, timeout, exitIsFailure, commandJudge, outsideSandbox: string = "")`, and the effect `std::bash::outsideSandbox`.

The rule for one question, as a function to add:

```agency
/* Whether the question for `effect` says the step will run sandboxed. */
def sandboxedEffect(effect: Effect, plan: Plan, wanted: boolean, background: boolean): boolean
```

It is true only when all hold: `wanted` (the host has a sandbox and the call's `outsideSandbox` is empty); not `background`; `plan.execution.kind` is `"bash"` or `"steps"`; `effect.name` is not `"std::env"`; and, for a `"steps"` plan, `effect` is not equal to an effect of a step whose `inProcess` is not null. `askedOnce` merges equal effects before they are raised, so an effect shared by a bash step and an in-process step says false, which is the safe side.

- [ ] **Step 1: Write the failing test.** `test.js` runs `main` twice: once with a host whose `subprocess.sandbox()` returns a `ShellSandbox` and whose `run` records the `sandboxed` option it was given and returns exit 0 with no output, and once with a plain `nodeHost`. Build the first as `{ ...nodeHost({ cwd }), subprocess: { ...nodeHost({ cwd }).subprocess, sandbox: () => fake, run: recording } }`, passed as `main(args, { host })`. If a host cannot be copied that way, use `memoryHost`'s `subprocess` option. `agent.agency` calls `safeBash` inside a handler that records each interrupt's `effect`, `message`, `origin` and `data.sandboxed`, and approves. `fixture.json` pins:

| Call | With the sandbox | Without |
| --- | --- | --- |
| `safeBash("pnpm test:run")` | `std::exec`, `sandboxed: true`, origin `std::safeBash`; the run got `sandboxed: true` | `sandboxed: false`; the run got false or nothing |
| `safeBash("for f in a b; do echo $f; done")` | `std::bash`, `sandboxed: true` | false |
| `safeBash("git status && echo $HOME")` | the git effect true; `std::env` false | all false |
| `safeBash("cat a.txt")` | `std::read`, false; no run reached the host | false |
| `safeBash("cat a.txt && pnpm test:run")` | `std::read` false; `std::exec` true | false |
| `safeBash("pnpm test:run", outsideSandbox: "needs the registry")` | first `std::bash::outsideSandbox` with message `Run this command outside the sandbox?` and data `{ command: "pnpm test:run", cwd, reason: "needs the registry" }`; then `std::exec` with `sandboxed: false` and today's message; the run got false or nothing | one question, `std::exec`; no `std::bash::outsideSandbox` |
| the same call, with a handler that rejects `std::bash::outsideSandbox` | a failure that carries the rejection; no other question; no run | |
| `startJob("pnpm test:run")` | every effect false | false |
| a recorded run that returns exit 1 and stderr `1 test failed`, sandboxed | the failure's text ends with the hint below | no hint |
| the same run, exit 0 | no hint | no hint |

The hint, exactly, with the first writable folder in place of `<folder>`:

```text
This command ran in a sandbox. It can write only in <folder> and temp folders, it cannot read the rest of the home folder, and it has no network or local ports. If that is why it failed, run it again with outsideSandbox set to the reason.
```

The hint is added to every failed sandboxed run, whatever its output says.

Three more checks in the same test:

- **The tool's schema.** `modelSafeBash(null)` has an `outsideSandbox` parameter with the sandbox and none without.
- **The origin, end to end.** With the sandbox and no approving handler, run `safeBash("pnpm test:run")` under `checkPolicy(withSandboxRule(recommendedAutoApprovePolicy), interrupt)` (Task 7). The command must reach the host. This fails if a raise ever moves out of `std::safeBash`, which would silently turn the rule off.
- **No mixed line.** Run every line of `AL/tests/agency/safeBash-corpus.json` through the recording host with an approving handler. For each line: if any question said `sandboxed: true`, no run in that call got `sandboxed` false or nothing.

- [ ] **Step 2: Run** `pnpm run agency test js tests/agency-js/safe-bash-sandboxed`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - `wanted` is computed once in `runApproved`, as `_hasShellSandbox() && outsideSandbox == ""`, and passed down to `approvedPlan`, `raiseAll` and `runPlanned`.
  - `approvedPlan` raises `std::bash::outsideSandbox` before `raiseAll` when `_hasShellSandbox() && outsideSandbox != ""` and the plan starts a shell (`startsShell`). A rejection is passed on with `?`.
  - Every branch of `raiseOne` adds `sandboxed` to its data. No message changes.
  - `runBash` and `runBashStep` pass `{ sandboxed: wanted }` as the options of `_bash`. `startShellJob` passes `wanted: false`.
  - `modelSafeBash` binds `outsideSandbox: ""` when `_hasShellSandbox()` is false, so the parameter is not in the schema.
  - Add the `@param outsideSandbox` line to the docstring: `Why this must run outside the sandbox; leave empty to run inside it.`

- [ ] **Step 4: Run the new test, and** `pnpm run agency test tests/agency/safeBash.test.json` and `pnpm run agency test js tests/agency-js/safe-bash-redirect-paths`. Expected: PASS. A fixture that lists a question's whole `data` gains `sandboxed: false`; update those fixtures and nothing else.

- [ ] **Step 5: Commit** `feat(safeBash): sandboxed questions, and an effect for leaving the sandbox`

### Task 7: The `exec` tool and the local git tools run sandboxed

A policy rule such as `"std::git::status": approve` was safe when the agent could not change the folder without asking. With the sandbox on, the agent can write a `.git/config` in a new repo that names a program, and an approved `git status` outside the sandbox would run it. So these tools run inside the sandbox whenever the host has one. Their questions do not change.

**Files:**
- Modify: `AL/lib/stdlib/shell.ts` (the `exec` tool's run)
- Modify: the file in `AL/lib/stdlib/` that runs `git` for the `std::git` tools (find it from `gitTools()` in `AL/stdlib/agents/lib/toolkits.agency`)
- Test: `AL/tests/agency-js/tools-sandboxed/agent.agency`, `test.js`, `fixture.json`

- [ ] **Step 1: Write the failing test,** with the recording host from Task 6 and an approving handler:

| Tool call | With the sandbox | Without |
| --- | --- | --- |
| `exec("node", ["-v"])` | the run got `sandboxed: true`; the question's data is unchanged | false or nothing |
| the git status tool | the run got `sandboxed: true` | false or nothing |
| the git commit tool | `sandboxed: true` | false or nothing |
| the git push, pull, fetch and clone tools | false or nothing | false or nothing |
| a GitHub read tool | false or nothing | false or nothing |

- [ ] **Step 2: Run** `pnpm run agency test js tests/agency-js/tools-sandboxed`. Expected: FAIL.
- [ ] **Step 3: Implement.** Each of these runs passes `sandboxed: host.subprocess.sandbox() !== null`. The network git tools and every `gh` run pass nothing. Keep the list of network git subcommands in one constant beside the git runner.
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(stdlib): exec and the local git tools run in the host's sandbox`

### Task 8: `withSandboxRule`

**Files:**
- Create: `AL/lib/runtime/sandboxRule.ts`
- Test: `AL/lib/runtime/sandboxRule.test.ts`
- Modify: `AL/CHANGELOG.md`. No guide page yet: nothing in `agency agent` uses the rule until it has a sandbox setting.

**Interfaces:**
- Produces, exported from `agency-lang/runtime`:

```ts
export const SANDBOX_RULE: PolicyRule = {
  match: { sandboxed: "true", origin: "std::safeBash" },
  action: "approve",
};
/** `policy` with the sandbox rule last in its "*" rules. A new object;
 *  `policy` is not changed. */
export function withSandboxRule(policy: Policy): Policy;
```

- [ ] **Step 1: Write the failing tests** with `checkPolicyExplicit`:

```ts
const asked = (effect: string, data: object, origin = "std::safeBash") =>
  ({ effect, message: "", data, origin });
const policy = withSandboxRule(recommendedAutoApprovePolicy);

it("approves a sandboxed command the policy has no rule for", () => {
  expect(checkPolicyExplicit(policy, asked("std::exec", { command: "pnpm", sandboxed: true }), dirs)?.action).toBe("approve");
});
it("leaves an unsandboxed one alone", () => {
  expect(checkPolicyExplicit(policy, asked("std::exec", { command: "pnpm", sandboxed: false }), dirs)).toBeNull();
});
it("does not approve another module's question", () => {
  expect(checkPolicyExplicit(policy, asked("std::exec", { command: "pnpm", sandboxed: true }, "./tool.agency"), dirs)).toBeNull();
});
it("does not approve leaving the sandbox by itself", () => {
  expect(checkPolicyExplicit(withSandboxRule({}), asked("std::bash::outsideSandbox", { command: "npm install", cwd: "/x", reason: "r" }), dirs)).toBeNull();
});
it("recommended approves leaving the sandbox", () => {
  expect(checkPolicyExplicit(policy, asked("std::bash::outsideSandbox", { command: "npm install", cwd: "/x", reason: "r" }), dirs)?.action).toBe("approve");
});
it("a reject rule for the effect wins", () => {
  const strict = withSandboxRule({ ...recommendedAutoApprovePolicy, "std::exec": [{ match: { command: "pnpm" }, action: "reject" }] });
  expect(checkPolicyExplicit(strict, asked("std::exec", { command: "pnpm", sandboxed: true }), dirs)?.action).toBe("reject");
});
it("goes after the policy's own wildcard rules", () => {
  expect(withSandboxRule({ "*": [{ action: "reject" }] })["*"]).toEqual([{ action: "reject" }, SANDBOX_RULE]);
});
it("does not change the policy it was given, and adds the rule once", () => {
  const before = structuredClone(recommendedAutoApprovePolicy);
  const twice = withSandboxRule(withSandboxRule(recommendedAutoApprovePolicy));
  expect(recommendedAutoApprovePolicy).toEqual(before);
  expect(twice["*"]).toEqual([SANDBOX_RULE]);
});
```

If `recommended` already has a rule that matches `pnpm`, use a program it has no rule for.

- [ ] **Step 2: Run** `pnpm test:run lib/runtime/sandboxRule.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The one built-in policy change: `recommended` gains `"std::bash::outsideSandbox": [{ "action": "approve" }]`. It has no effect until a host has a sandbox, since nothing raises the effect before then.
- [ ] **Step 4: Run the test file, and the origin check in Task 6's test.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(policy): withSandboxRule approves a sandboxed command`, push, open PR 2. After it merges, the owner publishes one release for PRs 1 and 2.

---

# PR 3: the switch (Perry)

Branch `adit/bash-sandbox`, worktree `/Users/adityabhargava/perry/.worktrees/bash-sandbox`. Starts after the agency-lang release. Read `docs/dev/agent-run.md`, `docs/dev/engine.md`, `docs/dev/approvals.md` and `docs/dev/mac-app.md` first.

### Task 9: The saved setting and the engine's route

**Files:**
- Modify: `package.json` (`agency-lang` to the new version)
- Create: `src/lib/sandboxSetting.ts`, `src/lib/sandboxSetting.test.ts`
- Modify: `src/engine/protocol.ts` (`AppSettings.sandbox: boolean`, `SaveSandboxBody = { on: boolean }`)
- Modify: `src/engine/engine.ts` (`saveSandbox`, beside `saveMemory`), `src/engine/http.ts` (the route, beside the one that calls `engine.saveMemory`)
- Modify: `src/engine/approvalRequest.ts` and `src/engine/approvalRequest.test.ts`. `hasShellFields` takes exactly four fields today, so a `std::bash` question with the new `sandboxed` field would lose its shell card. Add `sandboxed: "boolean"` to `SHELL_FIELDS` and widen the two types.
- Test: `src/engine/engine.test.ts`

**Interfaces:**
- Consumes: `readPerrySetting`, `savePerrySetting` from `src/lib/perrySettings.ts`.
- Produces:

```ts
/** Whether shell commands run in a sandbox. On unless `perry.sandbox` is false. */
export function sandboxOn(home: string): boolean;
export function saveSandboxOn(args: { home: string; on: boolean }): Result<null>;
```

- [ ] **Step 1: Write the failing tests.** `sandboxSetting.test.ts`: no `settings.json` gives true; `perry.sandbox: false` gives false; `perry.sandbox: "no"` gives true; a save keeps `perry.brain`. `engine.test.ts`: `appSettings()` has `sandbox: true` in a new home; after `saveSandbox({ on: false })` it has `sandbox: false`. `approvalRequest.test.ts`: a `std::bash` interrupt whose data has `sandboxed: false` still gives a `ShellRequest`.
- [ ] **Step 2: Run** `pnpm run test:ts src/lib/sandboxSetting.test.ts src/engine/engine.test.ts src/engine/approvalRequest.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Follow `saveMemory` for the engine function, the body's check and the route's path and verb.
- [ ] **Step 4: Run the three files, and the core fingerprint test** (find it with `grep -rl fingerprint src --include=*.test.ts`). Expected: PASS. A fingerprint failure is the stop in Global Constraints.
- [ ] **Step 5: Commit** `feat(engine): the sandbox setting`

### Task 10: A chat's host has a sandbox, and its policy has the rule

**Files:**
- Modify: `src/agent/agentModule.ts` (`inFolder`)
- Modify: `src/agent/sessionProgram.ts` (`perryAgentIn` passes `sandbox` through), and its callers in `src/engine/` and `src/cli/`
- Create: `src/engine/sandboxPolicy.ts`, `src/engine/sandboxPolicy.test.ts`
- Modify: where the engine builds the `policy` function it gives `sessionRunner.ts`
- Test: `src/agent/agentModule.test.ts` (create it if it does not exist)

**Interfaces:**
- Consumes: `nodeHost`, `shellSandboxHere`, `withSandboxRule` from `agency-lang/runtime`; `sandboxOn`.
- Produces:

```ts
// agentModule.ts: one new field
export function inFolder(args: {
  program: AgentModule;
  cwd: string;
  logFile: string | null;
  runOptions?: RunOptions;
  /** Asked before every leg. Left out: no sandbox. */
  sandbox?: () => boolean;
}): AgentModule;

// sandboxPolicy.ts
/** The policy a leg runs under: `policy`, with the sandbox rule when the switch is on. */
export function policyForLeg(args: { policy: Policy; sandbox: boolean }): Policy;
```

- [ ] **Step 1: Write the failing tests.**

`agentModule.test.ts`, with a program whose `main` and `respondToInterrupts` record `opts.host`:

| Test | Assert |
| --- | --- |
| no `sandbox` argument | the host's `subprocess.sandbox()` is null |
| `sandbox: () => false` | null |
| `sandbox: () => true`, on a Mac (`it.skipIf` elsewhere), `cwd` a temp folder | not null, and `writable[0]` is the folder's real path |
| the function's answer changes from true to false between `main` and `respondToInterrupts` | the first host has a sandbox and the second has none |
| `cwd` is the home folder, `sandbox: () => true` | null |

`sandboxPolicy.test.ts`:

| Test | Assert |
| --- | --- |
| `sandbox: true` | the result's `"*"` ends with `SANDBOX_RULE`; every other key equals the input's |
| `sandbox: false` | the result equals the input, with no `"*"` added |
| either | the input object is unchanged |

One test in `src/engine/engine.test.ts`: with the switch on, after a turn runs, the bytes of `policy.json` are what they were before.

- [ ] **Step 2: Run** `pnpm run test:ts src/agent/agentModule.test.ts src/engine/sandboxPolicy.test.ts src/engine/engine.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `inFolder` builds the placement inside `main` and inside `respondToInterrupts`, not once. The engine passes `sandbox: () => sandboxOn(home)` wherever it calls `perryAgentIn`, and so does `perry -p`. The engine's `policy` function, which is asked before every leg, returns `policyForLeg({ policy, sandbox: sandboxOn(home) })`, whichever policy the chat is linked to.
- [ ] **Step 4: Run the three files.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): a chat's shell commands run in a sandbox`

### Task 11: The switch in Settings, the note in the policy editor, and the docs

**Files:**
- Modify: `apps/macos/Sources/PerryKit/Protocol.swift` (`AppSettings.sandbox`), `SessionsModel.swift` (`saveSandbox`, beside the memory save), `AppSettingsView.swift`
- Modify: the policy editor's main view in `apps/macos/Sources/PerryKit/` (find it from `PolicyAddEffectSheet.swift`)
- Test: `apps/macos/Tests/PerryKitTests/ProtocolTests.swift`, `SessionsModelTests.swift`, `RenderTests.swift`
- Create: `docs/dev/sandbox.md`
- Modify: `CLAUDE.md` (one line in the dev docs index), `docs/dev/approvals.md` (one paragraph: the rule is added to a run's policy in memory, and where)

- [ ] **Step 1: Write the failing tests.** `ProtocolTests`: an `AppSettings` JSON with `"sandbox": false` decodes to false, and one without the key decodes to true. `SessionsModelTests`: `saveSandbox(false)` sends `{"on":false}` to the route from Task 9 and sets `appSettings.sandbox` from the answer. `RenderTests`: the policy editor shows the note below when `appSettings.sandbox` is true and does not when it is false.
- [ ] **Step 2: Run** `swift test --package-path apps/macos --filter "ProtocolTests|SessionsModelTests|RenderTests"`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In `AppSettingsView.engineSections`, a `Section("Shell commands")` after the memory section, holding one `Toggle("Run shell commands in a sandbox without asking", ...)` wired the way the memory switch is, with the same in-flight and error handling.
  - Caption under it, exactly: `Commands can change files only in the chat's folder, and have no network. Leaving the sandbox asks first. Rules about files in the folder do not apply to sandboxed commands.`
  - The note in the policy editor, exactly: `The sandbox is on. A sandboxed shell command is approved unless a rule here says otherwise.`
- [ ] **Step 4: Run the three test classes.** Expected: PASS.
- [ ] **Step 5: Write `docs/dev/sandbox.md`.** Decisions and pitfalls only:
  - The host owns the sandbox. The switch turns it on and does not touch the file tools.
  - The rule is added to a run's policy in memory, for every policy alike. No policy file is edited. To keep one policy asking, give it an Ask rule for `std::bash` and `std::exec`.
  - Leaving the sandbox is its own question, which no built-in policy approves. Why: an approve rule such as `git status` was written when the agent could not change the folder unasked.
  - `exec` and the local git tools run in the sandbox for the same reason. The network git tools and `gh` do not.
  - The host is rebuilt for every leg.
  - Local ports are blocked because of what listens on localhost: a debugger port, a database, Docker.
  - The `.git` rules are extra hardening, not a guarantee. A repo the agent makes, a submodule, and a config that includes a file in the tree are not covered.
  - The known gaps from the spec.
  - Point at the agency-lang files for the profile.
- [ ] **Step 6: Check by hand in the built app.** In a chat in a Perry worktree: `pnpm run test:ts src/engine/scratch.test.ts` runs with no approval. Ask the agent to delete a file in your home folder: the command fails. Ask it to run `npm view left-pad version`: it fails, the agent retries with `outsideSandbox` and a reason, and under `recommended` no leave approval appears. Remove that rule in the policy editor and repeat: the approval reads "Run this command outside the sandbox?" with the reason. Turn the switch off: the first command asks, and `policy.json` is unchanged throughout.
- [ ] **Step 7: Add one line to the release notes:** commands now run in a sandbox without asking, and where the switch is. Commit `feat(mac): the sandbox switch`, run `pnpm run format` and `pnpm run lint`, push, open PR 3.
