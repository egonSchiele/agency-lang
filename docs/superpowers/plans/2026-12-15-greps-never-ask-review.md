# Review: greps never ask a person

Reviews `2026-12-15-greps-never-ask.md`, on 2026-12-15, against this
worktree's code (`a35d6cea8`, v0.56.4) and the Perry logs of 13 to 15
December on this machine.

## Verdict

Build Part 2 and Part 3. Rework Part 1 before building it.

- **Part 2** (run the common forms) is the part that removes questions
  without refusing anything. It is sound as written.
- **Part 3** (keep a real grep to the file limits) closes issue #1647.
  It has four gaps to state or close (findings 6 to 9).
- **Part 1** (refuse a grep that would ask) decides "a person will be
  asked" from inside Safe Bash, which cannot know it (finding 1). It
  also turns 54 of the 119 forms into refusals with no measure of how
  often those forms are written (finding 10).

## What I checked and found correct

- The appendix holds 33 + 32 + 54 = 119 lines, with no line in two
  lists.
- `judgeGate` does what the plan says: it reads `runPolicy()` and
  `currentPolicy()` and stays out when either decides
  (`stdlib/safeBash.agency`, line 8051).
- `std::policy` imports `exists` from `std::shell` and uses it once
  (line 467), and `std::shell` does not import `std::policy` today. The
  cycle the plan avoids is real.
- `checkPolicy` and `checkPolicyExplicit` both exist in
  `lib/runtime/policy.ts`.
- The file-limits check in `approvedPlan` runs before the leave
  question, the judge and every raise, so the place chosen for
  `searchRefusal` is right.
- In the logs, 103 of 239 planned shell lines hold a grep. None holds
  `rg`, `ag` or `ack`, so refusing those costs nothing today.

## Findings

### 1. Important: Safe Bash cannot tell who will answer

`asksPerson` reads two policies. Anything else that answers a question
is invisible to it, and the plan covers only one such case ("there is no
policy: unknown, so leave the line alone").

Two cases it misses, both with a policy present:

- **A program's own handler approves the grep.** A `handle` block
  around a subagent that approves file tools inside one folder is a
  normal pattern (Perry's `artifactAgent.agency` has one). When the
  run's policy has no rule for that folder, the table says "asks a
  person", and the grep is refused before the handler is reached. It ran
  before.
- **Something answers after the run pauses.** Perry's auto mode asks a
  small model about every question no rule decides, and approves the
  ones it is sure of. In the Perry findings of 14 December, auto mode
  approved 6 questions, and 3 of them were grep lines (scores 0.93 to
  0.96). Under this plan those are refused first, and the model that
  would have approved them is never asked.

The plan's own reasoning for the no-policy row applies to both:
"Safe Bash cannot see that handler, so refusing there would break
programs that approve greps today."

Two ways to go:

- **Keep the design and say so.** Add both cases to "What will still be
  true afterwards", and add a test: a policy with no rule for the
  folder, under a handler that approves `std::grep`. State what it is
  expected to do.
- **Decide where the answer is known.** The runtime already records, for
  every interrupt, whether a handler approved it or it went on unanswered
  (the log's `interruptResolved` has the outcomes `approved`,
  `propagated` and `passed`). A question could carry the text to fail
  with when nobody answers it, and the runtime would fail it at that
  point instead of pausing. Safe Bash would attach the message and guess
  nothing. It would work for every command, not only greps, and a
  host's own judge could still run first. I have not read the
  resolution code, so this is a direction, not a design.

### 2. Important: a rejected broad question already explains itself

`approvedPlan` already adds `broadExplanation(...)` and `toolHint(...)`
to a broad question that is rejected (the `_addLine(raised, ...)` at the
end of the function). So any host that rejects what nobody answers
already gives the model the reason: `perry -p` does this today, and
Perry has a plan to do it in the app
(`/Users/adityabhargava/perry/.worktrees/keep-working/docs/superpowers/plans/2026-12-15-keep-working.md`).

That leaves two things Part 1 adds: refusing when a person is there to
ask, and the grep wording. The wording is good and should not live only
in the new path. Put "write it as a plain search: …" in the text a
rejected grep line gets too, from one function, so both paths say the
same thing.

### 3. Important: an Ask rule gets the wrong message, and the wrong outcome for some people

- **The message.** A grep that an Ask rule covers is refused with "your
  approval policy does not cover `<folder>`… tell the user which folder
  you need so they can add it to the policy". The policy does cover it,
  with a rule that says ask. Adding the folder changes nothing, because
  the Ask rule still matches. Perry has exactly this: an Ask rule for
  any `std::grep` started at `~/.agency-agent`, written because of
  issue #1647. It needs its own message.
- **The outcome.** Someone who wrote "ask me" is now never asked about
  greps, in every Agency program with a policy, including a terminal
  session with a person at it. The plan lists this as point 3 of "still
  true". It is a change to what an Ask rule means, so it belongs in the
  PR's first paragraph and the changelog, not only in a list of
  leftovers.

### 4. Medium: "holds a grep" matches arguments, not commands

"Any unquoted word whose last path segment is `grep`, `egrep`, `fgrep`,
`zgrep`, `rg`, `ag` or `ack`" matches `cd ag`, `mkdir ack`,
`git checkout rg`, `man grep`, `which rg` and `brew install ack`. With
the first row of the table (a `std::bash` question on a line that holds
a grep is refused), an unrelated broad line is refused with advice about
writing a search.

Match the command word, and the word a wrapper runs (`xargs`,
`find -exec`, `env`, `timeout`, `command`, `git grep`). Add those six
lines to the tests as "not a grep".

### 5. Medium: a line that does other work is refused whole

The `std::write` and `std::read` row refuses only when "every command in
the line is part of a search". The `std::bash` row has no such
condition. So `for f in a b; do cp $f out/; done; grep -c foo out/a` is
refused, with a message that tells the model to write a plain search,
and the copy is lost from the advice.

Give the `std::bash` row the same condition when the line parses. When
it does not parse, the message cannot claim the line is a search: use
the judge's wording there ("write simpler commands that do the same
thing").

### 6. Medium: Part 3 says nothing about the allow lists

`FileLimits` has `allowedDirs` and `allowedFiles` as well as the two
disallow lists. With `allowedFiles: ["src/a.ts"]`, every other name
under a searched folder is refused, and "an exclude for each one" is
thousands of excludes on one command line. Say what happens, and test
it. Stopping the line is a fine answer.

### 7. Medium: an allowed file with a refused file's name is silently skipped

grep's excludes match names, not paths. With `config/secret.json`
refused, `--exclude=secret.json` also skips `docs/secret.json`, and the
model sees no match and believes it. The replaced plan listed this under
"Known gaps that remain". This plan's six points do not. Put it back, or
stop the line when the walk finds an allowed entry with a refused name,
which the walk can see.

### 8. Medium: `git grep` on a commit or the index is not covered by a walk of the disk

Part 2 adds `--cached`, and `git grep foo HEAD -- lib` is in the "already
run" list. Both can show a file that is in the commit or the index and
not on disk, so the walk never finds its name. The replaced plan listed
the commit case as a known gap. This plan drops it and widens it.

For `git grep` the walk may not be needed at all. Git's pathspecs take
path globs, so the limit entries could be written as exclude pathspecs
directly (`:(exclude,glob,icase)**/secret.json`). That would cover
commits, the index, letter case and the gap in time (point 6 of "still
true"). I have not checked that the limits' glob syntax and git's agree
on every form.

### 9. Medium: the walk's cost is measured on the wrong folders

The 118 ms is from folders searched in the logs. Part 2 newly hands a
grep of a skip-listed folder (`dist`, and by the same rule
`node_modules`) to real grep, with that name left out of the excludes.
The replaced plan measured 7 seconds on 587,000 entries. The walk does
not count toward the line's timeout, and both `agency agent` and Perry
always bind limits, so every such grep pays it. Measure a walk rooted at
a large `node_modules`, and decide on a cap.

### 10. Medium: measure the refusals before building, not after

- The 119 lines are forms someone thought of, one of each. 54 refused
  says nothing about how often a refused form is written.
- The logs can say. 50 logged lines with a grep got the broad question,
  and Part 2 fixes the 20 with an unquoted `--include`. The plan does
  not say what the other 30 are, and those become refusals.
- Task 4, Step 2 replays them at the end and reports the split, with no
  number that would count as a failure.

Do the replay first. The plan then states the expected split, and the
commonest refused forms can be moved to Part 2 while it is cheap. Two
that look cheap from the appendix: `| cut -d: -f1`, a filter with no
side effect, like the `tr` the plan already allows; and `-R`, which
could run as `-r`.

### 11. Minor

- **Task 1, Step 8 commits a failing test.** Say so in the commit
  message, or mark the Part 2 lines as expected to fail until Task 2.
- **`judgeGate` changes in one case.** With `cliPolicyHandler` approving
  and the run's policy holding an Ask rule, the judge is skipped today
  and would run under `asksPerson`. That is more correct. Name it in the
  PR, since "the tests must pass unchanged" may not cover it.
- **Perry's follow-up is missing.** Part 3 is what lets Perry drop its
  Ask rule for greps at `~/.agency-agent`. Until Perry does, Part 1
  turns that rule into the refusal in finding 3. The release note should
  tell Perry to drop the rule in the same change as the version bump.
