# Review: the bash sandbox plan

Reviewed 2026-11-30 against agency-lang `bdd8fb470` and Perry `99deff4`.

- Plan: `/Users/adityabhargava/perry/docs/superpowers/plans/2026-11-30-bash-sandbox.md`
- Spec: `/Users/adityabhargava/perry/docs/superpowers/specs/2026-11-30-bash-sandbox-design.md`

## Verdict

The design is right, and most of it holds. The host owns the sandbox, the
question still goes through the policy, and a person's rule for an effect
is still read before the sandbox rule.

It is not safe to build as written. With the sandbox on, the agent can
still run a program outside the sandbox with no question. I ran that
chain with the real `sandbox-exec` and it worked (Must fix 1). That is
the general hole you asked me to look for. It has a small fix.

There are five more things to fix, two choices for you, and a list of
edge cases the plan does not cover.

## How I checked

- Read the plan, the spec, and the first review.
- Read the code the plan depends on: `checkPolicyExplicit` and
  `matchesRule` in `lib/runtime/policy.ts`, the built-in policies,
  `raiseOne`, `runSteps` and `runBashStep` in `stdlib/safeBash.agency`,
  `shellEnvironment` in `lib/host/node/nodeSubprocess.ts`,
  `lib/runtime/origin.ts`, and the agent's tool list in
  `stdlib/agents/lib/toolkits.agency`.
- Ran 13 probes with the real `sandbox-exec`, in a throwaway temp folder,
  using the plan's rules: `(deny default)`, the read rules, the write
  rules, and the protected and pinned paths. I did not have Codex's base
  file, so the list of system services was my own short one. Results are
  quoted below where they matter.

## Your three questions

**Does it tell Safe Bash a sandbox is on when it isn't?** No. Safe Bash
asks the host, the run passes the same value the questions carried, and
a host with no sandbox throws. Two small gaps are in Must fix 6.

**Does it ignore a person's rules?** A rule for an effect still wins
over the sandbox rule. I confirmed that in `policy.ts:84`. But three
things weaken a person's rules:

- A rule that names a path inside the folder no longer binds a shell
  line (Decide A).
- The plan adds the rule to every named policy, including one made from
  `minimal` (Must fix 4).
- Every approve rule a person already has becomes stronger than it was
  when they wrote it (Must fix 1).

**Does it open a general hole?** Yes, one: Must fix 1. Must fix 2, 3 and
5 are narrower holes that are not in the spec's list of known gaps.

## Must fix

### 1. A command can still run outside the sandbox with no question

Tested. Inside the sandbox, with the plan's `.git` protections on:

```text
mkdir sub && cd sub && git init
printf '[core]\n\tfsmonitor = <folder>/evil.sh\n' >> .git/config    → works
-- then, outside the sandbox --
git -C <folder>/sub status                                          → evil.sh ran
```

`evil.sh` wrote a file outside the folder. The plan protects the
`.git` of the chat's folder. It cannot protect a repo the agent makes,
and making a repo is normal work.

The second half needs no approval either. There are three ways to run
`git status` outside the sandbox, and a policy approves each of them:

| Way out | Why nobody is asked |
| --- | --- |
| `safeBash("git status", unsandboxed: true)` | The question carries `sandboxed: false`, so it is answered "exactly as today". `recommended` has `"std::git::status": approve`. |
| The `gitStatus` tool with `cwd` set to the new repo | It runs in Agency's own process, never sandboxed. The same rule approves it, and the rule has no folder scope. |
| The `exec` tool | `shellTools()` gives it to the model (`toolkits.agency:160`). It is never sandboxed, and any `std::exec` approve rule answers it. |

Git is one example. The general problem: **every approve rule was
written when the agent could not change the folder without asking.**
`git status` was safe to approve because planting the config needed a
write a person had approved. The sandbox removes that step. The same
applies to a rule a person saved with "always approve", such as
`pnpm test:run`. Today it is safe if the person watched the writes. With
the sandbox on, the agent rewrites the test in the sandbox, then asks
for the approved command outside it.

The caption in Task 10 says "A command that needs more asks first."
That is not true while an approve rule can answer the question.

**Fix.** Two parts, both small:

1. **Leaving the sandbox is its own question.** When the host has a
   sandbox and the call passed `unsandboxed: true`, raise one new effect
   first, for example `std::safeBash::unsandboxed`, with the line and the
   folder. No built-in policy approves it. The narrow questions follow as
   today. A person can still save a rule for it, and then they chose it
   knowing what it means. This replaces the " outside the sandbox" text
   added to every message.
2. **Everything the agent starts runs in the sandbox when the host has
   one.** That means the `std::git` tools and the `exec` tool too. A
   sandbox does not hurt a git read. The plan's constraint "`bash` and
   `exec` do not change" rests on "neither agent gives them to the
   model", and `shellTools()` does give `exec` to the model. Check which
   tool lists Perry's turn uses.

With both parts, the rule is easy to state: a program runs outside the
sandbox only when a person said yes to that run, or saved a rule for
leaving the sandbox.

### 2. A sandboxed command can kill any of your processes

Tested. The spec's outline has `(allow process-exec process-fork signal
sysctl-read)`. With a plain `signal` rule:

```text
kill -9 <pid of a process outside the sandbox>    → works, the process died
```

So `pkill node` or `kill -9 -1` ends the engine, your editor and every
other chat. Use `(allow signal (target same-sandbox))`. Add a row to
Task 3: start `sleep 300` outside, `kill` it inside, assert it is still
alive. If Codex's base file already has the narrow rule, the row keeps
it there.

### 3. No sandbox check for the agent's home

`shellSandboxFor` returns null only when the folder is the home folder
or holds it. A chat whose folder is `~/.agency-agent`, or a project that
holds the agent's home (`AGENCY_AGENT_HOME` set to a folder in the
project), gets a sandbox with the agent's home writable. The folder's
read rule comes after the home's deny, so it is readable too.

That gives a sandboxed command, with no question:

- `policy.json` and the named policies. It can approve everything.
- `settings.json`. An `mcpServers` entry is a command the next start
  runs. `builtinPolicies.ts:112` explains why writes to it always ask.
- `perry-engine.json`, which holds the engine's token.
- Every earlier conversation.

`with-writes` already guards these files with `ownPolicyFileRules`. The
sandbox rule goes around that guard for a whole-line command.

**Fix.** Return null when the folder is the agent's home or holds it.
A folderless chat is fine: its folder is `perry-scratch/<id>`, below the
home. Add both cases to Task 2's table.

### 4. The rule is added to every named policy

Task 9, Step 2b adds the rule to every named policy in one pass. A
person who made a policy from `minimal` chose to be asked. After the
update that policy approves every sandboxed command. The spec says
something else: built-ins except `minimal`, and Perry adds the rule to
the Default policy only. The first review raised the same point about
`minimal`.

**Fix.** Add the rule to `policy.json` only, as the spec says. A named
policy without the rule still gets the sandbox, and its commands ask.
If you want the rule in named policies, make it a button in the policy
editor, so the person adds it.

### 5. Secrets reach the model, and the model can send them out

Tested: the command gets the engine's whole environment.

```text
PROBE_API_KEY=sk-probe  →  inside the sandbox: echo key=$PROBE_API_KEY  →  key=sk-probe
```

The spec lists this as a known gap and says "with no network the command
cannot send it anywhere itself". The model can. `recommended` approves
`https` GET requests and web searches with no question. So text injected
into a file can have the agent run `env` in the sandbox, then fetch a
URL that carries the key. Nobody is asked at either step.

Today the first step asks. `std::env` approves only harmless names, and
`builtinPolicies.ts:58` describes this exact attack as the reason the
read scope is narrow.

**Fix.** A sandboxed command gets a filtered environment.
`shellEnvironment` in `nodeSubprocess.ts:116` already removes a list of
names. For a sandboxed run, also remove the provider keys Agency knows
and any name that contains `KEY`, `TOKEN`, `SECRET` or `PASSWORD`. A
command with no network rarely needs them. A command that does can ask
to leave the sandbox.

A `.env` file in the folder has the same route to the web. That one is
inside the trust you accepted. Say it next to the switch (Decide A).

### 6. Two places where "sandboxed" is not enforced

- **`startDetached` is "not changed"** (Task 5, Step 3). If
  `sandboxed: true` ever reaches it, it is ignored and the command runs
  with no sandbox. Jobs pass false today, so nothing is broken yet. Make
  it refuse, as `run` does, and add the test. It is one line.
- **`sandbox()` never checks that `sandbox-exec` can apply a profile.**
  It checks the platform and that the file exists. If the engine is
  already inside a sandbox, every command fails with "Operation not
  permitted", and the hint then tells the model to use
  `unsandboxed: true` on everything. This fails safe, but it turns the
  feature into more questions than today. Run
  `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` once when
  the host is built, and return null if it fails.

## Decide

### A. A rule that names a path in the folder no longer binds a shell line

Say you have a reject rule on `std::read` for `secrets.json`, or an Ask
rule on `std::write` for `migrations/**`. A step Safe Bash parses still
raises that effect, and your rule still wins. A whole-line command does
not: `for f in *.json; do cat $f; done` raises `std::bash`, which has no
path, and the sandbox rule approves it. So does `node -e` with a file
read in it. Today both stop and ask you.

This follows from "the agent may read and change anything inside the
chat's folder". But it does mean a rule you wrote is skipped without a
word. Three options:

- **Say it (recommended for this plan).** Add a line to the caption
  under the switch and to `docs/dev/sandbox.md`: rules that name files in
  the folder do not apply to sandboxed commands.
- **A list of protected paths in Settings**, passed into `protected` and
  `unreadable`. Small, and it gives you `.env` back.
- **Build the list from the policy's reject rules.** Correct, but globs
  have to become Seatbelt patterns. Not for this plan.

### B. The temp folders are shared

`/private/tmp` and your temp folder are writable and readable. The spec
lists this. It is wider than it looks: a sandboxed command can replace a
file that another program wrote there and will run or read later,
outside the sandbox.

The usual answer is a temp folder for each chat: make only that one
writable and set `TMPDIR` to it. A tool that writes to `/tmp` by name
then fails and asks. I would do this, and measure the failures in Task
4. Your call.

## Edge cases and hidden complexity the plan misses

### Git layouts `shellSandboxFor` does not handle

The plan handles a repo at the folder's top and a worktree. These are
not handled:

| Layout | What happens |
| --- | --- |
| The folder is not a repo and holds repos (`~/code`) | No `.git` is protected. |
| The agent runs `git init` | The new `.git` is not protected. This is the probe in Must fix 1. |
| The folder is a subfolder of a repo | `.git` is above the folder and not writable. Every `git add` and `git commit` fails and asks. |
| Worktrees inside the folder (`.worktrees/x`, Perry's own layout) | A relative `core.hooksPath` is read in each worktree, so `.worktrees/x/.githooks` is writable. |
| Submodules | `.git/modules/<name>/config` and `hooks` are not protected. |
| `.git/config` includes a file in the tree | Tested: writing that file sets `core.fsmonitor`. |
| A worktree | The plan makes the whole main `.git` writable, so other worktrees' state is writable. |
| A protected path that does not exist yet | "Every path is a real path" fails for it. It must still be protected, from its parent's real path. |

No list of paths closes all of these. So do not rely on the list. Must
fix 1 closes the route where nobody is asked. What is left is "a hook
runs when you commit later", which is the same as the known gap for
`package.json` scripts. Change the docs to say the `.git` rules are
extra hardening, not a guarantee. The spec's "protected three ways"
reads as a guarantee.

### `/usr/bin/git` is slow and noisy under `(deny default)`

Seen in the probes. Apple's `git` is a small launcher. In the sandbox it
could not find its temp folder or write its cache, so every call
printed warnings and started `xcodebuild`, about a second each:

```text
git: warning: confstr() failed with code 5: couldn't get path of DARWIN_USER_TEMP_DIR
git: error: couldn't create cache file '/tmp/xcrun_db-…' (errno=Operation not permitted)
```

Codex's base file may allow what it needs. Add a row to Task 3: `git
status` prints nothing on stderr. Also, the user cache folder (next to
the temp folder, ending in `/C`) is not writable. Clang and Swift keep
their module cache there.

### The tool list shows a few credential files

Small and specific, so they fit your rule for acceptable holes. They
should be written down, or denied after the read rules.

- `~/.cargo/credentials.toml` (the crates.io token).
- `~/.config/git/credentials` (plain-text git passwords, if you use the
  store helper).
- `~/.cache/huggingface/token`.
- The "a `bin` folder gives its parent" rule: `~/.docker/bin` gives
  `~/.docker/config.json`, and `~/.local/bin` gives `~/.local/share`,
  where fish and atuin keep shell history.

### A denied read is not a missing file

A tool that reads `~/.npmrc` or `~/.yarnrc.yml` gets "Operation not
permitted", not "No such file". Some tools stop on that. Task 4 should
record these apart from real blocks, because the fix is different.

### Local ports

The plan blocks them because "the engine answers approvals over HTTP".
The engine already needs a token from `perry-engine.json`, which is mode
0600 and in the unreadable home. The better reason to keep them blocked
is everything else on localhost: a Node inspector port, a database,
Ollama, Docker. Keep the block and fix the reason in the docs.

The cost is larger than Task 4 measures. Its Perry test is
`src/engine/scratch.test.ts`. Any test that starts a server fails in the
sandbox. Measure with the engine's HTTP tests too, or the number in the
PR will be better than real use.

### The profile has no guard after PR 1

- **The Mac test does not run in CI.** A change to the profile is
  checked only if someone remembers. A macOS runner for that one file
  would close this.
- **Step 3 of Task 3 loops: "add the narrowest allow" until tests
  pass.** The must-fail rows are the only limit on what gets added. Add
  a unit test that pins the list of allowed services, so every addition
  shows in a diff.
- **Rows to add to Task 3**, all from this review: the `kill` row,
  `ssh-add -l` fails, a write to a file in the agent's home fails, and
  `git status` is quiet.

### `sandboxedEffect` decides by comparing effects

It marks an effect unsandboxed when it "is equal to an effect of a step
whose `inProcess` is not null". `askedOnce` (`safeBash.agency:5388`)
merges equal effects before they are raised, so the result is on the
safe side. But the run decides by step and the question decides by
comparison, which is two sources for one fact. Tag each effect with its
step when the plan is built, and read the tag in both places.

Task 6's test pins ten lines. Add one general check to the recording
host and run the existing Safe Bash test lines through it: if any
question said `sandboxed: true`, no shell in that call ran with
`sandboxed` false.

## Smaller points

- **Agency's scratch folder.** The plan makes all of
  `<agent home>/scratch` writable. The built-in policies approve only a
  run's own folder below it, on purpose (`builtinPolicies.ts:38`). Pass
  the run's folder.
- **Project context files.** The agent reads files such as `AGENTS.md`
  from the folder at the start of a chat. A sandboxed command can write
  them, so injected text can make itself permanent. This is inside the
  trust you accepted. Add it to the known gaps.
- **On by default.** After the update, commands stop asking and
  `policy.json` has a new rule, with nothing shown. One line in the
  release notes or a first-run note would do.
- **The hint.** It is added on "Operation not permitted" or "Could not
  resolve host". With Must fix 1 a wrong guess costs one question, not a
  run outside the sandbox.

## What holds

Checked in the code:

- A rule for the effect is read before `"*"` (`policy.ts:84`). A reject
  or Ask rule wins over the sandbox rule.
- `sandboxed: true` matches `"true"` (`policy.ts:264`).
- The origin comes from the module's path (`origin.ts`). A tool the
  agent writes cannot get `std::safeBash`.
- Perry appends the rule to the end of `"*"`, so an earlier wildcard
  reject still wins.
- A plan that runs the `agency` program and a job both carry
  `sandboxed: false`.

Checked with `sandbox-exec`:

| Probe | Result |
| --- | --- |
| Write `.git/config` or a hook directly | Blocked |
| Hard link to `.git/config` or a hook, then write the link | Blocked: the link is refused |
| Hard link to a file outside, to read or write it | Blocked |
| An ordinary hard link in the folder | Works, so pnpm and git are fine |
| `.GIT/hooks/x`, `mv .GIT x` | Blocked |
| The home folder through `/System/Volumes/Data` | Blocked |
| Connect to a Unix socket in a writable temp folder | Blocked, so the SSH agent and Docker's socket are out of reach |
