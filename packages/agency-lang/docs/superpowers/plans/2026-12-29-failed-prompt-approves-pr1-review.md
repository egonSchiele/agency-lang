# Review: reject an action if the approval prompt fails (PR 1)

**The plan does not reach its goal yet.** The guard in `askPerson` fixes the case where the first prompt throws. It does not fix the case where a follow-up prompt throws, the folder or command question after "always approve". There the action still runs, and a rule is saved to disk. The fix is a few more checks in the same file, so the approach stands.

I checked this by running a small program against a scratch copy of main's build, first unchanged and then with fixes applied. No repo file was changed. Line numbers are for `stdlib/policy.agency` on main (a7816f2c5) unless another file is named.

| Answers, then the prompt throws | Main | Plan's guard only | Guard plus finding 1 |
| --- | --- | --- | --- |
| none (first prompt) | action runs | rejected | rejected |
| `ap` on `std::read`, folder question throws | runs, rule saved | **runs, rule saved** | rejected, nothing saved |
| `as` on `std::read`, folder question throws | runs, 6 rules saved | **runs, 6 rules saved** | rejected, nothing saved |
| `ap` on `std::exec`, command question throws | runs, no rule | **runs, no rule** | rejected, nothing saved |
| `ap`, `1` on `std::exec`, folder question throws | runs, rule saved | **runs, rule saved** | rejected, nothing saved |
| `r`, guidance prompt throws | rejected, raw failure as the reason | the same | rejected, clean reason (with finding 3) |

## Findings

**1. Must fix: a follow-up prompt that throws still approves, and saves a rule.**

- `askUser` asks up to three questions: the menu (1288), then the command and the folder (1297, through `askItems` at 1165 and `askFolder` at 1137).
- When the folder question throws, `askFolder` returns a failure. `askPicksFor` only checks for null (1203, 1210), so it returns `{ items, folder: <failure> }` (1213). That object is not itself a failure.
- `recordAnswer` (1306) then saves a rule built from it. The saved file held `"dir": "{\\[object Object\\],\\[object Object\\]/**}"`.
- `askUser` returns `action: "approve-always-here"`, which is a normal answer, so `isFailure(answer)` in `askPerson` is false and 1557 approves.

This is the plan's own "If an earlier step saves an approval before this guard, stop and report". It should be settled in the plan now. These checks fixed every row above and pass the type checker:

- In `askPicksFor`: after `askItems`, `if (isFailure(items)) { return items }`. After `askFolderOf`, the same for `folder`.
- In the lock block of `askUser`: `if (isFailure(choice)) { return choice }` after `interruptChoice`, and `if (isFailure(picks)) { return picks }` after `askPicksFor`. Both come before `recordAnswer`.
- In `askPerson`: the guard the plan already has.

**2. Must fix: the tests do not cover finding 1.** Add a case that answers `ap` and then throws at the folder question. Use `std::read` with a `dir` at least two folders deep, or the folder question is skipped because there is only one choice (see the comment in `tests/agency-js/cli-policy-handler/test.js`). Add one for the command question too: `std::exec` with several `args`, answer `ap`, then throw. It goes through a separate check.

**3. Should fix: the guidance prompt case, as written, will pass and leave a bad result.** The plan says to fix it only if the result is not a rejection. It already is one on main. But `userRejection(reason)` (1577) is skipped when `reason` is a failure, so `reject` gets the raw failure. The model then reads `{"__type":"resultType","success":false,"error":"terminal went away",...}`, which breaks the plan's rule against passing on error details.

- Check `isFailure(reason)` and return `reject(userRejection(""))`, which reads "The user rejected this call."
- Do not use the "could not ask" text here. The person did answer, and the answer was no.
- The test must assert the exact reason. "Is a rejection" passes on main.

**4. Should fix: some planned assertions cannot fail in the case they are listed under.**

- "No new approval in memory or on disk" already holds on main when the first prompt throws. It can only fail in the `ap` cases, so assert it there.
- A rule reaches the disk at the next interrupt or at `flushPolicy()`, not at once. Call `flushPolicy()` before reading the file, or the disk check passes for the wrong reason.
- "The next request still asks" is worth keeping in the `ap` case. Count the prompts, so that a saved rule answering the second request fails the test.

**5. Should fix: drop "keep ordinary approve, reject and typed answers covered".** Existing tests do this: `cli-policy-handler` (aa, ap, a), `cli-policy-handler-reject-wording` (r, typed text, rr), `cli-policy-handler-set` (as, back) and `cli-policy-handler-value-later-round`. Run those four and add nothing. An `askAbout` case is not needed either, because it ends in the same `askPerson` (1519).

**6. Should fix: choose the rejection text.** The plan gives "Could not ask for approval" and also says to follow `nonInteractiveReject` (1525), which names the effect. Suggested: `"\"${intr.effect}\" was rejected automatically: the approval prompt failed, so no one was asked."`

**7. Note: do not make `askUser` return `{ action: "reject", reason: "..." }` instead of a failure.** It looks simpler. But for a raise that expects a value, `typedValue` (1399) treats `reason` as the person's answer, and 1563 approves with it.

**8. Note: the plan's reading of the code is otherwise right.**

- When the first prompt throws, nothing throws out of `withLock`. `interruptChoice` returns a failure, and `choiceResult`, `askPicksFor` and `recordAnswer` are each skipped because they were handed one. `askUser` returns that failure with an extra `picks` field, and `isFailure` still recognises it.
- `isFailure(answer)` on an `AskUserResult` passes `agency typecheck`.
- A raise that expects a value has the same bug on main: the raise site got no answer and carried on. The guard fixes it, so one such case is cheap to add.
- Esc is unaffected. The cancellation leaves `askPerson` before the guard is reached.

**9. Note: I found no other approval prompt with this bug.**

- `askUser` is called only by `askPerson`. The functions with the same name in `toolbox.agency` (1182) and `skills.agency` (739) raise an interrupt, and their callers check for a failure.
- The agent installs `cliPolicyHandler` and has no approval prompt of its own. `served.agency` (35) never asks and rejects by default.
- `agency run --interactive` rejects on an empty line or closed input (`lib/runtime/interruptPrompts.ts`). A prompt that throws there is an exception, not a value read as a condition.
- In `policy.agency`, the other conditions that call a function before approving are `isOwnPolicyIo` (1421) and `checkPolicy` (1478). I saw no input that makes the first fail. A failure from the second goes on to ask.

**10. Note: is there a simpler way?** Not a safe one. A single check in `askPerson` cannot work, because the rule is saved earlier, inside `askUser`. Making a failure used as a condition an error (PR 2 of the wider plan) would fix the first row of the table but not finding 1, where the action is a real "approve".

**11. Note: setup.** The worktree has no `node_modules` or `dist`. After merging main, install and run `make` before reproducing.
