# Show what the sandbox refused, and let git commit in a worktree

## Problem and solution

I reproduced both failures from a Perry chat with the real sandbox, in a throwaway repo:

```text
$ git worktree add -b x .worktrees/x; ls
exit 0
stderr: fatal: could not create leading directories of '.git/worktrees/x': Operation not permitted
```

The line exits 0 because `ls` worked, and Safe Bash drops stderr when a line exits 0. The agent was told nothing, and carried on as if the worktree existed. The `git commit` failed the same way.

There are two fixes: show the refusal, and stop refusing the commit.

## Outline

- **1. Show a refusal when the line exits 0** (effort: small, impact: high)
- **2. Let git work in a worktree, and close a gap I found there** (effort: medium, impact: high)
- **3. Tests and docs** (effort: medium, impact: must)

## Step 1: show the refusal

In `lib/host/sandboxNotes.ts`:

```ts
/** How the line about a blocked site starts. `blockedSitesNote` uses it too. */
const SITE_BLOCKED = "The sandbox blocked";

/** What stderr holds when the sandbox refused something, in lower case. */
const REFUSALS = ["operation not permitted", SITE_BLOCKED.toLowerCase()];

/** The note for a line that exited 0 though the sandbox refused part of it, or "". */
export function hiddenRefusalNote(stderr: string): string {
  const printed = stderr.toLowerCase();
  if (!REFUSALS.some((refusal) => printed.includes(refusal))) {
    return "";
  }
  return (
    "This line exited 0, but the sandbox refused part of it (see above). " +
    "If that part matters, run only that part again, with outsideSandbox set to the reason. " +
    "It may have been partly done."
  );
}
```

It doesn't use `RERUN.safeBash`, which says to run the whole command again. The other parts of this line worked, and would run twice. The refused part may be half done too: the refused `git worktree add -b` had already made its branch.

In `stdlib/safeBash.agency`, `runBash` and `stepsResult` each end with the same steps: a note and a failure for a non-zero exit, or stdout for a zero one. Both now call one function, so what a finished line returns is decided in one place:

```ts
/** What a line that ran to its end returns. */
def finishedResult(ran: FinishedLine): Result<string> {
  if (ran.exitCode != 0) {
    const note = exitNote(ran.verbs, ran.exitCode, ran.stderr, ran.sandboxed)
    return exitFailure(ran.exitCode, ran.stdout, ran.stderr, ran.label, note)
  }
  const refusal = if (ran.sandboxed) then _hiddenRefusalNote(ran.stderr) else ""
  if (refusal == "") {
    return success(keepOutput(ran.stdout, 0, ran.label))
  }
  return success(joinedOutput(ran.stdout, ran.stderr, ran.label, [refusal]))
}
```

`joinedOutput` is today's `failedOutput` with a new name, since it now serves a line that worked as well. It has four uses, and all change. So does the comment on `runBash` that says "Successful stderr is omitted". The result is still a success, because the line did exit 0.

The agent would then have seen:

```text
fatal: could not create leading directories of '.git/worktrees/x': Operation not permitted
This line exited 0, but the sandbox refused part of it (see above). If that part matters, run only that part again, with outsideSandbox set to the reason. It may have been partly done.
```

**A `git worktree add` mixed with other commands is refused before it runs.** Safe Bash already knows that it can't work in the sandbox, and that such a line won't leave by itself. So nothing on the line runs, no branch is left behind, and the model is told what to do:

```text
Nothing ran. git worktree add can't work in the sandbox, and this line has other commands, which stay in it. Run git worktree add in a call of its own: it leaves the sandbox by itself.
```

This works only on a line Safe Bash can read. It can't read one with braces in it, such as `ls {a,b}.md`, so there the note above is what helps.

## Step 2: git in a worktree

**Why the commit failed.** When a chat is open in the main checkout, all of `.git/worktrees` is read-only (`worktreePaths` in `shellSandbox.ts`). Git keeps each worktree's index there, so `git add` and `git commit` fail in every worktree. Agents work in worktrees all the time, and each commit has to leave the sandbox and be judged.

**The gap.** When a chat is open inside a worktree, its own folder in `.git/worktrees` is writable except for two files. Those files say where git reads its settings, and settings can name programs for git to run. A sandboxed command can't edit the files, but it can move the whole folder away and put its own there. I tried this, and the swap worked. The review went further: `git status` run later outside the sandbox **ran the planted command**. This is a real way out today.

There is a second way out. A worktree keeps its submodules' git folders in `.git/worktrees/<name>/modules/`, each with its own `config` and `hooks`. Those are writable today from a chat inside the worktree, and a command planted there ran outside the sandbox too.

**Two patterns fix all of it.** A worktree's folder can't be created, moved or deleted. What is inside it can be written, except those two files and its submodules' folders. In `GIT_CODE_PATTERNS` (`seatbelt.ts`), add:

```ts
String.raw`/\.git/worktrees(/[^/]+)?$`,
String.raw`/\.git/worktrees/[^/]+/modules(/|$)`,
```

The cost of the second one: a commit in a worktree's submodule has to leave the sandbox. That is already so for a submodule of the main checkout.

The patterns match by name, so they cover every repo whose git folder is named `.git`, however many worktrees it has. A git folder with another name, such as `repo.git`, keeps today's rule by path: the other worktrees' folders are protected whole. In `shellSandbox.ts`:

```ts
function otherWorktrees(commonDir: string, gitDir: string): string[] {
  if (path.basename(commonDir) === ".git") {
    return []; // GIT_CODE_PATTERNS covers them by name
  }
  // today's code
}

// in gitFacts
// protected: gitCodePaths(commonDir), gitCodePaths(gitDir), otherWorktrees(...), and the hooks folder
// pinned:    commonDir, commonDir/worktrees, gitDir, ...
```

`gitCodePaths` is today's list of what decides what git runs in a git folder: hooks, config, commondir, config.worktree and modules. Using it for the chat's own worktree folder too means there is one list. Pinning that folder stops the swap whatever the git folder is called.

An earlier version of this plan listed every worktree by path, to save the check on the name. I measured it on Perry's 86 worktrees: each sandboxed command took 617 ms to start, against 19 ms today. So the paths are listed only where the patterns can't help.

`gitFactsFromDisk` still protects all of `.git/worktrees`. It runs only when git gives no answer, so it stays strict.

I tested the pattern with the real sandbox, from the main checkout and from inside a worktree. `add`, `commit`, `checkout -b`, `stash` and `rebase` all worked. Moving a worktree's folder and planting a new one were both refused. Pinning by path also worked, from the main checkout. I didn't try a git folder with another name.

`git worktree add` still can't work in the sandbox, because it creates a file named `.git`. A line with only that command already leaves by itself.

## Does this put an approval card in front of you?

It should mean fewer. Commits in a worktree stay in the sandbox, where the sandbox rule approves them. Step 1 may lead an agent to rerun a command outside, which is judged as it is now. Until now that agent didn't know it had failed.

## Decisions

- **Only refusals are shown, not all of stderr.** Many commands that work print progress and warnings there, and every line would cost context. So `ls /nope; echo done` still hides its error. Showing all stderr is the alternative if you'd rather have that.
- **The line stays a success.** Many programs are refused something small and carry on.
- **`git worktree add; ls; grep …` still doesn't leave by itself.** The other commands would leave with it, unasked. It is refused instead, before anything runs.
- **Both steps go in one PR and one release.**

## Risks

- A program that is often refused something harmless will add a few lines to its output each time.
- A refusal hidden by `2>/dev/null` stays hidden.
- `safeBash` is one of the standard library's main tools. Its result changes only for a program that turns the sandbox on, and only when something was refused. Such a program would find the extra lines in the text it gets back.
- From the main checkout, a sandboxed command could now damage another worktree. In my test, `rm -rf .git/worktrees/x` deleted its HEAD and index, which is refused today. Files and commits stay, but what was staged is lost and the worktree has to be made again. A sandboxed command can already delete every branch, so I think this is acceptable.
- `git worktree remove` and `prune` still fail in the sandbox, and now fail for a chat's own worktree too.

## Tests

- `sandboxNotes.test.ts`: the note appears for both kinds of refusal, and not for a plain warning.
- `tests/agency-js/safe-bash-sandboxed`: a command that exits 0 with a refusal, and a mixed `git worktree add` line, each with and without a sandbox.
- `seatbelt.test.ts`: the profile's text holds both new patterns. This is the only check of step 2's rule that CI runs, because agency-lang's CI is on Linux.
- `seatbelt.mac.test.ts`, with the real sandbox. CI skips this file, so it is run by hand on a Mac, and the result goes in the PR's description:
  - From the main checkout, a commit in a worktree works.
  - Moving a worktree's folder fails, from the main checkout and from inside the worktree.
  - Writing a worktree's submodule config fails, from both.
- `shellSandbox.test.ts`: two tests expect whole folders to be protected, and change to the new lists.

A test that `commondir` can't be written is already there.

## Files, largest change first

- `lib/host/node/seatbelt.mac.test.ts`
- `lib/host/node/shellSandbox.ts` and its test
- `stdlib/safeBash.agency`
- `lib/host/sandboxNotes.ts` and its test
- `tests/agency-js/safe-bash-sandboxed/`
- `lib/host/node/seatbelt.ts` and `seatbelt.test.ts`
- `lib/stdlib/shell.ts`
- `docs/dev/stdlib/safe-bash.md`, `docs/dev/runtime/host.md`

## Getting it into Perry

PR #474 moves Perry to 0.60.1. After that, this arrives with the next agency-lang release, as a version change and a few lines in `docs/dev/sandbox.md`.
