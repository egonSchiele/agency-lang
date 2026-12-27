# A resumed call must get its own saved frame (issue #1726)

**Goal.** After a resume, a call can take the saved frame of a different call. It then skips its own `raise` and runs with an approval given to something else. This plan gives a saved frame only to the call that made it, with the arguments it was saved with, and raises an error when that is not possible.

This is the second version. A [review](2026-12-27-leftover-frame-review.md) broke the first one. I built the new design as a throwaway prototype, ran the review's cases on it, and removed it. The appendix has the results.

## The problem

```
effect demo::write { what: string }

def save(what: string) {
  raise demo::write("write?", { what: what })
  interrupt("sure?")
  print("WROTE ${what}")
}

node main() {
  let round = 0
  handle {
    while (round < 2) {
      round += 1
      save("draft ${round}")
    }
    save("secret")
  } with (intr) {
    if (intr.effect != "demo::write") {
      return propagate()
    }
    if (intr.data.what == "secret") {
      return reject()
    }
    return approve()
  }
}
```

A person approves both drafts. Main prints `WROTE draft 1`, then `WROTE secret`. The handler is never asked about `secret`, and draft 2 is never written.

1. The run stops inside `save("draft 2")`. The checkpoint holds that call's frame, with its first `raise` marked done.
2. On the resume, the loop checks `round < 2` again. It is false now, so the loop ends and the frame is left behind.
3. `save("secret")` asks for a frame. `StateStack.getNewState` gives out saved frames in order and compares only the function's name and module. Both match, so the `raise` is skipped and the write runs.

The runtime assumes that a resume makes the same calls, in the same order, with the same arguments. Each part of that can fail:

| What differs on the resume | Example |
| --- | --- |
| A call is not made again | the `while` above; a `for` whose list got shorter |
| A call is made again | a TypeScript helper that calls `save` once per item |
| The same call has other arguments | `for (item in items) { items = ["secret"]; save(item) }` |
| An answer returns to the wrong caller | a helper that writes when `confirm(item)` returns `true` |

## Outline

One PR. Generated code and its fixtures stay the same.

- **1. A loop goes back into the round it paused in.** (Medium effort, high impact.) The frame records that a round has started, and a `for` loop also saves that round's item. A resume enters the round without checking the condition or the list again. The example then finishes correctly: draft 2 is written, and the handler is asked about `secret`.
- **2. A saved frame is found by the call that made it.** (Medium effort, high impact.) `Runner.runInScope` puts a call count on the `Run` it makes for each step. Every call the step makes shares that count, including calls through `Promise.all`, `agency.withCallsite`, and nested helpers. Each frame records `calledFrom`: the caller's frame, the step, and the call's number. A resumed call looks for the frame with the same three values. If the caller has a saved frame waiting and this call does not match it, the runtime raises an error.
- **3. Arguments are checked too.** (Medium effort, high impact.)
  - A call written in Agency keeps its saved arguments. If the new and saved values have the same JSON, the new one is used, so an object shared with the caller stays shared.
  - A call made with `run.call` gets an error if its arguments differ from the saved ones. A helper can make its calls in another order on the resume, so its call number alone is not enough.
  - `run.call` also gets an error if an argument is a value JSON cannot hold, such as a JavaScript function.
- **4. A deliberate change to an argument wins, and the handler is asked again.** (Medium effort, high impact.) See the next section.
- **5. Approved work cannot disappear.** (Small effort, medium impact.) A statement may not finish while a call it made is still waiting. A `fork` continues every branch it had started, even if its list is now shorter.
- **6. Two callers in the standard library say what they mean.** (Small effort, required.) The REPL counts calls from zero for each line, because it resumes an approval by submitting the line again. `updateData` in `std::store` marks its block's argument as new on purpose. Its docs promise that the block sees the object as it is after the answer, and an existing test checks that.
- **7. Tests and docs.** (Medium effort.) See below.

## Key decisions

### How a deliberate change is told apart

The two kinds of change arrive by different paths. `restore(cp, { args })`, `agency resume --arg`, and a `setArg` edit all name the argument, and they come in through the checkpoint or `__takeArgOverrides`. A recomputed value comes only through the call itself. So the runtime marks the names that were changed on purpose, and the saved value does not overwrite those.

**Saved answers do not carry over to a changed argument.** Each frame records whether a question was raised in it, or in a call it made. If so, and its arguments were changed on purpose, the call starts again from its first step and every handler is asked again. If no question was raised, it continues from where it was, as it does today.

**One edit is refused.** If the changed call has another call in progress inside it, starting again would throw that work away. The resume gives an error instead. For example, you could no longer change a node's argument while a function it called is waiting for an answer.

**A changed local or global also counts.** If it changes what a paused call is given, that call starts again. If the function reads the changed value directly, after its question was answered, nobody is asked again. That gap exists on main and stays.

### Old checkpoints: refuse them (recommended)

| Option | What it costs users |
| --- | --- |
| **Refuse.** A checkpoint with no `calledFrom` gives an error that says to run the program again. | Every pause that is open during the upgrade ends, including safe ones. |
| **Use the weaker check.** Match by order and name, and apply every other rule. | Nothing ends. An old checkpoint can still carry out a rejected write. |

The second option is still unsafe. An Agency program with no helper wrote `secret` from an old checkpoint on the new prototype: `(confirm("secret") && put("secret")) || (confirm("draft") && put("draft"))`, stopped by a host pause.

Users already meet the cost of refusing. A resume is refused today when the code of a paused module has changed, and `agency agent` already tells people when a saved session is too old to continue.

### Is there a simpler rule?

One candidate is to tie an approval to the interrupt's own effect and data, and ask again when a resumed `raise` has different data. It is simpler, but it does not cover this bug:

- **In the example, the `raise` that matters had already finished.** The run is paused at the later `interrupt("sure?")`. The resume skips the finished `raise`, so there is no new data to compare. To compare it, the runtime would have to know the function's arguments had changed, which is step 3.
- **An answer can return to the wrong caller with matching data.** The frame for `confirm("draft")` holds the right approval for `draft`. The mistake is that `confirm("secret")` receives its `true`.

I recommend keeping "match the frame to its call and its arguments". The data check does fit a raise that has no saved frame, which is issue #1749.

### Other choices

- **A mismatch is an error, not a second question.** I tried asking the handler again. If the repeated call pauses too, the next resume crashes.
- **The error names the function** and says that the statement calls it more than once and cannot be resumed. It suggests `agency.withResumableScope` only when a helper made the call. Some programs with no helper get this error too: `[...] as Asked[]!` when the validator pauses, and `save(a) catch save(b)`.
- **Handler functions and callbacks are not counted**, never get a saved frame, and never trigger step 5.
- **A rewind that changes a loop's list applies to the current round.** Any edit to a local drops the saved item and keeps the mark that the round had started.

## What this does not fix

- **Issue #1749 is out of scope.** `agency.interrupt()` in a loop through `run.call` also writes `secret`. It saves an interrupt id and no frame, so its fix is in another file. It should be fixed next, because it has the same result.
- **A JavaScript value in a call the runtime makes itself is not checked.** The REPL passes its `onSubmit` function this way, and refusing it would break `agency agent`. A call written in Agency is less exposed: its arguments are saved first, so a JavaScript function did not survive the pause in my test.
- **Two helper calls running at once with equal arguments** can swap answers.
- #1746 and #1748 are separate.

## Tests

A new `tests/agency-js/leftover-frame` records what each handler was asked and what was written.

- The example in a node, a tool, and `fork` and `race` branches. `for` with a shorter list, a changed list, a record, and a nested loop.
- `save` and `confirm` called by a helper: one at a time, with `Promise.all`, with `withCallsite`, nested, two at once in another order, and with an item taken from a queue.
- A JavaScript function and a class with a private field, passed through `run.call`.
- `restore(cp, { args })` with a plain parameter, before and after a question. `setArg` on a call, on a node, and on a call with another in progress. A rewind that changes a loop's list.
- A handler and an `onThreadStart` callback that call a function while a frame is waiting.
- A `fork` whose list gets shorter, a list cast whose validator pauses, and `save(a) catch save(b)`.
- An old checkpoint is refused.

Unit tests cover the checkpoint schema, which drops fields it does not name, and the edit validator, which must treat the new fields as control data. `bangParamOverride` must keep passing.

Docs to change: `interrupts.md` (its section on checking a loop's condition again becomes wrong), `checkpoint-patch.md` (`setArg` now takes effect and asks again), `rewind.md`, `stateStack.md`, and `ts-helpers.md`. In `ts-helpers.md`, `fakeRepl` calls an Agency function once per line, so it needs a new form. The `Promise.all([run.call(a), run.call(b)])` example needs a note. The review says `twoPrompts` must change too. I did not run it.

## Risks and unknowns

- **Helpers that call an Agency function in a loop will fail on a resume** unless they use `agency.withResumableScope`. On main they resume with the wrong frame.
- **An approved call can finish and the run can still end with an error.** With `Promise.all`, the approved write happened before the error.
- **Open PR #1735 edits `Runner.setCounter` too.** Its `lastRound` test expects the loop to skip its last round, so the second to merge needs an update.
- **Not tested:** the error for an old checkpoint (the prototype used the weaker check), a checkpoint made by a real older version, a changed global, `agency resume --arg` after a question was answered, handoff functions, the full Agency suite, and the other packages.

## Questions for the owner

1. Should old checkpoints be refused? I recommend yes.
2. Is it right that a deliberate change to an argument asks every handler again, and is refused when that call has another in progress?
3. Do you accept the gaps under "What this does not fix"?

## Files, largest diff first

- `tests/agency-js/leftover-frame/` (new)
- `lib/runtime/state/stateStack.ts` and its tests
- `lib/runtime/runner.ts` and its tests
- The docs listed above
- `lib/runtime/state/checkpointPatch/index.ts` and `fieldKinds.ts`
- `lib/runtime/argOverrides.ts`, `lib/runtime/state/schemas.ts`
- `lib/runtime/asyncContext.ts`, `agency.ts`, `runBatch.ts`, `resumableScope.ts`, `resumeSetup.ts`, `interrupts.ts`, `node.ts`
- `lib/stdlib/agentReplSession.ts`, `lib/stdlib/store.ts`, and the comment in `lib/stdlib/cli.ts`

## Appendix: what I ran

Every program below has a handler that rejects `secret`, and a person approves the rest. "Error" means the resume was refused and `secret` was not written.

| Case | Main | First design | New design |
| --- | --- | --- | --- |
| `confirm` helper, one at a time | writes `secret` | error | error |
| `confirm` helper with `Promise.all` | writes `secret` | writes `secret` | error |
| `confirm` helper with `withCallsite` | writes `secret` | writes `secret` | error |
| Two calls at once, other order on the resume | writes `secret` | writes `secret` | error |
| Nested helpers | writes `secret` | error | error |
| Item taken from a queue | writes `secret` | writes `secret` | error |
| JavaScript function, or class with a private field | writes `secret` | writes `secret` | error |
| `restore(cp, { args })`, no question asked | uses the new value | **drops it** | uses the new value |
| `restore(cp, { args })` to `secret`, after a question | writes `secret` | drops it | handler asked, rejects |
| `setArg` on a plain call | ignored | used, nobody asked | used, asked again |
| `setArg` on a node with a call in progress | used, not asked | used, not asked | error |
| Rewind that changes the loop's list | uses the new item | uses the old item | uses the new item |
| `fork` whose list gets shorter | loses a branch | loses a branch | finishes both |
| Handler that calls a function while a frame waits | "Resume desync" | error in the handler | finishes, `secret` rejected |
| `onThreadStart` callback in the same position | body does not run | body does not run | runs |
| List cast whose validator pauses | asks the same question on every resume | error | error |
| `save("secret") catch save("draft")` | writes `secret` | error | error |
| Helper that makes no call on the resume | approved write lost, no message | error | error |
| `agency.interrupt()` in a loop (#1749) | writes `secret` | writes `secret` | writes `secret` |

The example, and `for` with a shorter or changed list, a record, nested loops, a tool, `fork`, `race`, and an argument read from a changed global all finish correctly on the new design.

**Existing tests on the new design.** All 74 JS tests and 236 Agency test files I chose passed, and so did 7,792 unit tests. The choice covers interrupts, resumes, checkpoints, `run.call`, and validation, including `bangParamOverride`. Nine of the Agency files skip their only case. Those runs took 1,446 saved frames with no false error, and none passed an uncheckable value through `run.call`.

**Cost.** Medians of three runs, main against the prototype:

| Program | Main | New design |
| --- | --- | --- |
| 1,000,000 empty `while` rounds | 1286 ms | 1512 ms |
| 300,000 `for` rounds | 419 ms | 436 ms |
| 100,000 calls | 1069 ms | 1122 ms |
