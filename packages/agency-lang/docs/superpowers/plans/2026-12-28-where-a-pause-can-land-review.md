# Review of the "where a host pause can land" plan

Plan reviewed: `docs/superpowers/plans/2026-12-28-where-a-pause-can-land.md` (issues #1746 and #1748).

## Verdict

Change the plan before building it. All five failures are real, and two rules are the right shape for the fix. Two parts do not work as written:

- **Rule B still loses the pause** when a helper's `catch` throws its own error. It also turns a retry helper that works today into a failed node, and it lets a pause beat a cancel. One change fixes all three: the step throws the recorded pause however its body ended, after checking for a cancel.
- **Condition 1 of Rule A waits for answers that nobody ever reads.** With a debugger attached, or when a guard runs out of time on the resume, the pause never lands. A better signal exists: the pause should wait until the resume has got back to the statement it stopped at.

The other corrections are smaller. Conditions 2 and 3 only work together. Condition 2 needs no new record. Condition 3 needs a change the Files list does not have. The debugger's stop has the same `finalize` bug.

One PR is fine.

## How I checked

I ran the five programs from the plan on the unmodified build at `76321af21`. I then built a throwaway prototype of each condition and both versions of Rule B, with an environment variable to switch each one on. Later baselines ran on that build with every switch off. The prototype is reverted, `dist` is rebuilt, and the scratch programs are deleted.

Each point below is marked **ran** or **read**. Output, the scratch programs and the prototype patch are in `/private/tmp/claude-501/s/630123267039/scratchpad/day2/review-hp/`.

### The five failures (ran)

| Failure | Result on this build |
| --- | --- |
| 1. Answers thrown away | As the plan says, in the call and in the fork |
| 2. Guard held | Always pauses at `_guard 4`. It failed in 4 runs of 5. The plan says 5 of 5, and issue #1746 says 36 of 40 |
| 3. `finalize` | As the plan says: `lost`, and no checkpoint |
| 4. Two calls in one step | As the plan says |
| 5. Helper's `catch` | As the plan says |

## Findings

### 1. Rule B must throw the pause however the step's body ended

The plan says a step throws the recorded pause when its body "returns normally". A helper's `catch` can also end by throwing:

```js
try {
  return await run.call(fn);
} catch (error) {
  throw new Error("the helper failed");
}
```

I ran four helpers against the plan's wording and against a version that throws the pause in both cases.

| Helper | Today | Plan's wording | Throws in both cases |
| --- | --- | --- | --- |
| Returns a fallback | pause lost | pauses, then `real` | pauses, then `real` |
| Throws its own error, called from a node | node fails, pause lost | **node fails, pause lost** | pauses, then `real` |
| Tries up to 5 times, then throws | `real`, pause lost | **node fails: "gave up after 5 attempts"** | pauses, then `real` |
| Host pauses, then cancels while the `catch` runs | `fallback` | **returns a pause** | throws the cancel |

The third row is a regression. Today the second attempt succeeds. Under Rule B every later attempt is refused at once, so the helper gives up.

In the fourth row, `pauseIfRequested` already lets a cancel win over a pause. Rule B needs the same check.

**Change:** in `Runner.runInScope`, when a pause is recorded, call `ctx.throwIfCancelled()` and then throw the recorded pause, whether the body returned or threw. Add the last three rows as tests.

### 2. Condition 1 waits for answers that are never read

The plan asks for an ordinary program where an answer is never read. I found two.

**A debugger is attached (ran).** Each debugger stop is answered with an approve, and a resume never reads it. I let one stop go with a pause already requested. Today the run pauses. With condition 1 as planned, the run went on to its final value and never paused. `attachedDebugger.ts` passes the host's `pauseSignal` to these resumes, so a real host would see this.

**A guard runs out of time on the resume (ran).**

```
handle {
  const result = guard(time: 60s) {
    return ask("inside the guard")
  }
  ...
} with (e) { /* rejects std::guard */ }
print("statement 1 after the guard")
```

The person answers the question. The guard goes over its limit on the way back, and the handler rejects. The block ends before the raise reads its answer. The node ran every later statement and finished without pausing.

I read two more cases and did not run them: a `restore()` before another branch has read its answer, and a time limit that fires during the resume. Answers left over from an earlier resume are not a problem, because each resume gets a new context.

**Change:** wait until the resume has got back to where it stopped. The parts exist. `StateStack.markReentry()` runs at the start of every resume, and `hasUnclaimedFrames()` says whether saved frames are still waiting. My version sets a boolean on the stack in `markReentry()`. It clears it the first time a statement completes with no saved frames waiting.

- It gave the right results for failure 1. Each question was asked once, in the call, in the fork and in a loop.
- It paused correctly in both programs above.
- No reader of an answer has to change. The plan's version touches at least six.
- The boolean is not saved in checkpoints.

It also fixes a problem the plan does not mention. Suppose a host resumes with a pause signal that is already aborted. Today, and with the plan's version, the run pauses at statement 0 every time and never advances. I stopped after 15 resumes. With my version each resume completes at least one statement, and the program finished.

The unit tests I ran (540 across pause, runner and state) and eight existing agency-js tests, including the six `pause-signal-*` ones, pass with this version and all the other conditions on.

### 3. Conditions 2 and 3 depend on each other

With condition 3 alone, `finalize` ran and kept its value. The pause then landed at `_guard 4`, the held statement from failure 2, and the run threw (ran). With both on, 10 runs of 10 returned `partial answer` and paused after the guard was removed.

**Change:** list them as one step.

### 4. Condition 3 cannot be built from the files listed

The plan says `withFinalize` marks the stack. Its signature is `withFinalize(log, finalize, scopeName)`, so it has no stack and no run. I tried to look up the current run there, and there was none (ran).

The mark has to come from the generated code that runs the block, `finalizeClosure.mustache`, which does have the run. Put it on the run, the way `activeCallbacks` marks a running callback. Every run made from that one inherits it, so a function called by the `finalize` block is covered. I ran that case: the block called a function and its value survived.

**Change:** add `finalizeClosure.mustache` and its generated `.ts` file to the Files list. Do not change the signature of `withFinalize`, because packages compiled earlier call it. Do not detect the block by its scope name ending in `#finalize`. My prototype did that as a shortcut.

### 5. Condition 2 needs no new record

The plan worries that a guard "can be suspended for other reasons that must not be confused with a hold". The other reasons are a handler that is running and a guard trip that is being decided, which also runs handlers (read). A pause already waits for handlers. So "some guard on the stack is suspended" is enough.

That check alone gave the right result in 40 runs of 40 (ran). It covers both held statements in `_guard`, because the hold lasts until `_popGuard`. `suspended` is private on `TimeGuard`, so add a public method that answers the question.

### 6. The debugger's stop has the same bug in `finalize`

The plan says the debugger is not changed. I put a `debugger()` statement in a `finalize` block under a guard that runs out of time (ran):

```
no debugger attached:  "partial answer"
debugger attached:     "lost"
```

Stepping through a guard that runs out of time also threw `Guard exceeded its time budget`, where a run with no debugger returns `ran out of time`. I did not confirm which statement that stop was on.

A pause and a debugger stop are asking the same question: can the run stop at this statement? `maybeDebugHook` and `pauseIfRequested` already repeat the handler and callback checks.

**Change:** put conditions 2 and 3 in one method on the runner and have both call it. If the owner wants the debugger left out of this PR, open an issue for it.

### 7. Rule B does not fully cover the REPL or a loop that never gives up

The plan says Rule B "protects every `catch`" and uses the REPL as an example. I paused the second turn of a REPL (ran).

- Today the REPL prints `Error: Paused at checkpoint 0` and carries on. The pause is lost.
- With Rule B it prints the same error, and then the run pauses.
- On the resume the REPL showed a new prompt. My script sent `three`, and it finished turn `two`. Line `three` was discarded.

The last point comes from how a REPL round runs again on a resume. Rule B makes it reachable by a pause.

A helper with `while (true)` around its `catch` never reaches the end of its step, so Rule B never acts. My test helper made 2000 refused attempts before I stopped it (ran).

**Change:**

- Add `if (err instanceof RunControlSignal) throw err;` to the REPL's `catch`, so it does not print an error for a pause.
- Decide what a resumed REPL does with its next line. The agent already passes the interrupted line back with `_setReplResubmit`. A separate issue is fine.
- In `ts-helpers.md`, tell authors of retry loops to rethrow `RunControlSignal`. It is exported from `agency-lang/runtime`.
- Replace "protects every `catch`" with what is true: it protects every `catch` whose step ends.

### 8. An interrupt does not have the property the plan says it has

The plan says "An interrupt already has this property", meaning a helper cannot lose it. That holds for `run.interrupt(...)` raised by the helper itself. It does not hold for a function the helper calls. I ran a helper that calls `ask` with `run.call` and uses the value. It received an array of interrupts as an ordinary value, nobody was asked, and the node finished with no error.

This is outside the plan. Correct the sentence, and open an issue if there isn't one.

### 9. Check for a recorded pause before anything else in a statement

Every runner method calls `maybeRaiseGuardTrip` before `pauseIfRequested`. If the recorded pause is only checked in the second, a helper's `catch` that calls a function can raise a guard trip first (read). Someone could then be asked about a run that has already been paused.

**Change:** check for the recorded pause at the start of the statement. `run.interrupt` should check too, so that a raise in a `catch` consults no handler.

### 10. Where the record is cleared

The plan clears it where `runNodeCore` and `runResumeLoop` catch the pause. A helper's `catch` can also call `restore()`. That signal is caught in the same place, and the loop goes on with the same context (read). With the record still set, the next statement would throw an old pause.

**Change:** clear it when a `RestoreSignal` is caught. Clearing it on the pause itself is harmless, but that context is finished with. `rewind.ts` also catches `PauseSignal`, and the plan does not list it.

## Is there something simpler than Rule B?

I looked at two alternatives and would build Rule B, with the changes above.

- **Mark the runner as halted, as an interrupt does.** `pauseAtStep` knows only the innermost runner. The step that called the helper belongs to another one. Reaching it needs a link between runners or a return value that generated code checks. A signal on the context has the same effect with less code.
- **Make a pause wait while a helper is calling.** The plan is right to reject this. A REPL is a helper that calls for the whole session, so a pause would never land.

Rule B is also smaller than the plan says. It does not touch "each runner method that runs a body". They all go through `runInScope`, so it is one edit there and one check at the start of a statement.

The existing catch sites are still needed. Without them, a `try` would log a failure and run its own code before the step throws the pause again.

## The owner's standing rules

- **No special cases:** Rule B and conditions 1, 2 and 4 name no caller. Condition 3 follows the pattern already used for handlers and callbacks. Leaving the debugger out of conditions 2 and 3 is the one exemption (finding 6).
- **No new names:** use the existing words "re-entry" and "suspended" for conditions 1 and 2. The plan's "answers read" and "guards held" records are then not needed.
- **No new checkpoint fields:** none are added.
- **Handlers are never skipped:** I found no approval that happens without its handler. When a handler's own statement throws the recorded pause, the raise throws too and approves nothing (read). The step runs again on the resume, so its raises are made again.

## Tests

A controlled clock exists, but it does not drive `sleep`, which uses a real timer. This makes cases 2 and 3 exact without any waiting:

```js
export function requestPauseAndAdvance() {
  pause.abort();
  agency.ctx().clock.advance(200);
}
```

Call it inside `guard(time: 100ms)` with `AGENCY_FAKE_CLOCK=1`. I ran it. Failures 2 and 3 both appeared on the current code, and both were right with the prototype. For a guard that expires on a resume, edit `elapsedMs` in the saved checkpoint, as `tests/agency-js/guard-trip-after-pause` does.

Missing tests:

- a helper that throws its own error, one that retries, and a cancel while a `catch` runs (finding 1)
- a guard that expires on the resume, and a debugger stop with a pause requested (finding 2)
- repeated resumes with a signal that is already aborted (finding 2)
- a `finalize` that calls a function (finding 4)
- a `debugger()` statement in `finalize` (finding 6)

Redundant tests: the unit tests for the two records, if findings 2 and 5 are accepted. The unit tests for each early return in `pauseIfRequested` repeat the five programs. Keep the unit test for a step that throws a recorded pause.

## Effort and order

| Step | Plan's effort | My estimate | Impact |
| --- | --- | --- | --- |
| Conditions 2 and 3 together | small | small, plus one template | high |
| Condition 4 | small | one line | high |
| Rule B | medium | small, plus the REPL's `catch` | high |
| Condition 1 | small to medium | small with the re-entry signal | medium |
| Tests | medium | medium | |

One PR is right, because every step edits the same few lines of `runner.ts`. Use one commit per row, in this order.

`pause.md` also needs a correction while it is being edited. It says `pauseAtStep` waits for pending async calls, and the code does not (read). The comments on `releaseGuards` and in `_runGuarded` describe a pause landing on the held statement, which will no longer happen.

## Checked and found correct

- Condition 4 fixes failure 4. The pause landed after the helper's step and the resume returned both values (ran). It costs nothing until a pause is requested, and then one walk up the callers (read).
- The checkpoint is not affected by what a helper's `catch` does afterwards. A helper pushed to an array in its `catch`, and the array was unchanged after the resume (ran).
- A guard trip or a raise in a helper's `catch` no longer reaches a handler after the pause is taken. Today both do (ran).
- An Agency `onThreadEnd` callback runs once with Rule B. Today it runs at the pause and again on the resume (ran).
- Rule B's claim about `finally` and `catch` still running is right (ran for `catch`).

## Not tested

- A pause during an `llm()` call that raises from a tool, and interrupts from a subprocess or a remote run.
- A pause that lands in a `@validate` function during `llm()`. My mock reply did not fit the type, so the run told me nothing.
- `restore()` in a helper's `catch` (finding 10).
- A TypeScript callback that fires after the pause. It should still run twice.
- How a REPL turn that stops on an ordinary interrupt treats the next line.
- The full test suite.
