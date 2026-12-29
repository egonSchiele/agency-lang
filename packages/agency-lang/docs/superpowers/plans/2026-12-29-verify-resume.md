# Verify a resumed write still needs its own permission

Recheck findings 1 and 2 from /root/resume-review.md against a7816f2c5. A draft approval must never authorize a different write. This is verification, not branch pause support.

## Steps

- Small, high impact: compare tests/agency-js/leftover-frame and guard-trip-after-pause with the original cases. Inspect Runner.whileLoop, saved-call matching and whyPauseCannotResume. Record which cases actually exercise host pause, not just a returned interrupt. A fixed-list for loop does not exercise the last iteration of while.
- Small, high impact: run focused existing tests and fill only uncovered cases with harmless probes. In a node, request host pause after draft 2 approval in a while loop whose counter has already reached its limit. Separately exercise a second ordinary interrupt there, including in a tool using a stub model. In a TypeScript loop, reject secret first, approve draft, then request host pause during draft. Verify the pause actually landed at the intended point, or document an intentional deferral or refusal and prove the protected call remains safe. Do not turn on experimental branch pauses.
- Small, high impact: compare uninterrupted and resumed handler decisions and in-memory writes. Round-trip checkpoints through JSON. Verify expected drafts exactly once on successful completion and no secret write, even on error. Save test outputs and cite evidence per case. An unexpected error or missing question is not a pass.

## Decisions and risks

Stop immediately and notify the lead on a skipped handler or unauthorized action. No runtime fixes without a reviewed follow-up. Prefer existing harnesses, synchronize on observed events rather than elapsed time and use no real writes or model requests. If coverage suffices, report only; otherwise propose only the missing regression cases. Do not publish a docs-only PR.

## Files

Existing tests/agency-js/leftover-frame or guard-trip-after-pause fixtures if coverage is missing; otherwise no tracked changes.

## Added after the architecture and anti-pattern checks

- `/root/resume-review.md` is not on this machine. The cases written out in the steps above are the whole specification. Do not go looking for the file.
- This worktree is 28 commits behind main and does not have `tests/agency-js/leftover-frame` or `guard-trip-after-pause`. Do the work in a new worktree made from main, at `packages/agency-lang/.worktrees/verify-resume`, on a branch named `verify-resume`. Copy this plan into it.
- "Notify the lead" means: stop, change nothing else, and give the finding in the final report.
- New cases go into the two existing fixture folders, as new nodes in `agent.agency` and new entries in `test.js`. No new fixture folder unless a case cannot share the existing harness.
- The result is one of two things. If cases were added, a tests-only PR based on main, with the evidence for each case in its description. If existing coverage was enough, no PR, and the evidence for each case in the final report.

## Changes from the plan review (2026-12-29-verify-resume-review.md)

These replace the steps above wherever they disagree.

- The review found no runtime bug and found that coverage is missing, so the result is one tests-only PR. Skip the first step (comparing fixtures); the review's table is the answer. Only (b) in a node is covered today, by `tests/agency/substeps/loop-round-reentered.agency`.
- Cases (a) and (c) go in `tests/agency-js/host-pause`, which already resumes host pauses and interrupts through JSON. Use its `requestPause()` to land the pause. Do not copy the `setTimeout` approach of the `pause-signal-*` tests. Add the function and the three nodes the review names in its section 2: `pauseInLastRound`, `pauseInHelperLoop`, `pauseInHelperSteps`.
- Case (c) has two forms. With a plain TypeScript loop the pause cannot land during "draft", because the rejected "secret" call finished in the same step. It lands on the next statement, so the node needs a statement after the helper call. With `agency.withResumableScope` the pause does land during "draft". Test both.
- The tool half of (b) goes in `tests/agency-js/leftover-frame`: a function like `saveDrafts` with a `while`, given to `llm()`. The stub model there needs `modelCalls` reset per case and the tool name taken from the request.
- Every new case compares the full ordered list of events, written by hand before the first run. The bug would show as a missing "asked secret" and a draft written twice, not as a secret write.
- Show that each new case can fail: make the two temporary edits to `lib/runtime/runner.ts` the review describes in finding 5, rebuild once, confirm the cases fail, and undo the edits before committing. Do both edits in one rebuild.
- A new worktree has no build. Install dependencies and run `make` before the first test.
- Delete from scope: "Do not turn on experimental branch pauses" (no such setting exists) and the "report only, no PR" outcome.
