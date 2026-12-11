# Review: safeBash GitHub posts, Actions runs and `--jq` interpolation

Plan: `/Users/adityabhargava/agency-lang/packages/agency-lang/.worktrees/safe-bash-gh-posts/docs/superpowers/plans/2026-12-10-safe-bash-gh-posts-and-runs.md`
Reviewed 2026-12-10 against the worktree at `b34ca5cb8`.

## Verdict

The design follows the patterns already in `safeBash.agency` and I'd approve it with the additions below. One omission will fail the build (finding 1). One is a decision for you (finding 2).

## What I checked and found true

- `GH_VERBS`, `ghEffects`, `ghPayloads`, `ghLongFlags`, `splitFlags`, `flagValues`, `ghRepoFor`, `ghBodyFileRead`, `_ghParseTarget` and `ghPrCreateRule` all exist with the roles the plan gives them.
- `gh pr create` is matched before the reads and falls back to `std::exec` (`safeBash.agency:461`). Posts can follow the same path.
- `issueComment`, `prReview`, `prApprove` and `issueCreate` exist, each `@always(owner, repo)`, with the fields the plan lists. None has `bodyFile` today. `prCreate` does.
- `GithubRead` holds only reads. The posts are in `GithubReview` and `GithubIssueWrite`.
- `_jqProblem` refuses any `\(` today (`jqCheck.ts:170`), and `gh api`'s route table covers only `pulls` and `issues`.

## Findings

### 1. Two places the plan doesn't list, and both are required

- **`SafeBashEffects`** (`safeBash.agency:6846`) lists every effect safeBash can raise. The four post effects and the five run effects must be added. Without them the capability check fails, and so does every program that runs safeBash under `--check-capabilities`.
- **The `raise` arms** (around `safeBash.agency:8100`). Each effect safeBash raises has its own arm, with the question's words and its payload: see `"std::github::prCreate" => { raise std::github::prCreate("Open a pull request on …", { … }) }`. Nine new arms are needed, each with its message. The messages are what the person reads, so the plan should give them, for example "Comment on O/R#12", "Approve O/R#12", "Read the log of run N on O/R".

Add both to the Files lists of Tasks 1 and 2. This also changes the effort: it is nine arms plus the table, not only the table.

The plan says "nothing in `ghPostRule` names a subcommand". That holds, but the raise arms do name effects, as they do for every read. That is the existing pattern. Just don't let the plan's wording suggest a post is one row and nothing else.

### 2. Decision: a post from a file is approved without seeing its text

`github.agency:262` says: "Write effects carry the text about to be posted, so the approver sees it." With `--body-file`, the question carries a path and `body: ""`. `gh` reads the file after the approval, so the person approves text they have not seen, and the file can change in between. `prCreate` already works this way, so the plan is consistent with what is there.

For a pull request's description that is a small risk. For a review or a comment it is the whole content. Options:
- **(a, recommended)** Keep the plan's behaviour, and put a short preview of the file in the question's message or payload (first 500 characters, read when the question is built). The person sees what will be posted. A change after approval is still possible. Document that.
- (b) Read the file when the question is built and post that text as `--body`. What is approved is what is posted. But it differs from `pr create`, and a very long body goes on the command line.
- (c) As planned: path only.

Whichever you pick, Review Focus 2 ("the body the person approves is the body that is posted") is not true for body files under (a) or (c). Reword it.

### 3. `gh pr review --approve` deserves its own line in the design

It maps to `prApprove`, and a person can save "always approve `prApprove` on O/R". After that an agent can approve pull requests on that repository from a shell line with no question. That is already possible through the typed tool, so nothing new is opened. The design should say it plainly, since this document is the one the owner signs.

### 4. `gh run view --job`

`gh run view --job ID --log` is valid with no run number. `runLog`'s payload has only `runId`. Say what happens: I'd let the no-run-number form fall to `std::exec`, and keep `--job` allowed only beside a run number. Add a test for each.

### 5. `--jq` interpolation: two more cases to test

The approach (collect each interpolation's code, run the one existing name check on all of it) is right, and keeps the check written once. Add:
- **A format string**, `@base64 "\(.a)"` and `@sh "\(.a)"`. The `@name` is outside the string and the interpolation inside it. Decide whether formats pass. `@sh` only quotes; none reads the environment. I'd pass them if the name check already allows `@`-names outside strings, and refuse them otherwise, as today.
- **An escaped backslash before a parenthesis**, `"\\(.a)"`. That is a literal backslash followed by plain text, not an interpolation. `withoutStrings` skips the character after every backslash, so the new function must step the same way, or it will read plain text as code, or worse, miss real code after `\\\(`. Test `"\\\($ENV.X)"` (must fail) and `"\\($ENV.X)"` (plain text, may pass).

The early check for `#` runs over the whole expression, so "`#` inside an interpolation still fails" holds with no new code.

### 6. Check the generated effect sets in the right task

Task 1 adds no effect and no set member, so it needs no `make`. But it does add `bodyFile` to four effects. If any generated file or fixture snapshots an effect's fields, Task 1 changes it. Run the generated-file check at the end of Task 1 as well as Task 2.

### 7. Perry is affected before its follow-ups

Two things happen in Perry the moment it bumps to this release, before the "friendly card words" follow-up:
- The new effects have no entry in Perry's `approvalWords.ts`. Check what the card shows for an unknown `std::github::…` effect. If it is a raw payload dump, do the words in the same bump, not later.
- A chat stopped at one of the four changed effects' approvals when the update lands. The new field should be harmless. Confirm it.

Also for the auto mode plan: once this lands, the four trace lines are typed reads that `recommended` approves, so they never reach auto mode. That is the better fix for them. Auto mode's hand check needs a different example.

### 8. Small

- The outcome table says the second trace line is "narrow, but `std::exec`: no rule". Task 2's first test ("each of the four lines plans narrow, with the expected effect") covers it. Good. Add the third line's `&&` case explicitly: both halves must plan, `runGet` and `runJobs`.
- `--verbose` on `gh run view` is "fine, but not needed". If it is fine, allow it. Agents add flags like this, and each one left out is a question later.
- `gh issue create` without `--title` opens an editor. The row should require `--title` as `pr create` does. The mapping line implies it. Say it.
- The release note "must be a minor bump" is right: new effects, new payload fields.

## Fit with the other two plans

This plan removes most of what prompted auto mode (four of the trace's six questions). The trust-reads plan removes a fifth. I'd land these two first and then see how many questions are left before building auto mode.
