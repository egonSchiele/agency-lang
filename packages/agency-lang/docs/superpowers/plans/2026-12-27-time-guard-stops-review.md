# Review: time guards that stop a run, and a rejected trip after a pause

Plan: `docs/superpowers/plans/2026-12-27-time-guard-stops.md`

Both causes are correct, and both fixes work on the plan's own programs. PR A never lets anyone approve a root budget. PR B fixes more than the plan says, including a skipped handler on main.

Four things must change before building. The most serious is in PR B: an ordinary `while` loop can leave every guard on the stack switched off for the rest of the run.

I tested by adding switchable versions of the edits to the built files in `dist`, and restored those files afterwards. "A" and "B" below mean the plan's edits. The programs and their output are in `/private/tmp/claude-501/s/630123267039/scratchpad/review/`.

## Findings

### 1. PR B, must fix: a resume can skip the paused call, and then no guard trips again

The plan lists "a resume that never re-enters all its saved frames" as a risk, and says the only known case is a refused call. There is an ordinary one:

```
node lastRound() {
  const report = guard(time: 500ms, label: "report") {
    let round = 0
    while (round < 2) {
      round += 1
      publish()          // raises an interrupt, and a person approves it
    }
    const start = ms()   // ms() is Date.now() from a TypeScript file
    let steps = 0
    while (ms() - start < 3000) {
      steps += 1
    }
    return "ran ${ms() - start}ms"
  }
  return report
}
```

The second `publish()` pauses when `round` is already 2. On the resume, `Runner.whileLoop` checks `round < 2` again, gets false, and leaves the loop. `publish` never takes its saved frame back, so `deserializeStackLength` stays at 1 and `isReplaying()` stays true.

| Program | main | A only | A and B |
| --- | --- | --- | --- |
| `lastRound`, a 500ms guard | the guard trips at 500ms | not run | `success("ran 3000ms")` |
| the same loop with no guard, under a 1 second root budget | `ran 3000ms` | stops at 1000ms | `ran 3000ms` |

So PR B turns off a user guard that works on main, and it undoes PR A for this program. A `setLocal` edit to the loop variable on a resume does the same thing (`counted` and `rootCounted` in `q.agency`).

What can run unmetered is limited. The next Agency function or `llm()` call tries to claim the leftover frame and fails with "Resume desync". Plain statements and imported TypeScript functions keep running with no limit.

**The plan should say:**

- Hold back user guards only. A root budget throws and needs no guard block to catch it, so `firstRaisableTrip` and `detectTrippedGuard` should keep checking it during a replay.
- End the hold when a statement finishes while saved frames are still waiting. That can only happen when the resume has left the paused call behind. `Runner.setCounter` is the one place every runner method records a finished statement, so it can tell the stack.

I tried both together. `lastRound` tripped again and the root budget stopped the run at 1000ms. All the plan's programs gave the same results as with B. All 137 tests in `tests/agency/guards` and nine resume and pause tests in `tests/agency-js` passed. The new end-of-hold rule never fired in those tests.

Add `lastRound` as a test. It passes on main and fails with the plan's version of B.

The lost `publish()` call is a separate bug that exists on main. The person approved it, and the rest of `publish` never ran. Please file an issue for it. It does not belong in this PR.

### 2. PR A, must fix: a callback can swallow the root budget's trip

With PR A, the check also runs at the steps of a callback body. If the limit passes there, the trip is lost and the run continues:

```
node loopAfter() {
  callback("onFunctionStart") as d {
    // for the function "quick": 2 seconds of statements
  }
  quick()
  // 3 seconds of statements
}
```

`agency run --max-time 1500ms` with A stops the callback at 1.5 seconds. It then prints `LOOP AFTER THE CALLBACK RAN 3000ms` and exits 0.

The cause is in `lib/runtime/hooks.ts`. `fireWithGuard` rethrows an `AgencyAbort`, and its comment says a guard trip in a callback must reach its guard. But an Agency callback returns an `AbortedResult` and does not throw, and `invokeCallback` ignores what `af.invoke` returns. `TimeGuard.check` has already set `consumed`, so the step check never reports the trip again. The timer still fires, so a later `sleep` or model call does stop the run with exit code 3. Only plain statements escape.

This is no worse than main, where the same program also finishes. It does mean the plan's fix has a gap in a common place, because `agency agent` runs trace callbacks all the time. User guards have the same fault on main: `userGuard` in `cb.agency` returns success after 3 seconds under a 1 second guard.

**The plan should say:** make `invokeCallback` throw when `af.invoke` returns an aborted result (`isAborted(value)`, then `value.toError()`), and add this program as a test. With that change `loopAfter` exited 3 at 1500ms, and `userGuard` returned the guard's failure. If you want PR A to stay at one condition, file an issue and list the gap under "Risks and unknowns".

### 3. PR B, must fix: main does skip a handler, and the plan has no test for it

The plan says "I could not build a program that loses a handler because of it". This one does (`main` in `h.agency`):

```
node main() {
  let item = 0
  let last = 0
  let answer = "none"
  while (item < 600000) {
    last = item
    if (item == 599999) {
      handle {
        const report = guard(time: 5ms, label: "report") {
          publish()            // pauses with about 0.5ms used
          return "published"
        }
        answer = if (isFailure(report)) then "stopped: ${report.error}" else "published"
      } with (e) {
        if (e.effect == "std::guard") {
          return reject()
        }
        return pass()
      }
    }
    item += 1
  }
  return answer
}
```

The replay spends more than 5ms stepping past finished rounds. On main the trip is found at `last = item`, before the `handle` block is entered again.

| | main | B |
| --- | --- | --- |
| no policy | the person is asked, and the handler that rejects guard trips is not | the handler is asked, and rejects |
| a root policy that approves `std::guard` on the resume | the policy's approval is applied without asking the handler. It granted no time, so the node then failed with a guard approval error | the handler is asked, and rejects |

In the first row, approving the question then fails with `Resume desync: function "main" tried to claim the saved state of "_guard"`. The new checkpoint was saved partway through the replay, with its frames in the wrong order. A handler function that runs mid-replay can also claim a saved frame. I saw that fail the node with a desync too.

PR B fixes all of these. With B, every handler that may answer for a guard is registered before the check runs. That handler was registered outside the guard, so its `handle` block is in an outer frame or was entered before the guard's own frame. A handler registered inside the guard is not allowed to answer for it.

**The plan should say:** replace the last two sentences of "Handlers" with this result, and add a test. The small version pauses inside a guard within a `handle` that rejects `std::guard`. It then sets the saved guard's `elapsedMs` just over its limit in the JSON before resuming (`lowered` in `q.agency`). On main the person is asked. With B the handler is.

### 4. PR B, must fix: the answer is applied at the paused frame's first step

The plan says PR B makes it true that "the answer is applied at the paused step", and tells the builder to keep that sentence in `docs/dev/runtime/interrupts.md`. It is not true. The hold ends when the last frame is claimed, so the check runs at that frame's step 0. For `draft` with B, I logged the step:

```
paused:  now step 1
resumed: TRIP SEEN at now step 0, counter 1
```

This is safe. The drafts are saved on the frames, and a guard block always has a frame of its own, so step 0 of the paused frame is inside the block.

**The plan should say:** "the answer is applied at the first step of the frame that paused", in the plan, the doc, and the comment in `Runner.step` that says the resume applies it at "the same boundary". Say why that is safe, so nobody later relies on the exact step.

### 5. PR A, optional: `firstRaisableTrip` no longer describes what it returns

After PR A it can return a root budget, which is never raised. `firstTripAtStep` would be accurate, and `detectStepRaisableTrip` could become `detectTripAtStep`. If you keep the names, the doc comment must say that a root budget is returned and that `raiseGuardTripsUntilClear` throws for it.

The plan's list of comments misses two places: the retry probe in `requestStepWithTripRetry` (`lib/runtime/prompt.ts`), which now also sends a root budget to its check step, and the `raiseGuardTripsAtStep` comment in `guardTripInterrupt.ts`.

### 6. PR B, optional: the tool case asks the person twice

The table says "a guard around an `llm()` call, tripped in a tool" gives the guard's failure. It does, after two questions. The tool's branch asks about its copy of the guard, and after a rejection the parent asks about its own. A handler with no pause is also asked twice (`toolHandled`: limits 294ms and 300ms), so PR B did not cause this. Add the second question to the table.

### 7. PR B, optional: the gap after the guard block

Leaving it is acceptable, and PR B improves it. I paused at the `_popGuard` step and set the saved guard over its limit:

- On main, a handler around the guard is not asked. The person is, and their rejection fails with a desync.
- With B, the handler is asked. The rejection still leaves the node as an abort.

The plan should also correct the comment in `_runGuarded` (`lib/stdlib/thread.ts`), which calls this window "harmless".

### 8. Tests, optional

- The `run()` child case in PR B runs the same code as `draft`, in a second process. It is the one planned test I would drop if time matters.
- The unit test should also check that a root budget is still reported during a replay, once finding 1 is applied.

## Claims I checked and found correct

- **A root budget never raises an interrupt.** `raiseGuardTripsUntilClear` throws on `isRootBudget` before `raiseOneTrip`, which is the only code there that asks a handler or saves a question. Fork copies and restored copies keep the flag.
- **No caller now treats a root budget as something to approve.** The callers are `maybeRaiseGuardTrip`, `raiseGuardTripsAtStep`, `requestStepWithTripRetry`, and `isRaisableGuardTrip` in `jobs.ts`. In `jobs.ts` the wait now returns and the next step throws. `jobOutput` with a wait under `--max-time 3s` printed the same message and exited 3 before and after.
- **Exit code 3 with "Exceeded time limit".** With A, I ran a busy loop in a function, a `parallel` block, a `race`, a tool call, a handler function, a function with `finalize`, and a `run()` child. All exited 3 at about 1500ms. On main only the tool call and the child did, and the tool call took 4 seconds. A served node returned a `guardTrip` error, which the HTTP adapter turns into its budget response. A callback is the exception, in finding 2.
- **The check does not fire while the run waits on a person.** With a 1 second root budget, a run that paused for 2.5 seconds and then worked for 0.4 seconds finished. `input()` pauses the clock. A guard suspended for a handler is still skipped.
- **The hold is per stack.** `deserializeMode` sets the count on every branch stack, and each fork branch reached zero by itself.
- **The rejection is delivered inside `_runGuarded`** in every row of the plan's table, including the tool call and the `run()` child. It also is when the trip cancels a model request, which the plan does not list: main throws, and B returns the guard's failure.
- **Cost guards are safe during the hold.** An `llm()` call claims its own frame before its cost check runs, so the check is on again by then. If the frame is not its own, the call fails with a desync before any request.
- **The timer case needs the `detectTrippedGuard` edit.** With it, `shouldSkip` sees that a guard owns the abort and continues, so it does not stop the run silently.
- **I found no smaller fix.** Checking for trips only at unfinished steps does not work for #1694, because the outer frames' unfinished steps also run before the guard block is entered.
