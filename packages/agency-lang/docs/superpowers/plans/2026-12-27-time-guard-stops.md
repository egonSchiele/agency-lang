# Time guards that stop a run, and a rejected trip after a pause

**#1696.** `agency run --max-time 2s` does not stop a loop of plain Agency statements. Fix: let the clock check that already runs at every step look at the `--max-time` guard too. It is a one-condition change. A trip found inside a callback also has to reach the run, which takes a few lines in `lib/runtime/hooks.ts`.

**#1694.** When a time guard's trip pauses the run and the person rejects it, the resume throws out of the node. The guard block should get its failure or its saved draft. Fix: while a resume is still walking back to the step it paused at, do not look for guard trips. The recorded answer is then applied in the paused frame, inside the guard block. This also fixes a handler that main skips after a resume, which matters more than the thrown error (see Handlers).

These are two PRs, each based on main. They can merge in either order.

This plan was updated after `2026-12-27-time-guard-stops-review.md`. I reproduced all four must-fix findings. "Review findings" lists what I left out.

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
| a guard around an `llm()` call, tripped in a tool | asks twice, then throws | asks twice, then the guard's failure |
| a guard opened by a `run()` child | `run failed: guard "child-guard" exceeded` | the guard's failure, in the child |

Pause then approve gave the same values before and after the fix.

Cause: a resume runs the node again from the top and skips finished steps. `Runner.step` and `Runner.hook` look for a trip before they skip. The restored guard is already over its limit, so the first step of the node finds the trip, finds the recorded rejection, and throws. That step is outside `_runGuarded`, the only place that turns a trip into the guard's result.

## Steps

### PR A: #1696

- Remove `!g.isRootBudget` from `StateStack.firstRaisableTrip`. The trip then reaches `raiseGuardTripsUntilClear`, which already throws for a root budget before it asks anyone. (Effort: tiny. Impact: high, this is the fix.)
- In `invokeCallback` (`lib/runtime/hooks.ts`), throw when a callback returns an `AbortedResult`. An Agency callback that a trip stops returns one and does not throw. The value was ignored, and a time guard reports its trip only once, so statements after the callback ran past the limit. (Effort: tiny. Impact: high, because `agency agent` runs callbacks all the time.) This also fixes a user guard whose limit passes in a callback.
- Correct the comments that say this check never returns a root budget: `stateStack.ts`, `runner.ts`, `prompt.ts`, `guardTripInterrupt.ts`, `budgetExit.ts`, and `isRaisableGuardTrip` in `lib/stdlib/jobs.ts`. (Effort: tiny. Impact: low.)
- Add the tests below, and update `docs/dev/runtime/interrupts.md` and `docs/dev/runtime/callback-hooks.md`. (Effort: small. Impact: medium.)

### PR B: #1694

- Add `StateStack.isHeldForReplay(guard)`. It is true while some saved frames have not been claimed by their calls. `firstRaisableTrip` and `detectTrippedGuard` skip a held guard. (Effort: tiny. Impact: high, this is the fix.)
- Never hold a root budget. It asks nobody and needs no guard block, so it can end the run from any step. (Effort: tiny. Impact: high.)
- End the hold when a statement finishes while saved frames are still waiting. `Runner.setCounter`, which every runner method calls when a statement finishes, tells the stack. (Effort: tiny. Impact: high, see the first key decision.)
- Add the tests below. Add a section to `docs/dev/runtime/interrupts.md`, and correct the comments in `Runner.step`, `raiseGuardTripsAtStep`, and `_runGuarded`. (Effort: small. Impact: medium.)

## Key decisions

- **The hold in #1694 has an end.** Here a resume never gets back to the paused call:

  ```
  while (round < 2) {
    round += 1
    publish()      // pauses in the last round, when round is already 2
  }
  // more statements
  ```

  On the resume `round < 2` is false, so the loop ends and `publish` never claims its frame. With only "hold while frames are unclaimed", a 500ms guard let 3 seconds of statements run. The same rule on root budgets would undo PR A. When the loop statement finishes with frames still waiting, the resume has gone past the paused call, so the hold ends there. The dropped approval is a separate bug on main, filed as #1726.
- **#1696 changes the shared check and leaves `shouldSkip` alone.** The first idea was a second clock check in `shouldSkip`. The shared check needs no second scan, and the code that throws for a root budget exists. 200,000 loop rounds took 267 to 281ms before and 290 to 295ms after, with `--max-time` set.
- **`--max-time` still never asks anyone.** A program with its own `guard(time: 60s)`, a `try`, a saved draft, and a handler that approves everything still stopped at 1 second with exit code 3.
- **A fork branch needs nothing extra.** Its copy of the guard throws in the branch, and the error ends the run. The message names the time the branch was given (1997.65ms) and not the 2000ms limit. A `sleep` in a fork prints the same kind of number on main, so this plan leaves it.
- **#1694 waits for the paused frame, not only for the guard block.** We could instead hold restored guards until `_runGuarded` starts again. The rejection would then land on the block's first step, before `write()` is re-entered, and `write()` would not hand back its draft.
- **The answer lands on the first step of the paused frame, which may be earlier than the step that asked.** That is safe because drafts are saved on frames, and a guard block has a frame of its own. So every step of the paused frame is inside the block.
- **`detectTrippedGuard` gets the condition too.** On a resume the timer of an over-limit guard is set to 0ms. If it fires before the paused step is reached, `shouldSkip` would throw the same error through this second check. The repro passes without this edit, so a unit test covers it.

## Handlers

**On main, a handler that rejects guard trips can be skipped after a pause. This is the most important thing PR B fixes.**

```
handle {
  const report = guard(time: 60s, label: "report") {
    return publish()        // the run pauses here
  }
} with (e) {
  if (e.effect == "std::guard") { return reject() }
  return pass()
}
```

If the guard is over its limit when the run resumes, main finds the trip at the first step of the node. The `handle` block has not been entered again, so its handler is not registered. The person is asked in its place, and a root policy that approves `std::guard` is applied without the handler's rejection.

After PR B, every handler that may answer for the guard is registered before the trip is found. Such a handler was registered outside the guard, so its `handle` block was entered before the guard's own frame. A handler registered inside the guard may not answer for it. Neither PR changes how a handler is registered or called.

## Risks and unknowns

- **A resume that never claims all its saved frames.** The end of the hold covers the loop above. A refused call is handled by `discardPausedChainFor`. Reviewers should look hardest here.
- **A stop between the end of a guard block and the guard's removal** can still ask about finished work after a resume, and a rejection there still escapes. Only a debugger stop or a pause request can land on that step. This plan does not cover it.
- **A single long call is still not interrupted.** `return block(1500)`, where `block` is a TypeScript function that holds the CPU, finishes with exit 0 under `--max-time 1s`. There is no step left to check.
- Both PRs edit `firstRaisableTrip`, so the second to merge has a small conflict. The merged condition must keep both changes: no `!g.isRootBudget`, and the `isHeldForReplay` check.

With the first version of both changes applied to a throwaway build, these passed: all of `tests/agency/guards`, `handlers`, and `substeps`, 13 resume, pause, and guard tests in `tests/agency-js`, and the unit tests in `lib/runtime`. `budgetRun.spawn.test.ts` passed with PR A's change alone. The changes were then removed.

## Files, largest diff first

PR A: `lib/cli/budgetRun.spawn.test.ts`, `tests/agency/guards/guard-trip-in-callback.agency`, `lib/runtime/hooks.ts`, `lib/runtime/state/stateStack.ts`, `docs/dev/runtime/`, then comments.

PR B: `tests/agency-js/guard-trip-after-pause/`, `docs/dev/runtime/interrupts.md`, `lib/runtime/state/stateStack.replay.test.ts`, `lib/runtime/state/stateStack.ts`, `lib/runtime/runner.ts`, then comments.

## Tests

PR A, in `budgetRun.spawn.test.ts`, which already runs the built CLI and checks for exit code 3. The loops end by themselves after 5 seconds, so a broken fix fails the test and does not hang it.

- A busy loop inside a user guard, under a handler that approves everything. This shows that the loop is stopped and that a handler cannot extend `--max-time`.
- The same loop in a `fork`. A branch holds its own copy of the guard, so it is a separate path.
- A run whose limit passes inside a callback.

PR A, one agency test: a user guard whose limit passes inside a callback fails its block.

PR B, one agency-js test that pauses and goes through JSON:

- Rejected with a saved draft, expecting the draft. It fails if the answer is applied in any outer frame.
- Rejected with no draft, expecting the guard's failure.
- A guard in each branch of a `fork`, because each branch has its own stack.
- The handler above, with the saved guard put over its limit in the JSON. The handler must be asked, and the person must not be.
- The loop above. The guard must still trip after the loop.

PR B, one unit test: a restored stack finds no trip from either check until its last frame is claimed, always finds a root budget's, and finds a trip again once a statement finishes with frames waiting. The `detectTrippedGuard` half covers the timer case.

## Review findings

All four must-fix findings are in the plan above. From the optional ones:

- **Taken:** the missed comments, the second question in the tool case, the comment in `_runGuarded`, and dropping the `run()` child test.
- **Not taken: renaming `firstRaisableTrip`.** `firstTripAtStep` is the better name after PR A. But PR B, on its own branch from main, uses the old name, so a rename in one PR would break the other after a merge with no conflict to show it. The doc comment now says that a root budget can be returned.
