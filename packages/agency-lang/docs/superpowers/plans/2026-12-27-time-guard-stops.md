# Time guards that stop a run, and a rejected trip after a pause

**#1696.** `agency run --max-time 2s` does not stop a loop of plain Agency statements. Fix: let the clock check that already runs at every step look at the `--max-time` guard too. It is a one-condition change.

**#1694.** When a time guard's trip pauses the run and the person rejects it, the resume throws out of the node. The guard block should get its failure or its saved draft. Fix: while a resume is still walking back to the step it paused at, do not look for guard trips. The recorded answer is then applied at the paused step, inside the guard block.

These are two PRs, each based on main. They can merge in either order.

## What the repros showed

Both bugs reproduced on `origin/main` at `e99be0c47` (v0.61.2).

### #1696

```
import { now } from "std::date"

node main() {
  const start = now()
  let rounds = 0
  while (now() - start < 5000) {
    rounds += 1
  }
  print("finished after ${now() - start}ms")
}
```

| Command: `agency run --max-time 2s <file>` | main | with the fix |
| --- | --- | --- |
| the loop above | `finished after 5000ms`, exit 0 | `Exceeded time limit of 2000ms (ran 2000ms)`, exit 3 |
| the same loop in both branches of a `fork` | both finish, exit 0 | `Exceeded time limit of 1997.65ms (ran 1998ms)`, exit 3 |

Cause: a `--max-time` guard can only trip through its `setTimeout`. A loop that never waits on real I/O never lets that timer run. An ordinary `guard(time:)` also has a clock check at each step (`StateStack.firstRaisableTrip`), but that check skips the `--max-time` guard.

### #1694

```
def write(): string {
  saveDraft("the first half")
  spin(2000)   // a loop of statements, like the one above
  return "the whole report"
}

node draft() {
  const report = guard(time: 300ms, label: "report") {
    return write()
  }
  return report
}
```

A script ran `draft()`, sent the paused interrupts through JSON, and called `respondToInterrupts(saved, [reject()])`.

| Program | main | with the fix |
| --- | --- | --- |
| rejected by a handler, no pause | `success("the first half")` | the same |
| paused, then rejected | throws `GuardExceededError` from the node's first `Runner.hook` | `success("the first half")` |
| the same with no saved draft | throws | the guard's failure |
| inner guard inside an outer guard | throws | inner gets its result, outer block goes on |
| a guard in each branch of a `fork` | throws | each branch gets its result |
| a guard around an `llm()` call, tripped in a tool | throws | the guard's failure |
| a guard opened by a `run()` child | `run failed: guard "child-guard" exceeded` | the guard's failure, in the child |

Pause then approve gave the same values before and after the fix.

Cause: a resume runs the node again from the top and skips finished steps. `Runner.step` and `Runner.hook` look for a trip before they skip. The restored guard is already over its limit, so the first step of the node finds the trip, finds the recorded rejection, and throws. That step is outside `_runGuarded`, the only place that turns a trip into the guard's result.

## Steps

### PR A: #1696

- Remove `!g.isRootBudget` from `StateStack.firstRaisableTrip`. The trip then reaches `raiseGuardTripsUntilClear`, which already throws for a root budget before it asks anyone. (Effort: tiny. Impact: high, this is the fix.)
- Correct the comments that say this check never returns a root budget: `stateStack.ts`, `guard.ts`, `runner.ts`, and `isRaisableGuardTrip` in `lib/stdlib/jobs.ts`. (Effort: tiny. Impact: low.)
- Add the tests below, and one sentence to the time trips section of `docs/dev/runtime/interrupts.md`. (Effort: small. Impact: medium.)

### PR B: #1694

- Add a private `isReplaying()` to `StateStack`: `mode === "deserialize" && deserializeStackLength > 0`. It means that some saved frames have not been re-entered yet. `discardPausedChainFor` already tests this condition, so it uses the method too. (Effort: tiny. Impact: medium.)
- Return `null` from `firstRaisableTrip` and `detectTrippedGuard` while `isReplaying()`. (Effort: tiny. Impact: high, this is the fix.)
- Add the tests below, and correct the step-boundary paragraph in `docs/dev/runtime/interrupts.md`. It says the answer is applied at the paused step, which this PR makes true. (Effort: small. Impact: medium.)

## Key decisions

- **#1696 changes the shared check and leaves `shouldSkip` alone.** The first idea was a second clock check in `shouldSkip`. The shared check needs no second scan, and the code that throws for a root budget exists. 200,000 loop rounds took 267 to 281ms before and 290 to 295ms after, with `--max-time` set.
- **`--max-time` still never asks anyone.** A program with its own `guard(time: 60s)`, a `try`, a saved draft, and a handler that approves everything still stopped at 1 second with exit code 3.
- **A fork branch needs nothing extra.** Its copy of the guard throws in the branch, and the error ends the run. The message names the time the branch was given (1997.65ms) and not the 2000ms limit. A `sleep` in a fork prints the same kind of number on main, so this plan leaves it.
- **#1694 waits for the paused frame, not only for the guard block.** We could instead hold restored guards until `_runGuarded` starts again. The rejection would then land on the block's first step, before `write()` is re-entered, and `write()` would not hand back its draft.
- **`detectTrippedGuard` gets the condition too.** On a resume the timer of an over-limit guard is set to 0ms. If it fires before the paused step is reached, `shouldSkip` would throw the same error through this second check. The repro passes without this edit, so a unit test covers it.

## Handlers

Neither PR changes how a handler is registered or called. After PR B, a trip is looked for only once the resume is back in the paused frame. By then every `handle` block around the guard has been re-entered and its handler registered. On main, a trip found at the node's first step is raised before that. I saw this in the code and could not build a program that loses a handler because of it.

## Risks and unknowns

- **A resume that never re-enters all its saved frames would leave its guards off.** The one known case, a call refused before it starts, is handled by `discardPausedChainFor`. A guard still tripped after `restore()` in a repro. Reviewers should look hardest here.
- **A stop between the end of a guard block and the guard's removal** can still ask about finished work after a resume, and a rejection there still escapes. Only a debugger stop or a pause request can land on that step. This plan does not cover it.
- **A single long call is still not interrupted.** `return block(1500)`, where `block` is a TypeScript function that holds the CPU, finishes with exit 0 under `--max-time 1s`. There is no step left to check.
- Both PRs edit `firstRaisableTrip`, so the second to merge has a small conflict.

With both changes applied to a throwaway build, these passed: all of `tests/agency/guards`, `handlers`, and `substeps`, 13 resume, pause, and guard tests in `tests/agency-js`, and the unit tests in `lib/runtime`. `budgetRun.spawn.test.ts` passed with PR A's change alone. The changes were then removed.

## Files, largest diff first

PR A: `lib/cli/budgetRun.spawn.test.ts`, `lib/runtime/state/stateStack.ts`, then comments in `lib/stdlib/jobs.ts`, `lib/runtime/guard.ts`, `lib/runtime/runner.ts`, and `docs/dev/runtime/interrupts.md`.

PR B: `tests/agency-js/guard-reject-after-pause/` (`agent.agency`, `test.js`, `fixture.json`), a unit test beside `stateStack.ts`, `lib/runtime/state/stateStack.ts`, `docs/dev/runtime/interrupts.md`.

## Tests

PR A, in `budgetRun.spawn.test.ts`, which already runs the built CLI and checks for exit code 3:

- A busy loop inside a user guard, under a handler that approves everything. This shows that the loop is stopped and that a handler cannot extend `--max-time`.
- The same loop in a `fork`. A branch holds its own copy of the guard, so it is a separate path.

The loops end by themselves after 5 seconds, so a broken fix fails the test and does not hang it.

PR B, one agency-js test that pauses, goes through JSON, and rejects:

- `draft` above, expecting `"the first half"`. It fails if the answer is applied at any earlier step.
- The version with no draft, expecting the guard's failure.
- A guard in each branch of a `fork`, because each branch has its own stack.
- A guard opened by a `run()` child, because the issue names it.

PR B, one unit test: a restored stack with an over-limit time guard reports no trip from either check until its last saved frame is re-entered, and reports it after that. This covers the timer case.
