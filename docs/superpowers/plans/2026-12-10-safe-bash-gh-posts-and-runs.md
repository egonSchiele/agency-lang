# safeBash: GitHub posts, Actions runs, and `--jq` interpolation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

This is the written design a safeBash rule change needs before a pull request. It goes to the owner for a yes.

**Goal:** Fix three gaps that make a reviewing agent's `gh` lines ask `std::bash` or `std::exec` for the whole line.

1. **Posts.** `gh pr comment`, `gh pr review`, `gh issue comment` and `gh issue create` ask the typed effects the `std::github` tools already raise: `issueComment`, `prReview`, `prApprove` and `issueCreate`. Their `@always(owner, repo)` already lets a person approve posting to one repository from now on. Posting stays a question unless the person's policy says otherwise; `recommended` does not approve it.
2. **Actions runs.** `gh run view`, `gh run list`, and `gh api` GETs of a run, its jobs, and a check run's annotations ask new read effects in `GithubRead`, which `recommended` approves.
3. **`--jq` with string interpolation.** The code inside `\( … )` is checked the way the rest of the expression is, instead of refusing every interpolation.

**Why:** Perry trace `441vjEL0k_9FxIcWPhf8y` (a PR review, 2026-12-10) asked four `std::bash`/`std::exec` questions, each for a read-only `gh` line:

| Line | Plan outcome today |
|---|---|
| `gh api repos/O/R/pulls/233/files --paginate --jq '.[] \| "=== \(.filename) …"'` | broad: "a --jq expression with string interpolation has no rule" |
| `gh run view 48481955315 --repo O/R --log-failed` | narrow, but `std::exec`: no rule |
| `gh run view N --repo O/R --json jobs,status,conclusion && gh api repos/O/R/actions/runs/N/jobs --jq '…'` | broad: "gh does not take `--jq`" |
| `gh api repos/O/R/check-runs/148931454911/annotations` | broad: "gh api has a rule for repos/OWNER/REPO/pulls/N …" |

Posting matters because Perry's auto mode (Perry plan `2026-12-10-auto-mode.md`) counts posting as not safe. So a `gh pr comment` line would always ask about the whole `std::bash` line, with no way to say "always for this repository". A typed effect gives the person that choice.

**Architecture:**

- **Posts are rows in one table, `GH_POSTS`, with one function that applies any row, `ghPostRule`.** This is the same split the reads use (`GH_VERBS` rows, one `ghEffects` pipeline). Adding a post subcommand is a row in the table plus its raise arm, which every effect safeBash raises has (see "Questions" below). It is not a new rule function.
  - **A row says:** its `flags` (a `FlagSpec`), its `target` (`"pull"`, `"issues"` or `"none"`), and its `effect` and `event`. `gh pr review` instead has `modes`, a record from each mode flag to the effect and event it means; exactly one mode flag must be given. Its `fields` map payload fields to the flags they come from: `title ← --title` (required), `labels ← --label` (a list), `assignees ← --assignee` (a list). A row's `required` names the flags it can't go without: `gh issue create` requires `--title`, because without one gh opens an editor, as `gh pr create`'s rule requires it.
  - **`ghPostRule` does what every post shares, once:**
    - split the flags and read the target;
    - take exactly one of `--body`/`-b` and `--body-file`/`-F`; a body file also asks a `std::read` of it through `ghBodyFileRead`, with its resolved path in the payload, as for `pr create`;
    - take the repository from `--repo` or `origin` (`ghRepoFor`);
    - build the payload from the common fields plus the row's;
    - rebuild the command: long names, the body single-quoted, `--repo github.com/OWNER/REPO`.
  - **Unrecognized spellings ask `std::exec`, as today.** Like `gh pr create`, a post is matched before the `GH_VERBS` reads (`safeBash.agency`, about line 461). Any failure in `ghPostRule` falls back to `std::exec`, so a saved `std::exec` rule for `gh pr comment` keeps working.
  - `ghPrCreateRule` stays as it is. Moving it into the table is a possible later cleanup, not part of this change.
- **Mapping:**
  - `gh pr comment N` → `issueComment { owner, repo, number, body, bodyFile }`. A pull request's conversation comment is an issue comment in GitHub's API, and `ghIssueComment` posts to a pull request the same way.
  - `gh pr review N --comment` → `prReview { …, event: "COMMENT", body, bodyFile, comments: [] }`; `--request-changes` → `event: "REQUEST_CHANGES"`; `--approve` → `prApprove { owner, repo, number, body, bodyFile }`.
  - `gh issue comment N` → `issueComment`.
  - `gh issue create --title T` → `issueCreate { owner, repo, title, body, bodyFile, labels, assignees }`.
  - Left out, so asking `std::exec`: `--web`, `--editor`, `--edit-last`, `--delete-last`, `--template`, `--project`, `--milestone`, `--recover`, a `--body-file` starting with `~`, and `--body-file -`.
- **Approving pull requests from a shell line.** `gh pr review --approve` asks `prApprove`. Once a person saves "always approve `prApprove` on O/R", an agent can approve pull requests on that repository from a shell line with no question. The typed `ghPrApprove` tool already allows the same after the same rule, so nothing new is opened. But the owner is signing exactly this, so it is said here.
- **`bodyFile` is a new field on `issueComment`, `prReview`, `prApprove` and `issueCreate`,** as `prCreate` has one, so a question about a file-backed post names the file the text comes from. The typed tools send `""`. A rule that matches on other fields is unaffected.
- **A post from a file shows its text** (the review's option a). `github.agency:262` says write effects carry the text about to be posted, so the approver sees it. A body file's text is read when the question is built, and its first `BODY_PREVIEW_CHARS = 500` characters go in the question's message ("…, with this text from notes.md: …"). The body file's own `std::read` question is asked as today.
  - **What this still allows:** gh reads the file after the approval, so a file changed in between posts text the person didn't see. Say so in the doc.
  - **For the owner:** this preview is read by safeBash itself to build the question, and shown only to the person answering it, never to the model. It is the one read here that happens before its own question is answered. If that isn't acceptable, the fallback is option (c): the path only, as `prCreate` does today.
- **Run reads are new effects,** each `@always(owner, repo)`, added to `GithubRead` in `stdlib/effectSets.agency` (regenerate `effectSets.data.ts` with `make`):
  - `runGet { owner, repo, runId }`: `gh run view N` with `--json`/`--jq` (`GH_RUN_FIELDS`, from gh 2.88.1's `--help`), `--attempt`, `--exit-status`, `--verbose`; and `gh api …/actions/runs/N`.
  - `runLog { owner, repo, runId, failedOnly }`: `gh run view N --log` or `--log-failed`, with `--job ID` allowed **beside a run number**. `gh run view --job ID --log` with no run number is valid gh, but the payload needs a run, so that form asks `std::exec` as today.
  - `runJobs { owner, repo, runId, perPage, page }`: `gh api …/actions/runs/N/jobs`, paged as the other `gh api` routes are.
  - `runList { owner, repo, branch, workflow, status, limit }`: `gh run list` with `--branch`/`-b`, `--workflow`/`-w`, `--status`/`-s`, `--limit`/`-L`, `--json`/`--jq`.
  - `checkRunAnnotations { owner, repo, checkRunId, perPage, page }`: `gh api …/check-runs/N/annotations`.
  - `gh run view` and `gh run list` are `GH_VERBS` rows with a target of `"run"`, a positive integer, and arms in `ghPayloads` as every read has. The `run view` arm picks `runLog` when `--log` or `--log-failed` is given and `runGet` otherwise, as the `pr view` arm picks its reads from the flags.
  - Left out: `--web`, `gh run watch` (runs until the run ends), `gh run rerun`/`cancel`/`delete`/`download` (writes), `--user`, `--event`, `--commit`, `--created`.
- **No typed tools for runs in this change.** An effect doesn't need one (`effect std::github::x { … }` declares it). A `ghRunView` tool can come later and raise the same effect.
- **Every effect safeBash raises is listed and has a raise arm.** The four posts and five runs join `SafeBashEffects` (`safeBash.agency:6846`); without that, the capability check fails for every program that runs safeBash under `--check-capabilities`. Each also needs an arm in the raise `match` (about line 8025 onwards), with its message and payload, as `"std::github::prCreate" => { raise std::github::prCreate("Open a pull request on …", { … }) }` has. The arms name effects, as every read's arm does. The messages are what a person reads:
  - `issueComment`: "Comment on O/R#12" (with the preview, for a body file).
  - `prReview`: "Review O/R#12: comment" / "Review O/R#12: request changes".
  - `prApprove`: "Approve pull request O/R#12".
  - `issueCreate`: "Open an issue on O/R: <title>".
  - `runGet`: "Read Actions run N on O/R".
  - `runLog`: "Read the log of Actions run N on O/R" / "Read the failed steps' log of Actions run N on O/R".
  - `runJobs`: "Read the jobs of Actions run N on O/R".
  - `runList`: "List Actions runs on O/R".
  - `checkRunAnnotations`: "Read the annotations of check run N on O/R".
- **`--jq` interpolation:** `_jqProblem` (`lib/stdlib/jqCheck.ts`) stops refusing `\(`.
  - One new function, `interpolatedCode(expression): string[] | null`, returns the code of every `\( … )` at any depth (balanced parentheses, skipping nested strings), or null when one is unclosed.
  - It steps over a backslash and the character after it exactly as `withoutStrings` does, so `"\\(.a)"` (a literal backslash, then plain text) is not read as code, and `"\\\($ENV.X)"` (a literal backslash, then an interpolation) is.
  - `_jqProblem` runs its existing name check over the code outside strings plus each interpolation's code. The check is still written once, not a second copy for interpolations.
  - A format before a string, such as `@base64 "\(.a)"` or `@sh "\(.a)"`, passes if the name check already allows `@`-names outside strings, and fails as today otherwise. No format reads the environment.
  - The early check for `#` runs over the whole expression, so a `#` inside an interpolation still fails with no new code.

**Tech Stack:** Agency (`stdlib/safeBash.agency`, `stdlib/github.agency`, `stdlib/effectSets.agency`), TypeScript (`lib/stdlib/jqCheck.ts`, `lib/stdlib/safeBashGh.ts`), vitest and Agency tests.

**Review:** `2026-12-10-safe-bash-gh-posts-and-runs-review.md`, beside this file. Every finding is applied, with the reviewer's recommended option for each decision.

## Global Constraints

- All work is in `packages/agency-lang/` of `~/agency-lang`, in this worktree (branch `safe-bash-gh-posts`), never on `main`.
- A line any new rule can't describe plans exactly as today: `std::exec` for the post and run subcommands, `std::bash` with a reason for the rest.
- `recommended` approves the new read effects (through `GithubRead`) and none of the posts. The posts stay in `GithubReview` and `GithubIssueWrite`.
- No change to how existing reads plan. The safeBash fixtures that cover them must not change except where a test adds a case.
- Run Agency tests with `--check-capabilities`, as CI does.
- No `CHANGELOG.md` or version edit. The PR description says the release must be a minor bump: new effects and new payload fields.

## Out of scope

- `gh api` writes (`-X POST`, `-f`/`-F`): they stay broad. Perry's auto mode asks about them.
- Typed `std::github` tools for runs.

## Review Focus

1. **Every post is a question unless a rule says otherwise,** and `recommended` approves none. (Task 1 tests.)
2. **What the person approves is what gh is told to post.** With `--body`, the rebuilt command quotes the approved text exactly. With `--body-file`, the question shows the file's path and the start of its text, and gh reads that same resolved path; a change to the file after the approval is a known gap. (Task 1 tests, including quotes, `$( )` and newlines in the body.)
3. **Interpolation can't reach the environment,** with escaped backslashes and formats covered. (Task 3 tests.)
4. **No existing line changes its plan.** (The existing safeBash fixtures pass unchanged.)
5. **Every new effect is in `SafeBashEffects` and has a raise arm.** (The `--check-capabilities` run.)

---

### Task 1: Posts ask their typed effects

**Files:**
- Modify: `stdlib/github.agency` (`bodyFile` on four effects; the typed tools send `""`)
- Modify: `stdlib/safeBash.agency`:
  - `GH_POSTS`, `GhPost`, `ghPostRule` and `BODY_PREVIEW_CHARS` beside `ghPrCreateRule`;
  - one dispatch where `gh pr create` is matched: "a key in `GH_POSTS`";
  - the four effects in `SafeBashEffects`;
  - four raise arms with the messages above.
- Modify: `docs/dev/stdlib/safe-bash.md` ("gh": a "Posts" subsection after `gh pr create`, including the body-file preview and its gap, and the `prApprove` note)
- Test: the safeBash tests that cover `gh pr create` (search for `prCreate` under `tests/` and `lib/stdlib/*.test.ts`), with cases added beside them

- [ ] **Step 1: Tests first.** For each subcommand, in a checkout whose `origin` is `github.com/egonSchiele/agency-lang`:
  - `--body 'text'` plans the effect with the expected payload and the rebuilt command.
  - `--body-file notes.md` plans the effect plus a `std::read` of the resolved file. The question's message holds the file's first 500 characters.
  - These plan as today (`std::exec`, or broad for `-`): `--body` and `--body-file` together, neither, `--web`, `--editor`, `--body-file -`, and `gh issue create` with no `--title`.
  - A body holding `'`, `$(rm -rf ~)` and a newline is rebuilt so bash passes it unchanged.
  - `gh pr review --approve` plans `prApprove`; `--comment` and `--request-changes` plan `prReview` with the event; two of those flags together plan as today.
  - `--repo other/repo` puts that pair in the payload.
  - Under `recommended`, each post is still asked.
- [ ] **Step 2: Run** the new tests and see them fail.
- [ ] **Step 3: Implement** the four rows, `ghPostRule`, the four `SafeBashEffects` entries and the four raise arms, reusing `splitFlags`/`ghLongFlags`, `_ghParseTarget`, `ghBodyFileRead`, `ghRepoFor` and `flagValues`. Nothing in `ghPostRule` names a subcommand: whatever differs between posts is in the row, and each effect's words are in its raise arm.
- [ ] **Step 4: Run** the safeBash and github tests, the Agency tests with `--check-capabilities`, the typecheck, and the check that generated files are current: `bodyFile` may change a file or fixture that lists an effect's fields.
- [ ] **Step 5: Commit:** `safeBash: gh pr comment, pr review, issue comment and issue create ask their std::github effects`.

### Task 2: Actions runs are reads

**Files:**
- Modify: `stdlib/github.agency` (five `effect` declarations with `@always(owner, repo)` and a doc line each)
- Modify: `stdlib/effectSets.agency` (`GithubRead` gains them; its doc says "pull requests, issues, Actions runs, and their comments"); regenerate `lib/runtime/effectSets.data.ts`
- Modify: `stdlib/safeBash.agency` (`GH_RUN_FIELDS`, the `run view` and `run list` rows, the `"run"` target, the five effects in `SafeBashEffects`, and five raise arms with the messages above)
- Modify: `lib/stdlib/safeBashGh.ts` (the three `gh api` routes; the "has a rule for" message lists them)
- Modify: `docs/dev/stdlib/safe-bash.md` ("Which subcommands the rule owns", "gh api")
- Test: beside the existing `gh pr view` and `gh api` tests

- [ ] **Step 1: Tests first.**
  - Each of the four lines from the trace plans narrow, with the expected effect and payload.
  - The third line's `&&`: both halves plan, `runGet` and `runJobs`.
  - `gh run view N --log` gives `failedOnly: false`; `--log-failed` gives `true`.
  - `gh run view N --job 123 --log` plans `runLog`; `gh run view --job 123 --log`, with no run number, plans as today.
  - `gh run view N --verbose` plans `runGet`.
  - `gh run list --branch main --json status --jq '.[].status'` plans `runList`.
  - `gh run view N --web`, `gh run watch N` and `gh run rerun N` plan as today.
  - `gh api …/actions/runs/N/jobs?per_page=50&page=2` gives `perPage: 50, page: 2`.
  - `recommended` approves each new read.
- [ ] **Step 2: Implement.** Rebuilt commands follow the reads' form: `--repo github.com/OWNER/REPO`, and `gh api` with the host and method written out.
- [ ] **Step 3: Run** the tests, `make` (for the effect sets), the check that the generated files are current, and the Agency tests with `--check-capabilities`.
- [ ] **Step 4: Commit:** `safeBash: gh run view, gh run list, and gh api run, jobs and annotation reads`.

### Task 3: `--jq` interpolation is checked, not refused

**Files:**
- Modify: `lib/stdlib/jqCheck.ts` (`_jqProblem`, and `interpolatedCode`, which steps over backslashes as `withoutStrings` does)
- Test: `lib/stdlib/jqCheck.test.ts`

- [ ] **Step 1: Tests first.**
  - **Pass:** `"\(.filename)"`; the trace's `"=== \(.filename) (\(.status)) ===\n\(.patch // "(no patch)")\n"`; `"\("a" + .b)"` (a string inside an interpolation); and `"\\($ENV.X)"` (a literal backslash, then plain text).
  - **Fail, with the same reasons as the bare forms:** `"\($ENV.HOME)"`, `"\(env.X)"`, `"\(input_filename)"`, nested `"\("\($ENV.X)")"`, `"\\\($ENV.X)"` (a literal backslash, then an interpolation), and an unclosed `"\(.a"`.
  - **Formats:** `@base64 "\(.a)"` and `@sh "\(.a)"` pass if `@`-names outside strings already pass the name check, and fail as today if not. The test pins whichever it is.
  - A `#` inside an interpolation still fails.
- [ ] **Step 2: Implement.** Replace the blanket refusal with: collect every interpolation's code, recursively, and run the existing name check on each, along with the code outside strings.
- [ ] **Step 3: Run** `pnpm exec vitest run lib/stdlib/jqCheck.test.ts` and the `gh` safeBash tests that use `--jq`.
- [ ] **Step 4: Commit:** `safeBash: check the code in a --jq string interpolation instead of refusing it`.

### Task 4: PR

- [ ] **Step 1:** Run the safeBash and github test files, the jq tests, the Agency tests that touch them (with `--check-capabilities`), the generated-file check, and the typecheck. Then format and lint.
- [ ] **Step 2:** Push and open the PR. The description holds:
  - the trace table;
  - what each rule takes and leaves out;
  - the `bodyFile` field change and the body-file preview (with the read it makes before its question);
  - the `prApprove` note;
  - that the release must be a minor bump.

## Follow-ups (after release)

1. **Perry: bump agency-lang, and in the same PR:**
   - Check that the four trace lines and a `gh pr comment` plan as designed in a Perry chat.
   - For an effect it has no words for, Perry's card shows Agency's own message and every field (`approvalSummary.ts`), which is readable, so the nine new effects work at once. Adding words for them in `approvalWords.ts` can follow.
   - Confirm that a chat stopped at one of the four changed effects' approvals when the update lands still resumes: its waiting payload has no `bodyFile`, and nothing that runs after the approval reads it.
2. Typed `ghRunView` / `ghRunLog` tools, if an agent should use them without bash.

## Effort

Medium. Task 1 is the largest: the post table and its one function, four raise arms, and tests of how the body is quoted. Task 2 is table rows, routes, five effect declarations and five raise arms. Task 3 is small.
