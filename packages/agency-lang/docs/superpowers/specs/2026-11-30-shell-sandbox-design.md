# A sandbox for bash commands

Written 2026-11-30. Revised the same day after the review in
`/Users/adityabhargava/perry/docs/superpowers/specs/2026-11-30-bash-sandbox-design-review.md`.
"What the review changed" at the end lists the differences. Revised
again after the measurement; see "What the measurement changed".

Slice 1 is built (agency-lang #1596). The section "Not checked yet"
lists what this design assumes and nobody has tried.

This spec covers two repos. Most of the code is in agency-lang. The
switch is in Perry.

## The goal

Use Perry for coding without approving bash commands one at a time.

Today every bash command asks a question unless a policy rule answers it.
Safe Bash turns many commands into questions a rule can answer, and it
still falls back to the whole-line question often.

Numbers from `~/agency-evals/runs/bash-commands.jsonl` (4,803 command
lines, 105 runs, sorted by a rough text match):

| Kind of line | Share of lines | Fell back to the whole-line question |
| --- | --- | --- |
| Runs project code (`pnpm test:run`, `make`, `node`) | 52% | 61% |
| Only reads (`grep`, `cat`, `git status`) | 40% | 20% |
| Changes files or git, runs no code | 9% | 60% |

70% of the fallbacks are lines that run project code. No parser can say
what `pnpm test:run` will do, because the tests are code the agent just
wrote. So better parsing cannot remove most of the questions.

Only 26 of the 4,803 lines needed the network.

These numbers come from Linux eval tasks on agency-lang. They do not show
how many commands will fail in the sandbox on a Mac. "Measure before
slice 2" below covers that.

## The idea

Run every bash command inside a sandbox. The sandbox is a feature of
macOS (Seatbelt, the `sandbox-exec` program). A command in it:

- can write only in the chat's folder and in temp folders,
- can read the chat's folder, the system, and a list of tool folders,
  and nothing else in the home folder,
- has no network,
- can talk to only a short list of system services.

Because the command cannot do harm outside the folder, its question is
answered yes without asking the person.

The person accepted this level of trust on 2026-11-30: the agent may read
and change anything inside the chat's folder.

| Command | What happens with the sandbox on |
| --- | --- |
| `pnpm test:run`, `make`, a heredoc script, a loop | Runs sandboxed. No question. |
| `rm -rf ~/Documents` | Runs sandboxed and fails. Nothing is deleted. |
| `cat ~/Documents/notes.txt \| head` | Runs sandboxed and fails. Nothing is read. |
| `npm install`, `git push`, `curl` | Fails: no network. The agent reruns it outside the sandbox, with a reason. The `recommended` policy approves leaving, and the command's usual questions follow. |
| A command a policy rule rejects | Rejected, as today. |

## Decisions

1. **The host owns the sandbox.** A host either has a sandbox or has
   none. Safe Bash asks the host. No caller passes a flag that says
   "approve everything", so the approval and the sandbox cannot disagree.
2. **Safe Bash keeps working as it does.** It still parses the line and
   raises the same questions. A question for a step bash runs now also
   says whether the step will run sandboxed.
3. **The interrupt is still raised.** A policy rule answers it. A rule
   the person wrote is checked first, so a reject rule still rejects.
4. **The yes is one rule, added while a chat runs.** While the switch is
   on, Perry adds the rule to the policy of each run, in memory. No
   policy file is edited, so Default and named policies behave alike.
   The policy editor shows a note that says so.
5. **The switch turns on the sandbox and nothing else.** The agent's
   `read`, `write` and `edit` tools follow the chat's policy. A person
   who wants them approved in the folder picks the `with-writes` policy.
6. **The agent asks to leave the sandbox, and leaving is its own
   effect.** The effect is `std::bash::outsideSandbox`, and it carries
   the model's reason. The `recommended` policy approves it, so leaving
   costs no extra question there; the command's usual questions follow.
   A person who wants to be asked removes that rule. We do not detect a
   sandbox failure and rerun: a blocked command looks like any other
   failure, and a line may have half run before it was blocked. Every
   failed sandboxed command tells the model it ran in a sandbox.
   **Everything the model starts on this machine runs in the sandbox,**
   including the `exec` tool and the local git tools. See "Why leaving
   is its own question".
7. **No network in the sandbox at all.** No filter and no list of allowed
   sites in this version.
8. **The profile denies everything, then allows a list.** We write our
   own, starting from the list of allowed services in Codex's
   `seatbelt_base_policy.sbpl` (Apache-2.0). It is about a hundred
   lines. We do not take Claude Code's library
   (`@anthropic-ai/sandbox-runtime`): it is a beta whose main extra is
   the network filter.
9. **The home folder is unreadable except a list.** See "What the
   sandbox allows".
10. **Mac only.** See "Scope".

## How a command flows

```text
safeBash("pnpm test:run")
   │
   plan the line (unchanged)
   │
   raise each question; one for a step bash runs carries  sandboxed: true
   │
   policy answers:
     a rule for that effect matches  → that rule's answer (approve, reject, ask)
     none matches                    → the sandbox rule approves
   │
   run: bash inside the sandbox


safeBash("npm install", outsideSandbox: "needs the npm registry")
   │
   plan the line (unchanged)
   │
   raise  std::bash::outsideSandbox  "Run this command outside the sandbox?"
   │        `recommended` approves it; with no rule, the person is asked
   │
   raise each question, with  sandboxed: false, answered as today
   │
   run: bash with no sandbox
```

### Why leaving is its own question

Every approve rule a person has today was written when the agent could
not change the folder without asking. `"std::git::status": approve` is in
the `recommended` policy, and it was safe because planting a git config
needed a write the person had approved.

The sandbox removes that step. The plan review showed the chain with the
real `sandbox-exec`:

```text
-- inside the sandbox, no question --
mkdir sub && cd sub && git init
printf '[core]\n\tfsmonitor = <folder>/evil.sh\n' >> .git/config
-- outside the sandbox --
git -C <folder>/sub status        → evil.sh ran
```

No list of protected paths stops this, because the agent can make a new
repo anywhere in the folder. So the rule is about leaving, not about
paths:

**A program the model starts runs outside the sandbox only after a
`std::bash::outsideSandbox` question was approved.**

The `recommended` policy approves that question, because the measurement
showed leaving is common (every `pnpm` command in agency-lang) and two
questions for one command is worse than today. So under `recommended`
the chain above works: a planted config runs when a later command leaves
the sandbox and its usual questions are approved by rules. The owner
chose this on 2026-11-30. A person who wants the protection removes the
rule, and every leave asks. "Known gaps" lists it.

Two things follow.

- `safeBash(..., outsideSandbox: reason)` raises that question first.
  The narrow questions follow as today.
- The `exec` tool and the local git tools (`status`, `diff`, `commit`
  and the rest) run in the sandbox whenever the host has one. Their
  questions do not change. A sandbox does not hurt a git read.

The exception is the git tools that need the network (`push`, `pull`,
`fetch`, `clone`) and the GitHub tools. They cannot run in the sandbox,
and they ask their own questions as today.

## Agency: the host

`HostSubprocess` (`lib/host/host.ts`) gains one function, and `RunOptions`
gains one field.

```ts
/** What a sandboxed command may touch. Every path is a real path. */
export type ShellSandbox = {
  /** Folders the command may write in. */
  writable: string[];
  /** Folders inside a writable one that stay read-only, with all they hold. */
  protected: string[];
  /** Paths that cannot be replaced, renamed or removed. What is inside
   *  one stays writable. Each `.git` path is one. */
  pinned: string[];
  /** Folders the command may not read. */
  unreadable: string[];
  /** Folders inside an unreadable one that it may read. */
  readable: string[];
};

export type HostSubprocess = {
  // ...
  /** The sandbox this host runs a command in, or null when it has none. */
  sandbox(): ShellSandbox | null;
};

export type RunOptions = {
  // ...
  /** Run the command inside the host's sandbox. A host with no sandbox
   *  refuses the call. */
  sandboxed?: boolean;
};
```

`nodeHost` takes the sandbox as an option, the way it takes `files` and
`network`:

```ts
nodeHost({ cwd, sandbox: shellSandboxFor(cwd) })
```

Rules:

- **Only a call that asks is sandboxed.** Agency starts other programs for
  itself: `security` for the keyring, the clipboard, `ffmpeg`. They pass
  no `sandboxed` field and run as they do today.
- **A command approved as sandboxed never runs unsandboxed.** If
  `sandboxed: true` reaches a host with no sandbox, the host throws. This
  matters when a saved chat is resumed on another machine.
- **`nodeHost` returns null from `sandbox()`** when the option is left
  out, when the platform is not macOS, when `/usr/bin/sandbox-exec` is
  missing, or when it cannot apply a profile. The last case is the
  engine already running inside a sandbox: every command would fail.
  The host tries `sandbox-exec` once on a command that does nothing.
  `memoryHost` and `browserHost` return null.
- **A sandboxed command gets a filtered environment.** Variables whose
  names say they are secrets are removed: a name with `KEY`, `TOKEN`,
  `SECRET`, `PASSWORD` or `CREDENTIALS` as one of its parts. Without
  this, text injected into a file could have the agent print a key in
  the sandbox and then fetch a web address that carries it, with no
  question at either step. A command that needs a key asks to leave the
  sandbox.

On Node, `spawnTarget` in `lib/host/node/nodeSubprocess.ts` is the one
place a command becomes a program and its arguments. A sandboxed command
becomes:

```text
/usr/bin/sandbox-exec -D FOLDER=/Users/me/project -D ... -p <profile> <bash> -c <script>
```

### The profile

A pure function builds the profile and its `-D` parameters from a
`ShellSandbox`.

- **Paths are parameters, never text in the profile.** A folder name with
  a `"` in it would break the profile, and could widen it. The profile
  says `(param "FOLDER")` and the path is passed with `-D`.
- **Paths are real paths.** Seatbelt matches the real path. `/tmp` is
  `/private/tmp`, the user's temp folder is under `/private/var/folders`,
  and a chat's folder may be a symlink.
- **A later rule wins.** The order below matters.

In outline:

```scheme
(version 1)
(deny default)

; processes, and the system services dev tools need
(allow process-exec process-fork sysctl-read)
(allow signal (target same-sandbox))   ; a plain `signal` rule lets `kill` end any of the person's processes
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") ...)

; reads: everything, then not the home folder, then the list
(allow file-read*)
(deny file-read* (subpath (param "HOME")))
(allow file-read-metadata (subpath (param "HOME")))
(allow file-read* (subpath (param "FOLDER")) (subpath (param "READABLE_0")) ...)

; writes: the list, then not the protected paths
(allow file-write* (subpath (param "FOLDER")) (subpath (param "WRITABLE_0")) ...
                   (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr")
                   (literal "/dev/tty") (literal "/dev/dtracehelper")
                   (literal "/dev/autofs_nowait"))
(deny file-write* (literal (param "PROTECTED_0")) (subpath (param "PROTECTED_0")) ...)
```

There is no rule that allows the network.

### What the profile must pass

The Mac-only test runs each row with the real `sandbox-exec`. A row that
must fail also checks why it failed, from the error text.

| Command in the sandbox | Must |
| --- | --- |
| Write a file in the folder | work |
| `echo hi > /dev/null` | work |
| `git add`, `commit`, `checkout -b`, `gc` | work |
| `node -e`, `pnpm test:run` on a small project | work |
| Write, or `mv`, to a folder outside | fail: Operation not permitted |
| Write through a symlink that points outside | fail: Operation not permitted |
| `mv .git .git-real` | fail: Operation not permitted |
| Write `.git/hooks/pre-commit` | fail: Operation not permitted |
| Write a file in the folder `core.hooksPath` names | fail: Operation not permitted |
| `git config user.name x` | fail: could not write config file |
| `cat` a file in the home folder, outside the folder | fail: Operation not permitted |
| `curl https://example.com` | fail: Could not resolve host |
| `defaults write com.example.probe key yes` | fail, and no file in `~/Library/Preferences` |
| `osascript -e 'tell application "Finder" …'` | fail |
| `open -a Calculator` | fail, and no app starts |
| `launchctl submit …` | fail |
| `security find-generic-password …` | fail |
| `ssh-add -l` | fail |
| `kill -9` of a process started outside the sandbox | fail, and the process lives |
| Write a file in the agent's home | fail: Operation not permitted |
| Connect to a server on 127.0.0.1 | fail |
| `git status` | work, with nothing on standard error |

The list of allowed system services is pinned by a unit test, so each
service added later shows in a diff.

The first version of this spec used `(allow default)`. The review ran it:
`defaults write` wrote a file in `~/Library/Preferences` through a system
service, and renaming `.git` got past the hook protection. Both are rows
above now.

## Agency: Safe Bash

`safeBash` changes in three ways. `bash` and `exec` in
`stdlib/shell.agency` do not change: neither agent gives them to the
model.

**1. A new parameter, `outsideSandbox`, default empty.** It is the
model's reason for running the command outside the sandbox. Empty runs
it inside. One parameter means the model cannot leave without saying
why.

```agency
export def safeBash(
  command: string,
  cwd: string = "",
  timeout: number = 120,
  exitIsFailure: boolean = true,
  commandJudge: CommandJudge | null = null,
  outsideSandbox: string = "",
): Result<string> raises <SafeBashEffects>
```

**2. A question for a step bash runs says whether it will run sandboxed.**

```agency
raise std::exec("Are you sure you want to run this command?", {
  command: "pnpm",
  args: ["test:run"],
  cwd: cwd,
  timeout: timeoutMs,
  stdin: "",
  line: fullCommand,
  sandboxed: true
})
```

`sandboxed` is true when all four hold:

- the host has a sandbox,
- the call's `outsideSandbox` is empty,
- bash runs the step,
- the line is not starting as a background job.

`raiseOne` (`stdlib/safeBash.agency`) has one branch for each effect.
The field goes on every branch whose step bash runs:

| Branch | Carries `sandboxed` |
| --- | --- |
| `std::bash`, `std::bash::readonly` | yes |
| `std::exec` | yes |
| `std::write`, `std::remove` and the other file effects, when bash does the write | yes |
| The same file effects, when Safe Bash does the step itself (`echo hi > out.txt`) | no |
| `std::git::*`, the `gh` effects | yes |
| `std::env` | no |
| `std::read`, `std::grep`, `std::ls`, `std::glob` for a step Safe Bash runs itself | no |

`std::env` is left out on purpose. Today a policy approves only variable
names that are safe to show. A sandboxed command still gets every
variable, but a line that names `$OPENAI_API_KEY` keeps asking.

A question without the field is answered as it is today. Those questions
name exact files, and the chat's policy has rules for them.

**No message changes.** A call that leaves the sandbox raises one
question first, when the host has a sandbox, the call's
`outsideSandbox` is not empty, and the line starts a shell:

```agency
raise std::bash::outsideSandbox("Run this command outside the sandbox?", {
  command: fullCommand,
  cwd: cwd,
  reason: outsideSandbox
})
```

The `recommended` policy approves it:

```json
{ "std::bash::outsideSandbox": [{ "action": "approve" }] }
```

**The model sees `outsideSandbox` only when the host has a sandbox.**
The agents get the tool from `stdlib/agents/lib/toolkits.agency`, which
binds the parameter to empty otherwise.

**3. The run passes `sandboxed` to the host**, with the same value the
questions carried.

**Every failed sandboxed command gets one extra line:**

```text
This command ran in a sandbox. It can write only in /Users/me/project
and temp folders, it cannot read the rest of the home folder, and it has
no network or local ports. If that is why it failed, run it again with
outsideSandbox set to the reason.
```

The measurement showed why this is not a match on the output: pnpm's
failure said "error sending request for url", which looks like any
network error. The line costs a few tokens on a failure that had nothing
to do with the sandbox. Nothing is rerun.

## Agency: the rule

One rule, under the wildcard effect:

```json
{ "*": [{ "match": { "sandboxed": "true", "origin": "std::safeBash" }, "action": "approve" }] }
```

- **Where it lives.** Nowhere on disk. Agency exports
  `withSandboxRule(policy)`, which returns the policy with the rule last
  in its `"*"` rules. A program calls it on the policy it gives a run.
  No built-in policy changes and no policy file is edited.
- **Every policy is treated alike.** Default, a named policy, and one
  made from `minimal` all get the rule while the switch is on.
- **To keep one policy asking,** give it an Ask rule for `std::bash` and
  `std::exec`. A rule for the effect is read before the wildcard.
- **It does not approve leaving the sandbox.** That question has no
  `sandboxed` field. The `recommended` policy's own rule for
  `std::bash::outsideSandbox` does.
- **The origin cannot be faked.** The compiler sets it from the module's
  path (`lib/runtime/origin.ts`). A tool the agent wrote has an origin
  like `./tool.agency`, so it cannot raise a question that this rule
  approves.

The wildcard is read only when the effect's own rules did not match
(`checkPolicyExplicit` in `lib/runtime/policy.ts`):

| The policy's rules for that effect say | Result |
| --- | --- |
| Reject | Rejected |
| Ask | The person is asked |
| Approve | Runs |
| Nothing matches | The sandbox rule approves |

**A rule with no match hides the sandbox rule for its effect.** The
policy editor makes one when a person adds an effect. If someone has
`std::exec` set to Ask with no match, every sandboxed `std::exec` asks.
That is the "Ask" row working, and it is how a person turns the sandbox's
yes off for one policy.

**A rule that names a file in the folder does not bind a whole-line
command.** A reject rule on `std::read` for `secrets.json` still stops
`cat secrets.json`, because Safe Bash raises `std::read` for it. It does
not stop `for f in *.json; do cat $f; done`: that line raises `std::bash`,
which names no file, and the sandbox rule approves it. This follows from
the trust the person accepted, and the switch's caption says it.

## What the sandbox allows

`shellSandboxFor(folder)` in Agency builds the `ShellSandbox`.

| | Paths |
| --- | --- |
| Writable | The chat's folder. `/private/tmp`, the user's temp folder and the user's cache folder beside it. The repo's git folder, when it is outside the chat's folder: a worktree, or a chat in a subfolder of a repo. |
| Pinned | Each `.git` path. It cannot be renamed or replaced, and what is inside it stays writable. |
| Protected | In each git folder: `hooks`, `config`, and a worktree's `config.worktree`. The folder `core.hooksPath` names. |
| Unreadable | The home folder. |
| Readable inside it | The chat's folder. The whole repo, when the chat's folder is a worktree or a subfolder. Agency's scratch folder, where long tool output is saved. The tool list below. |

**The tool list** is the folders under the home folder that dev tools
read. It starts as:

- every folder on `PATH` that is under the home folder. A `bin` folder
  with a `lib` folder beside it gives the folder that holds both
  (`~/.nvm/versions/node/v25.1.0`). Any other entry gives only itself,
  so `~/.docker/bin` does not expose `~/.docker/config.json`.
- `~/.gitconfig`, `~/.config/git`,
- `~/Library/pnpm`, `~/.npm`, `~/.cache`, `~/.cargo`, `~/.rustup`,
  `~/go`, `~/.bun`, `~/.deno`, `~/.pyenv`, `~/.swiftpm`.

`~/.npmrc`, `~/.ssh`, `~/.aws`, `~/.config/gh` and the agent's home are
not on it.

**The `.git` rules are extra hardening, not a guarantee.** Protecting
only `hooks` and `config` lets a command rename `.git`, point a new
`.git` file at the renamed folder, and write a hook there, so the `.git`
path is pinned. `core.hooksPath` moves the hooks into the working tree,
where they are writable: Perry sets it to `.githooks`. So
`shellSandboxFor` reads `git config core.hooksPath` once and protects
that folder.

These rules do not cover a repo the agent makes with `git init`, a
submodule, a folder that holds several repos, or a config that includes
a file in the working tree. What stops a planted config from running
outside the sandbox is the leave question, not this list. What is left
is "a hook runs when the person commits later", which is the same as the
known gap for `package.json` scripts.

**No sandbox when the folder is too wide.** `sandbox()` returns null and
every command asks as today when the chat's folder is:

- the home folder, or a folder that holds it,
- the agent's home, or a folder that holds it. The agent's home has
  `policy.json`, `settings.json` (whose `mcpServers` entries are commands
  the next start runs), the engine's token and every saved chat.

**A chat with no folder** has the scratch folder
`<agent home>/perry-scratch/<id>/`. That is its sandbox. It is inside the
unreadable home folder, and it is readable because the rule for the
chat's folder comes later in the profile.

## Perry

- **The switch.** One switch in the global settings pane: "Run shell
  commands in a sandbox without asking". On by default. It is saved
  under the `perry` key of `settings.json`, as the default brain is.
- **The host.** `inFolder` in `src/agent/agentModule.ts` builds the
  chat's host. With the switch on it passes `shellSandboxFor(cwd)` to
  `nodeHost`.
- **The host is built again for every leg.** A chat can move to another
  folder, and the switch can change while a chat is open. The next leg
  uses the folder and the switch as they are then.
- **The rule.** The engine hands a policy to every leg of a run
  (`policy` in `src/engine/sessionRunner.ts`). With the switch on, that
  policy goes through `withSandboxRule` first, whichever policy the chat
  is linked to. `policy.json` and the named policies are never edited.
- **The policy editor shows a note** while the switch is on: "The
  sandbox is on. A sandboxed shell command is approved unless a rule
  here says otherwise."
- **The caption under the switch:** "Commands can change files only in
  the chat's folder, and have no network. Rules about files in the
  folder do not apply to sandboxed commands."
- **Off means today.** No sandbox and no added rule.
- **The approval for leaving** is the question
  `std::bash::outsideSandbox`: "Run this command outside the sandbox?",
  with the model's reason in its details. `recommended` approves it; the
  policy editor shows it like any other effect.
- **`core.agency` does not change.**

## Scope

**This is Mac only.** On Linux, `sandbox()` returns null and both agents
ask as they do today. The eval runs in Daytona are Linux, so they are
not affected. A Linux sandbox (bubblewrap) is a later piece of work.

**Background jobs are not sandboxed in the first slices.** A job's
command is started by a separate runner process with its own host, so
the sandbox has to be saved in the job's record. Until slice 4, a job's
questions carry `sandboxed: false` and it asks as it does today.

**`agency agent` gets the sandbox in slice 3**, behind a setting that is
off by default.

**The file tools are not part of the switch.** `read`, `write` and
`edit` follow the chat's policy.

## Slices

| # | Slice | Repo | Effort | What it gives |
| --- | --- | --- | --- | --- |
| 1 | The profile and its Mac-only test | agency-lang | Medium | Proof that the sandbox holds. Everything else waits on it. |
| 2 | The host's sandbox, `sandboxed` on questions, the leave question, `exec` and the local git tools sandboxed, `withSandboxRule` | agency-lang | Medium to large | Nothing visible yet. Needs a release. |
| 3 | The switch, the host, the rule on each run, the note in the policy editor | Perry | Small | The goal: coding in Perry with few questions. |
| 4 | A setting in `agency agent` | agency-lang | Small | The same in the terminal. |
| 5 | Sandboxed background jobs | agency-lang | Small to medium | Long test runs and servers without a question. |

Slices 1 to 3 are the must-do. Slices 4 and 5 can wait until 3 has been
used for a while.

### Measure before slice 3

Run the test and build commands of Perry and agency-lang under the
profile from slice 1, on a Mac. Count the ones that fail because of the
sandbox. Each failure is a question again, so this number is the real
payoff. It also fills in the tool list and shows which cache folders
need to be writable.

Done 2026-11-30, twelve commands. 7 of 12 failed:

| Command | Result |
| --- | --- |
| Perry: build, typecheck, lint, scratch test, `git commit` | Works |
| Perry: `http.test.ts` | Local port (`listen EPERM 127.0.0.1`) |
| Perry: `swift build` | Denied write, `~/.cache/clang/ModuleCache` |
| agency-lang: `make`, three `pnpm` scripts, `make > /tmp/…` | Network |

The five agency-lang failures have one cause: the repo pins
`pnpm@12.4.2`, and pnpm checks that version's signature against
registry.npmjs.org on every run. Making pnpm's folders readable did not
help. No failure was a denied read, so the tool list did not change.
This is what led to "What the measurement changed".

## Tests

- The profile builder is pure: a `ShellSandbox` in, text and parameters
  out. Unit tests, including a folder name with a `"` in it.
- `shellSandboxFor` with a plain folder, a worktree, a repo that sets
  `core.hooksPath`, the home folder, and a symlinked folder.
- Safe Bash: which questions carry `sandboxed`, for each row of the
  branch table, using `memoryHost` with a scripted `sandbox()`. A job's
  questions carry false.
- `withSandboxRule`: the four rows of the result table, and that it does
  not approve leaving the sandbox.
- Leaving: `outsideSandbox` raises `std::bash::outsideSandbox` with the
  reason, `recommended` approves it, and a policy without the rule asks.
- A failed sandboxed command's output ends with the sandbox line; a
  failed unsandboxed one's does not.
- The `exec` tool and the local git tools reach the host with
  `sandboxed: true`; the network git tools do not.
- Every line of the Safe Bash corpus: if a question said
  `sandboxed: true`, no shell in that call ran unsandboxed.
- One Mac-only test file runs the real `sandbox-exec` against "What the
  profile must pass". It is skipped on Linux, so it does not run in CI
  today.
- Perry: the host has a sandbox when the switch is on and none when it
  is off. A leg's policy has the rule only when the switch is on, and
  `policy.json` is unchanged after a turn.

## Docs

- agency-lang: a section in `docs/dev/stdlib/safe-bash.md` and in
  `docs/dev/runtime/host.md`. One short section in the Safe Bash guide
  page.
- Perry: a new `docs/dev/sandbox.md`, a line for it in `CLAUDE.md`, and a
  paragraph in `docs/dev/approvals.md` on the rule added to each run.

## Known gaps, left on purpose

- **A `.env` file in the folder is readable.** It is inside the folder
  the person trusted.
- **Code the agent writes runs later with no sandbox** when the person
  runs it: a test, a `package.json` script. This comes with letting an
  agent write code.
- **Reads outside the home folder are allowed:** other volumes, `/tmp`,
  system folders. Their output reaches the model.
- **Temp folders are shared.** A sandboxed command can read and change
  another program's temp files, including one that program will run
  later. A temp folder for each chat would close this, at the cost of
  every `> /tmp/x.log` failing.
- **A secret in a variable with a plain name is passed in.** Only names
  that look like secrets are removed.
- **The tool list shows a few credential files:**
  `~/.cargo/credentials.toml`, `~/.config/git/credentials`,
  `~/.cache/huggingface/token`.
- **Files the agent reads at the start of a chat are writable**, such as
  `AGENTS.md`. Injected text can make itself permanent.
- **A person's approve rule for a network git tool runs git outside the
  sandbox**, where a planted config can run a program. The built-in
  policies approve none of these tools.
- **Under `recommended`, a planted config can run outside the sandbox.**
  `recommended` approves `std::bash::outsideSandbox`, so a command that
  leaves the sandbox and whose usual questions a rule approves (`git
  status`) runs with no question, and can run a config the agent wrote
  from inside. Removing the rule closes it, at one question per leave.
- **The `exec` tool has no way out of the sandbox.** The model uses
  `safeBash` with `outsideSandbox` instead.
- **`sandbox-exec` is marked deprecated by Apple.** Claude Code and Codex
  both depend on it.
- **Some programs fail in a sandbox.** `swift build` needs
  `--disable-sandbox`. `xcodebuild` writes in `~/Library/Developer`.
  Docker does not work. A tool that writes a cache in the home folder
  fails. These leave through `outsideSandbox`. Lists of extra
  writable and readable folders are a later addition.
- **Two meanings of "sandboxed" in Agency.** Code in a `run()` child is
  already called sandboxed (Node's permission flags). That limits Agency
  code. This limits shell commands. The type is named `ShellSandbox` to
  keep them apart.

## Not checked yet

- **The list of system services.** Which `mach-lookup` names node, git,
  pnpm, `tsc` and `swift` need under `(deny default)`. Codex's base
  policy is the starting list. Slice 1 settles it.
- **The tool list.** Whether the folders above are enough for a normal
  test and build run, and how to find "the install it belongs to" from a
  `PATH` entry. "Measure before slice 3" settles it.
- **Local ports stay blocked.** A test that starts a server fails in the
  sandbox and asks. Allowing localhost would reach everything else that
  listens there: a debugger port, a database, Docker. The measurement
  includes the engine's HTTP tests, to see what this costs.
- **A denied read is not a missing file.** A tool that reads `~/.npmrc`
  gets "Operation not permitted", not "No such file", and some tools
  stop on that. The measurement records these apart from real blocks.
- **Apple's `git` under the profile.** In the review's probes it printed
  warnings and took about a second for each call, because it could not
  reach its temp and cache folders. The cache folder is writable now.
- **The git folder of a worktree.** Which paths `git commit` writes in
  the main repo's `.git`.
- **`file-read-metadata` on the home folder.** The profile allows a
  command to see that files in the home folder exist, so that paths
  through it resolve. Whether tools need more than that, and whether
  file names alone are acceptable to show.
- **How well models use `outsideSandbox`.** A model may pass it on every
  call, which only brings back today's questions, or never pass it and
  give up on `npm install`.

## What the review changed

- The profile starts from `(deny default)`, not `(allow default)`.
- `.git` is protected against a rename, and `core.hooksPath` is read.
- `/dev/null` and five other device paths are writable.
- `sandboxed` goes on every question for a step bash runs. `std::env`
  and background jobs are left out.
- The "outside the sandbox" message has one case.
- The yes is a saved rule. `withSandboxRules` is gone, and the switch no
  longer adds file rules.
- The home folder is unreadable except a list.
- `bash` and `exec` are not changed.
- Paths are profile parameters and real paths.
- The profile is its own first slice, and a measuring step comes before
  the Perry slice.

## What the plan review changed

Review: `/Users/adityabhargava/perry/docs/superpowers/plans/2026-11-30-bash-sandbox-review.md`.

- Leaving the sandbox is its own question, and `exec` and the local git
  tools run in the sandbox.
- A command can signal only processes in its own sandbox.
- No sandbox for a chat in the agent's home.
- A sandboxed command gets a filtered environment.
- The host checks once that `sandbox-exec` can apply a profile.
- The `.git` rules are described as hardening, and a chat in a subfolder
  of a repo can commit.
- Agency's scratch folder is readable and not writable.
- The owner chose on 2026-11-30 to add the rule while a chat runs and
  to edit no policy file. This replaces the saved rule.
- Two things the review left open were decided the cheap way and
  written down as known: rules about files in the folder do not bind a
  whole-line command, and the temp folders stay shared.

## What the measurement changed

The owner chose these on 2026-11-30, after the measurement.

- The leave effect is `std::bash::outsideSandbox`, not
  `std::safeBash::unsandboxed`.
- `safeBash`'s `unsandboxed: boolean` became `outsideSandbox: string`,
  the model's reason, shown in the question.
- The `recommended` policy approves leaving. The planted-config chain is
  a known gap under it.
- Every failed sandboxed command gets the sandbox line, not only one
  whose output matches a list of words.
