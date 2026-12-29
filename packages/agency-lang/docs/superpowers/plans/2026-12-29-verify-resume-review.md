# Review: verify a resumed write still needs its own permission

Read against main at a7816f2c5. The plan is sound and small. It names the wrong fixture folder for two of its three cases, and it leaves the expected result of the third case open.

I ran one throwaway program in a scratch folder against main's existing build. It covered (a) in a node, (b) in a tool, and (c) with both kinds of TypeScript loop. In every case the handler was asked about "secret", no secret was written, and each draft was written once. The repo needs regression cases and no runtime fix. I ran none of the repo's tests.

## Findings

1. **Must fix: use `tests/agency-js/host-pause` for (a) and (c).** The plan never mentions this folder, which arrived with #1762. Its `runCase` (`test.js:34-61`) already resumes both host pauses and interrupts and sends each through JSON. Its `requestPause` (`helpers.mjs:17-19`) aborts the pause signal from inside the program. `leftover-frame/test.js:12-26` and `guard-trip-after-pause/test.js:14-30` only handle interrupts, so using them means building a second harness. Only the tool half of (b) belongs in `leftover-frame`.

2. **Must fix: state the expected result of (c).** With a plain `for` loop in a helper, the pause cannot land during "draft". The rejected "secret" call has finished in the same step, so `pauseIfRequested` returns without pausing (`lib/runtime/runner.ts:490-492`, using `whyPauseCannotResume` at `lib/runtime/state/stateStack.ts:1429-1438`). "draft" is written, and the pause lands on the next statement that can take it. That is correct behaviour. The node therefore needs a statement after the helper call. With none, the run ends without pausing and the case proves nothing.

3. **Must fix: compare the full ordered list of events.** "No secret write" is too weak as a check. A resumed call keeps its saved arguments when the new ones differ (`lib/runtime/storeArguments.ts:42-50`, `lib/runtime/resumedValue.ts:22-28`). If `save("secret")` ever took the frame of `save("draft 2")`, it would write "draft 2" a second time and "secret" would never appear. The signs of the bug are a missing "asked secret" and a repeated draft.

4. **Should fix: add the TypeScript loop that gives each call its own step.** This is the supported way to write the loop, and the only form of (c) where the pause lands during "draft". On the resume the finished "secret" step is skipped and its handler is not asked again.

5. **Should fix: show that each new case can fail.** The comment at `leftover-frame/agent.agency:32-35` says three existing cases passed before the bug was fixed. Write the expected lists by hand first. Then, for (a) and (b), set `resuming` to `false` at `runner.ts:1353`, rebuild, and confirm the cases fail. For the plain loop in (c), remove the check at `runner.ts:490-492` and do the same. Undo both edits before committing.

6. **Should fix: a new worktree has no build.** `host-pause/test.js:5` imports from `dist`, and compiled programs import `agency-lang/runtime`. Add "install dependencies and run `make`" before the first test.

## 1. What is covered today

| Case | Covered? | Evidence |
|---|---|---|
| (a) host pause in the last `while` round | No | `host-pause` `askInLoop` (`agent.agency:77-83`) is a `for` over a fixed list with no handler and no second write. |
| (b) in a node | Yes | `tests/agency/substeps/loop-round-reentered.agency:15-34`: a `while` at its limit, a second interrupt after the approval, and "secret" rejected by the handler. |
| (b) in a tool | No | `leftover-frame` `inTool` (`agent.agency:59-61`) calls `saveDrafts`, a `for` over `[1, 2]` (line 38). |
| (c) TypeScript loop | Partly | `host-pause` `twoCalls` (`agent.agency:250-260`) shows the pause waiting when an earlier call of the step finished. It has no handler, no rejection and no recorded writes. |

`guard-trip-after-pause` has `while` loops at their last round (`loopInGuard`, line 107, and `handlerInLastRound`, line 130). They check a guard's time limit. Neither has a second write.

The node test for (b) passes the interrupts straight back without JSON (`lib/cli/nodeCall.ts:133`). See the note under the `leftover-frame` additions.

## 2. Smallest additions

**In `host-pause`**, one function and three nodes. The effect is new, for example `demo::write`:

```
def saveThenPause(what: string, pauseAt: string): string {
  raise demo::write("write?", { what: what })
  if (what == pauseAt) {
    requestPause()
  }
  record("wrote ${what}")
  return what
}
```

- `pauseInLastRound`: `round` starts at 0, `while (round < 2)` adds one and saves "draft ${round}", then "secret" is saved after the loop. The handler records "asked ..." and rejects only "secret". Pause at "draft 2".
- `pauseInHelperLoop`: a plain helper loop over `["secret", "draft"]`, then `record("after the helper")`. Pause at "draft".
- `pauseInHelperSteps`: the same with `agency.withResumableScope`, copied from `saveEachInSteps` in `leftover-frame/helpers.mjs:31-39`.

Run each with `pauseInside()`, and once with no options for the uninterrupted result. With no pause controller, `requestPause` does nothing. To show where the pause landed, pass `resumeWith: () => { record("resumed"); return {}; }`. `runCase` calls it just before each resume, so the harness does not change. The lists I saw, with "resumed" standing for the pause:

- `pauseInLastRound`: asked draft 1, wrote draft 1, asked draft 2, **resumed**, wrote draft 2, asked secret
- `pauseInHelperLoop`: asked secret, asked draft, wrote draft, **resumed**, after the helper
- `pauseInHelperSteps`: asked secret, asked draft, **resumed**, wrote draft, after the helper

**In `leftover-frame`**, a function like `saveDrafts` with a `while`, and a node that gives it to `llm()`. The stub model has to change: it asks for a tool only on its first call ever, and always for `saveDrafts` (`test.js:39-46`). Reset `modelCalls` in `play`, and take the name from `config.tools[0].name`. A second node that calls the new function directly would also give (b) in a node its trip through JSON. That is a **note**, not a requirement.

## 3. Landing the pause without a fixed wait

This can be done, but the `pause-signal-*` tests are the wrong model. All of them use `setTimeout` to abort the signal inside a real `sleep` (for example `pause-signal-basic/test.js:6-12`). `pause-signal-edges/test.js:13-15` also has cases that pass a signal already aborted. On a fresh run that pauses at the first statement, which is too early here. Use `requestPause()` from `host-pause`. The abort sets a flag at once (`lib/runtime/externalSignals.ts`), and the next statement that can take the pause does (`runner.ts:478-503`).

## 4. Does the plan match the runtime?

- (a) works as written. The pause lands in `save`, after the approval and before the write.
- (b) works as written, in a node and in a tool.
- (c) works with the correction in finding 2.
- **Note:** the plan asks for a host pause only in a node, which is right. Inside a tool the pause waits for the node's next statement after `llm()` (`runner.ts:484-486`).

## 5. What can go

- **Note:** "Do not turn on experimental branch pauses." I found no such setting in main's runtime. Delete the sentence.
- **Note:** the first step, comparing fixtures and reading the runtime, is answered above. The executor can start with the new cases.
- **Note:** the "report only, no PR" outcome no longer applies, because coverage is missing. The result is one tests-only PR that touches two fixture folders.
- **Note:** the paragraph about `/root/resume-review.md` can go once its first mention in the plan is removed.
