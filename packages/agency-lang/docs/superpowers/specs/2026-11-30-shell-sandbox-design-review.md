# Review: a sandbox for bash commands

Reviewed 2026-11-30 against agency-lang `bdd8fb470` and Perry `99deff4`.
Spec: `/Users/adityabhargava/perry/docs/superpowers/specs/2026-11-30-bash-sandbox-design.md`

## Verdict

The design is sound: the host owns the sandbox, the question still goes
through the policy, and the agent asks to leave the sandbox. That is the
right way to do it, and it uses Agency's policies instead of building a
second approval path.

The profile is not safe yet. I ran the spec's profile with
`sandbox-exec` and got three results that change the design:

1. A command wrote outside the folder through a system service.
2. A command got past the `.git` protection, and the person's next
   commit ran a hook the command planted.
3. The profile as written stops git from working at all.

Below, "Must fix" lists what to change before building. "Decide" lists
choices for you. "Answered" settles most of "Not checked yet" from the
code.

## Must fix

### 1. `(allow default)` lets a command write anywhere through a system service

Tested. Inside the spec's profile:

```text
$ defaults write com.example.perry-sandbox-review probe yes   → works
```

The file landed in `~/Library/Preferences`, outside every writable
folder. `defaults` asks a system service (`cfprefsd`) to do the write,
and the file rules only check the command's own writes. Other services
can be used the same way:

- `launchctl` can start a job outside the sandbox, and that job can do anything.
- `open` and `osascript` can start or script other apps.
- `security` can read or delete keychain items. Agency saves keys with
  `security`, so a sandboxed command can probably print the saved API key.
  I did not try this one.

So "cannot do harm outside the folder" is false with `(allow default)`.
"Apple Events" in "Not checked yet" is the visible part of a wider gap.

**Fix:** start from `(deny default)` and allow only what dev tools need:
process exec and fork, file reads, a short list of system services
(mach-lookup), and sysctl reads. Codex's `seatbelt_base_policy.sbpl`
(Apache-2.0) and Claude Code's `sandbox-runtime` profile both do this,
and both list the services that node, git and compilers need. Copy one
of them instead of writing the list from scratch. Decision 6 then
changes: the profile is closer to a hundred lines than ten. It is still
our own profile and still has no network filter, so the reason for not
taking the library still holds.

This is the first thing to build and test, because the rest of the
design depends on it.

### 2. The `.git` protection can be bypassed by renaming `.git`

Tested end to end with the spec's profile:

```text
mv .git .git-real                        → works (only hooks/ and config are denied)
printf 'gitdir: .git-real' > .git        → works
write .git-real/hooks/pre-commit         → works
git config user.name planted             → works
-- outside the sandbox, the person runs git commit --
HOOK-RAN
```

**Fix (tested):** also deny writes to the `.git` path itself:
`(deny file-write* (literal "<folder>/.git"))`. With that rule the
rename is refused, and `git add`, `commit`, `checkout -b` and `gc` still
work. In a worktree, `.git` is a file, and the same literal rule
protects it. Its git folder in the main repo needs the same treatment:
deny writes to the main `.git` itself, to its `hooks` and `config`, and
to the worktree's own `config.worktree`.

**`core.hooksPath` defeats the protection anyway.** Perry itself sets
`core.hooksPath = .githooks`, which is in the working tree and writable.
Protecting `.git/hooks` does nothing for Perry. When the sandbox is built,
read `git config core.hooksPath` once and protect that folder too. The
alternative is to move hooks to "Known gaps" next to `package.json`
scripts. Protecting the folder is one line, so do that.

### 3. The writable list leaves out `/dev/null`, which breaks git

Tested. With the profile exactly as written:

```text
echo hi > /dev/null       → Operation not permitted
git config user.name x    → fatal: could not open '/dev/null' for reading and writing
```

The `git config` row in the spec's test table fails for this reason, not
because of the config protection. Add `/dev/null`, `/dev/stdout`,
`/dev/stderr`, `/dev/tty`, `/dev/dtracehelper` and `/dev/autofs_nowait`
to the writable list. That is Claude Code's list. Also make the Mac-only
test check why a command failed, not just that it failed.

### 4. `sandboxed` must go on every question for a step that bash runs, not only `std::bash`

The spec shows only the `std::bash` question. `raiseOne` in
`stdlib/safeBash.agency:6776` has one branch per effect, and a step that
bash runs raises several of them:

- `pnpm test:run` gets a narrow `std::exec` question, not `std::bash`.
  That is the 39% of project-code lines that did not fall back to the
  whole-line question.
- `$FOO` in a line raises `std::env`.
- `git commit` in a line raises the `std::git::*` effects.

If only `std::bash` carries `sandboxed: true`, most of the questions in
the goal still get asked. The spec should list which branches carry the
field. It should also say what `std::env` means under the sandbox. Today
only safe variable names are approved. Approving every name is consistent
with the known gap "environment variables are passed in", and it is a
choice worth writing down.

`raiseAll` and `raiseOne` are also used by `startJob`, through
`approvedPlan` with `background: true`. Until slice 4, `sandboxed` must be
false whenever the line runs as a job. Otherwise a job is approved as
sandboxed and its runner starts it with no sandbox. The host's throw only
catches that if the runner's host has no sandbox at all.

### 5. The "outside the sandbox" message would also show on steps Safe Bash runs itself

The spec says a `sandboxed: false` question on a host that has a sandbox
says "outside the sandbox". Steps Safe Bash runs itself (`cat`, `grep`,
`echo > file`) also carry `false`, so they would get that message, and it
would be wrong for them. Show the message only when bash runs the step
and the call passed `unsandboxed: true`.

## Decide

### A. Reads outside the folder are approved without asking

The trust you accepted is "anything inside the chat's folder". The design
goes further than that. `cat ~/Documents/notes.txt | head` runs in bash,
so it is sandboxed and approved, and the file reaches the model. The
plain `cat ~/Documents/notes.txt` is run by Safe Bash itself and still
asks. "Known gaps" mentions this ("can read most of the disk"), but "The
idea" should say it too, because it widens the trust you accepted.

Denying reads across all of `~` except the folder would break a lot of
tools, because node, git and npm all read config in `~`. I'd accept the
gap and say it plainly in "The idea". Your call.

### B. The switch's file rules bring in all of `recommended`, and the rules can't be seen

`withWritesPolicy` (`lib/runtime/builtinPolicies.ts:297`) starts by
copying in all of `recommendedAutoApprovePolicy`. So turning the switch on
also approves public web fetches, Wikipedia and more. It does this on top
of whatever policy the chat uses. Since #107, a chat can choose `minimal`,
and the switch would quietly widen that choice. Perry already offers
`with-writes` as a policy to start from, so the file rules are a policy
choice that already exists.

The policy editor (#85) shows exactly what is in the file. With rules
added at run time, the editor shows no rule for `std::exec`, which reads
as "asks", while commands run without a question.

Two options:

- **The sandbox rule is a normal saved rule (recommended).** Add
  `{ "*": [{ "match": { "sandboxed": "true", "origin": "std::safeBash" }, "action": "approve" }] }`
  to the built-in policies in Agency, and have Perry add it to the
  Default policy once. The switch then controls only the host. With the
  switch off, nothing raises `sandboxed: true`, so the rule does nothing.
  It also does nothing in `agency agent` until slice 3, so it is safe in
  the shared `policy.json`. The editor shows it, and a person can remove
  it from one policy. `withSandboxRules` goes away. The file rules stay
  with the chat's policy.
- **Keep `withSandboxRules`, but add only the wildcard rule and the write
  and edit rules scoped to the folder,** without `recommended`. Also show
  a line in the policy editor that says the setting approves sandboxed
  commands.

With either option, the switch's label should name its main effect,
for example "Run shell commands in a sandbox without asking". The
current label, "Auto-approve reads and writes in the current folder",
does not mention commands.

## Answered from the code ("Not checked yet")

- **Matching `sandboxed: true` with `"true"`:** works. `matchesField`
  turns a scalar into text with `String(value)` (`lib/runtime/policy.ts:264`).
- **Can other code set `origin`:** no. The compiler sets it from the
  module's path (`lib/runtime/origin.ts:1`). Every Safe Bash raise is in
  `stdlib/safeBash.agency`, so its origin is `std::safeBash`. An agent's
  own tool gets `./<path>`.
- **`bash` and `exec`:** they are in `stdlib/shell.agency`, so their
  origin is `std::shell`, not `std::safeBash`. Neither agent gives them to
  the model; only tests import them. Leave them out of slice 1. The rule
  then names only `std::safeBash`, and the slice is smaller.
- **Can a policy hide the sandbox rule:** none of the built-in policies I
  read has a catch-all rule for these effects that isn't `approve`. Perry's
  policy editor does write catch-alls, though. Adding an effect creates a
  rule with no `match` (`PolicyAddEffectSheet.swift:50`,
  `PolicyRuleRow.swift:84`). Someone who sets that rule to Ask stops the
  sandbox rule from ever applying to that effect. That is the "Ask" row of
  the spec's table working as designed, so no handler is needed. But the
  rule may have been written for `agency agent`, which has no sandbox.
  Option B's visible rule makes this easier to see.
- **Folderless chats:** a folderless chat's scratch folder is
  `<agent home>/perry-scratch/<id>/` (`src/engine/scratch.ts`). That is
  inside the agent home, which the spec makes unreadable. In Seatbelt the
  later rule wins, so the allow for the chat's folder must come after the
  deny for the agent home. The table's "its scratch folder" should also
  say which scratch folder it means: Agency's agent scratch or Perry's
  `perry-scratch/<id>`.

## Smaller points

- **Pass paths as parameters, not inside the profile text.** A folder
  name containing `"` breaks the profile, and could widen it. Use
  `sandbox-exec -D FOLDER=<path>` with `(param "FOLDER")`, as Codex does.
- **Use real paths.** Seatbelt matches real paths. `/tmp` is
  `/private/tmp`, `$TMPDIR` is under `/private/var/folders`, and a chat's
  folder may be a symlink. Build the `ShellSandbox` with `realpath`.
- **The numbers come from Linux eval tasks, not from Perry on a Mac.**
  They also don't show how many sandboxed commands will fail because they
  write outside the folder: `~/Library/Caches`, `~/.npm`, `~/.cache`,
  `swift`, `go`. Each such failure becomes a question again. Before slice
  2, run the profile over the test and build commands of Perry and
  agency-lang, so the payoff is measured on real work.
- **Moving a chat to another folder** (`POST /sessions/:id/folder`) raises
  the same question as "a switch flipped while a chat is open". `inFolder`
  builds the host from the folder, so the spec should say the host and
  sandbox are rebuilt for each leg.
- **Effort.** With a deny-default profile and the per-branch `sandboxed`
  field, slice 1 is closer to medium-large than medium. Dropping `bash`
  and `exec` takes some of that back.
