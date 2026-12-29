# Reject an action if the approval prompt fails

A throwing prompt can let a protected action run without an answer. Reject at the shared decision point, not in each caller.

## Steps

- Small, high impact: exercise cliPolicyHandler with inputOverride throwing a fixed test error. Reproduce on the base first with a harmless event after the permission check. Assert a genuine rejection with a clear reason (not a handler crash), no event and no new approval in memory or on disk. Check a subsequent request still asks. Reuse policy-ask-about fixtures where useful, but exercise the actual handler. Keep ordinary approve, reject and typed answers covered without duplicating existing tests.
- Small, high impact: immediately after askUser in stdlib/policy.agency:askPerson, use isFailure before reading rule or action. Return reject with a short safe reason such as “Could not ask for approval”. Do not return the raw failure: it is not a handler verdict. Do not persist the error details. Confirm the checker accepts the guard with AskUserResult. Leave ordinary answers alone.
- Small, high impact: inspect recordAnswer under the lock, askAbout and the agent's approval handlers for similar failure checks. If an earlier step saves an approval before this guard, stop and report. Document rejection in docs/dev/agents/approval-policies.md. Rebuild with make, save focused test logs and compare with base.

## Decisions and risks

Keep prompt failure distinct from a user declining and from propagation. A raw failure returned by the handler can cause an invalid-verdict error. A thrown input override is the reported reproducer; closed stdin is not equivalent. Never test with a real destructive action. No language changes or broader policy refactor.

## Files, largest first

Focused tests/agency-js policy case, stdlib/policy.agency, docs/dev/agents/approval-policies.md.

## Added after the architecture and anti-pattern checks

- This worktree is 21 commits behind main. Merge main into the branch before anything else, and reproduce on that.
- `askPerson` prompts a second time: after the person picks "r", `input("What should the agent do instead? ...")` asks for guidance. That prompt can throw too. Add one case to the same test where the first answer is "r" and the second prompt throws. The result must still be a rejection, with nothing approved and nothing saved. Fix it with the same `isFailure` check if it is not.
- One new fixture folder under `tests/agency-js/`, holding every case. No second fixture, and no new helper for the failure check: `isFailure` is the existing one.
- The rejection reason is fixed text. It follows the wording of `nonInteractiveReject`, which is the other place this handler rejects because nobody could be asked.

## Changes from the plan review (2026-12-29-failed-prompt-approves-pr1-review.md)

These replace the steps above wherever they disagree. The review's table of six cases is the list of test cases.

- The guard in `askPerson` is not enough. After the person answers `ap` or `as`, `askUser` asks follow-up questions (the command, the folder). When one of those throws, `askPicksFor` returns an object holding the failure, `recordAnswer` saves a rule built from it, and the action is approved. So the checks go in four places, all in `stdlib/policy.agency`:
  - `askPicksFor`: return the failure when `askItems` or `askFolderOf` gave one.
  - `askUser`, inside the lock: return the failure after `interruptChoice` and after `askPicksFor`. Both come before `recordAnswer`, so nothing is saved.
  - `askPerson`: the guard this plan already had.
  - `askPerson`, the guidance prompt after "r": when `input` fails, return `reject(userRejection(""))`. The person did answer no, so this is an ordinary rejection, not "could not ask". Today the model is handed the raw failure as the reason.
- The earlier step "if an earlier step saves an approval before this guard, stop and report" is settled by the checks above. Do not stop for it.
- Do not make `askUser` return `{ action: "reject", reason: ... }` in place of a failure. For a raise that expects a value, `reason` is read as the person's typed answer and would approve.
- Rejection text when nobody could be asked: `"\"${intr.effect}\" was rejected automatically: the approval prompt failed, so no one was asked."`
- Tests, one new fixture folder:
  - first prompt throws: rejected with the exact text above, action did not run;
  - `ap` on `std::read`, folder question throws (use a `dir` at least two folders deep, or the folder question is skipped);
  - `ap` on `std::exec` with several `args`, command question throws;
  - `r`, guidance prompt throws: assert the exact reason, "The user rejected this call.";
  - one raise that expects a value, first prompt throws.
  In the two `ap` cases, call `flushPolicy()` and then assert the policy file holds no new rule, and make a second request and count prompts to show it still asks.
- Drop "keep ordinary approve, reject and typed answers covered" as new tests. Run the four existing fixtures instead: `cli-policy-handler`, `cli-policy-handler-reject-wording`, `cli-policy-handler-set`, `cli-policy-handler-value-later-round`.
- The worktree has no `node_modules` or `dist`. After merging main, install and run `make` before reproducing.
