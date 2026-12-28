# Where a host pause can land (issues #1746 and #1748)

Second version, after the review in `2026-12-28-where-a-pause-can-land-review.md`. The two rules are kept. What changed:

- Rule B throws the taken pause however the step's body ended, and a cancel still wins.
- The first condition of rule A is "the resume has got back to where it stopped", not "every answer has been read".
- The guard condition needs no new record.
- The debugger's stop uses the same check for a held guard and a running `finalize`.
- The REPL's `catch` passes a pause on.

## The problem

A host can ask a run to pause with `pauseSignal`. The run takes the pause at the start of its next statement, unless that statement cannot take one. `docs/dev/runtime/pause.md` lists four kinds of statement that cannot: inside a handler, inside a callback, on a branch stack or in a tool call, and where a guard trip is due.

Five more places cannot take a pause, and today they do. In each one the run then loses a value, loses the pause, or fails on the resume. I ran each on main at `76321af21`, and the reviewer ran them again.

### 1. Before the resume has got back to where it stopped

A person answers an interrupt, and the host has already asked for a pause.

```
def ask(what: string): string {
  raise demo::ask("ok?", { what: what })
  return "asked ${what}"
}

node inACall(): string {
  const answer = ask("a")
  return answer
}
```

```
asked: demo::ask a          <- the person approves
paused at inACall 0
asked: demo::ask a ok?      <- asked the same question again
result: "asked a"
```

A resume runs from the start of the node to get back to the `raise`. The pause lands on the first statement on the way, before the `raise` has read its answer. A pause checkpoint does not hold the answers, so the next resume asks again. A fork does the same with each of its questions.

Nothing runs without approval. The person's answer is thrown away and they are asked twice. A host whose signal is already aborted on every resume never gets past the first statement: the reviewer stopped after 15 resumes.

### 2. While a guard is held

```
node guarded(): string {
  const result = guard(time: 100ms) {
    sleep(300ms)
    return "finished"
  }
  if (isFailure(result)) {
    return "ran out of time"
  }
  return "finished"
}
```

Paused 50ms in, this failed in five runs of five for me and four of five for the reviewer:

```
paused at _guard 4
asked: std::guard  A guard exceeded its time budget: 101ms elapsed (limit 100ms). …
threw: Guard exceeded its time budget: spent 100.88 of limit 100
```

With no pause it returns `ran out of time`.

The stdlib `_guard` has one statement between the end of the block and the removal of the guard. The runtime holds the guard for that statement so it cannot trip there (`StateStack.holdGuards`, which suspends it). A hold is not saved in a checkpoint. So the pause lands on that statement, the checkpoint forgets the hold, and the resume finds a guard that is over its limit and free to trip. It trips outside the block, where nothing turns the trip into the guard's result.

### 3. Inside `finalize`

```
def finalizing(): string {
  sleep(300ms)
  return "full answer"

  finalize {
    print("finalize runs")
    return "partial answer"
  }
}
```

Called under `guard(time: 100ms)` and paused 50ms in, the node returns `lost`, and the host gets no checkpoint. With no pause it returns `partial answer`.

The pause lands on the first statement of the `finalize` block and throws `PauseSignal`. `AbortedResult.withFinalize` runs the block inside `try`, and its `catch` treats anything thrown as a failed finalize. The value is dropped. The request for a pause was cleared when the signal was thrown, so the pause is lost too.

The debugger's stop has the same bug. With a `debugger()` statement in the `finalize` block and a debugger attached, `partial answer` becomes `lost` (the reviewer ran this).

### 4. Where a resume could not continue

A TypeScript helper makes two calls in one step, and the pause lands in the second:

```js
export async function twice(fn) {
  const run = agency.current();
  const first = await run.call(fn);
  const second = await run.call(fn);
  return [first, second];
}
```

```
paused: true slow 2
result: "`slow` paused, and this step called `slow` before it. Move the first call to its own line. …"
```

That message is the rule from #1752: a resume runs the step again, and it would make the first call a second time. For an interrupt, the runtime checks this before anyone is asked and refuses the raise. A host pause does not check, so the host gets a checkpoint that cannot be resumed.

### 5. A helper's `catch` swallows the pause (#1748)

```js
export async function withFallback(fn) {
  const run = agency.current();
  try {
    return await run.call(fn);
  } catch (error) {
    return "fallback";
  }
}
```

```
helper caught PauseSignal
paused: false
result: "fallback"
```

Nothing failed. The helper returns its fallback, the program carries on with it, and the host never gets its checkpoint. The REPL in `lib/stdlib/cli.ts` has a `catch` of this shape around each turn: it prints `Error: Paused at checkpoint 0` and carries on.

## The fix

### Rule A. A pause waits at four more kinds of statement

`Runner.pauseIfRequested` already returns without pausing, and leaves the request set, when the statement cannot take a pause. It gets four more conditions.

1. **The resume is still on its way back to where it stopped.** `StateStack.markReentry()` runs at the start of every resume. It sets a boolean on the stack. The boolean is cleared the first time a statement completes with no saved frames still waiting to be claimed (`hasUnclaimedFrames()`). While it is set, a pause waits. It is not saved in checkpoints.

   So every resume completes at least the statement it stopped on, and a host with an always-aborted signal makes progress on each resume.

2. **A guard on the stack is suspended.** A guard is suspended while it is held, while a handler runs, and while its trip is being decided. A pause already waits for the last two. `TimeGuard` gets a public method that answers the question, and no new record is kept.

3. **A `finalize` block is running.** The generated code that runs the block (`finalizeClosure.mustache`) marks the run, the way `activeCallbacks` marks a running callback. A run made from that one inherits the mark, so a function the `finalize` block calls is covered. `withFinalize` keeps its signature.

4. **A resume could not continue from here.** This is the question a raise already asks: `StateStack.whyPauseCannotResume`. A pause asks it too. It costs nothing until a pause is requested.

Conditions 2 and 3 go in together. With 3 alone, the pause leaves `finalize` and lands on the held statement of case 2.

Conditions 2 and 3 are one method on the runner, and the debugger's stop (`maybeDebugHook`) calls it too. A pause and a debugger stop ask the same thing: can the run stop at this statement?

### Rule B. A pause that has been taken cannot be swallowed

When `pauseAtStep` takes a pause, it records the signal on the context. Then:

- `Runner.runInScope`, which every runner method uses to run a body, checks when the body ends. If a pause is recorded, it checks for a cancel and then throws the recorded pause. It does this whether the body returned or threw.
- A statement that starts while a pause is recorded throws it, before it looks for a guard trip. `run.interrupt` checks too, so a raise made from a `catch` consults no handler.
- The record is cleared where `runNodeCore`, `runResumeLoop` and `rewind.ts` catch the pause, and where a `RestoreSignal` is caught.

In the example, the helper's `catch` still runs and returns `fallback`. The step that called the helper then throws the pause again, the fallback is discarded, and the host gets the checkpoint that was taken inside `slow`. On the resume the helper runs again and gets `real`.

Why "however the body ended": the reviewer ran three helpers against my first wording, which threw only when the body returned.

| Helper | Today | Throw only on return | Throw either way |
| --- | --- | --- | --- |
| Throws its own error from the `catch` | node fails, pause lost | node fails, pause lost | pauses, then `real` |
| Tries up to 5 times, then throws | `real`, pause lost | node fails: "gave up after 5 attempts" | pauses, then `real` |
| Host pauses, then cancels during the `catch` | `fallback` | returns a pause | throws the cancel |

Rule B covers every `catch` whose step ends. It does not cover a helper with `while (true)` around its `catch`: each attempt is refused and the loop never gives up. The guide will tell authors of such loops to rethrow `RunControlSignal`, which `agency-lang/runtime` exports.

The five catch sites listed in `pause.md` stay. Without them a `try` would log a failure and run its own code before the step throws the pause again.

### The REPL

Its `catch` gets `if (err instanceof RunControlSignal) throw err;`, so it does not print an error for a pause. This changes the caller. The runtime gets no exemption for it.

## Why not make a pause wait while a helper is calling

The issue offers that as the other fix for #1748. A REPL is a helper that is calling for the whole session, so a pause would never land in it.

## What the reviewer ran with all of this built

- The five failures gave the right results. Cases 2 and 3 were right in 10 runs of 10 with a real `sleep`, and case 2 alone in 40 of 40.
- 540 runtime unit tests and eight existing agency-js tests passed, including the six `pause-signal-*` tests.
- A helper's `catch` that pushed to a list did not change the checkpoint.
- An `onThreadEnd` callback ran once, where today it runs at the pause and again on the resume.

The build was removed afterwards. The patch is at `/private/tmp/claude-501/s/630123267039/scratchpad/day2/review-hp/prototype.patch`. It finds a `finalize` block by its scope name, which the real build must not do.

## Steps

One commit each, in this order:

- Conditions 2 and 3, the shared method, and the debugger's use of it. Effort: small, plus one template. Impact: high.
- Condition 4. Effort: one line. Impact: high.
- Rule B, and the REPL's `catch`. Effort: small. Impact: high.
- Condition 1. Effort: small. Impact: medium.
- Tests. Effort: medium.
- Docs. `docs/dev/runtime/pause.md`: the new entries, a section for rule B, and a correction, since it says `pauseAtStep` waits for pending async calls and the code does not. `docs/site/guide/ts-helpers.md`: a helper's `catch` may see a pause pass through, its return value is then discarded, and a retry loop should rethrow `RunControlSignal`. The comments on `releaseGuards` and in `_runGuarded` that describe a pause landing on the held statement. Effort: small.

One PR. It changes what a resume does, so it waits for the owner's review before merging.

## Decisions

- **A pause waits. It is never dropped and never moved into the checkpoint.** This matches every other case in `pause.md`.
- **The debugger's stop is included.** Leaving it out would be an exemption for one caller of the same question.
- **Rule B does not stop a helper's `catch` from running.** The same is true of a halt today, and `tests/agency/ts-helpers/halt-trycatch-cleanup` relies on it.

## Left for separate issues

- **A resumed REPL discards the next line it reads.** A REPL round runs again on a resume. Rule B makes this reachable by a pause.
- **A helper that uses the value of `run.call(fn)` gets the interrupts as a value.** I ran it: nobody is asked, the code after the `interrupt` does not run, and the node finishes with a string made from the interrupt. No pause is involved. My first version of this plan said an interrupt could not be lost by a helper, and that was wrong for this case.

## Risks

- **Not run:** a pause during an `llm()` call whose tool raises, interrupts from a subprocess or a remote run, a pause in a `@validate` function during `llm()`, `restore()` in a helper's `catch`, and the full suite.
- **Condition 1 and branches.** The boolean is set on every stack that `markReentry` reaches. A pause does not land on a branch stack today, so only the root stack's matters. Issue #1046 will need to look at this.
- **Timing in tests.** The fake clock does not drive `sleep`. See the tests below for the way round it.

## Tests

`tests/agency-js/host-pause/`, one program and one driver. For cases 2 and 3 a helper aborts the pause signal and calls `agency.ctx().clock.advance(200)` inside `guard(time: 100ms)`, with `AGENCY_FAKE_CLOCK=1`. The reviewer ran this: both failures appear on main, with no waiting.

1. Answer with a pause already requested, in a call and in a fork: each question is asked once, and the pause lands after it.
2. Resume several times with a signal that is already aborted: the program finishes.
3. A guard that runs out of time with a pause requested inside its block: `ran out of time`, and a pause after the guard.
4. A guard that runs out of time on the resume, rejected by a handler, with a pause requested: the run pauses. (Edit `elapsedMs` in the checkpoint, as `tests/agency-js/guard-trip-after-pause` does.)
5. A `finalize` with a pause requested before it runs, and one that calls a function: `partial answer`, and a pause after.
6. A `debugger()` statement in `finalize` with a debugger attached: `partial answer`.
7. The helper that makes two calls: the pause lands after the helper's step, and the resume finishes.
8. The four helpers with a `catch`: returns a fallback, throws its own error, retries five times, and a cancel during the `catch`.

One unit test in `lib/runtime` for a step that throws a recorded pause.

## Files

1. `tests/agency-js/host-pause/` (program, helper, driver, fixture)
2. `lib/runtime/runner.ts`
3. `lib/runtime/state/stateStack.ts`
4. `lib/runtime/state/context.ts`
5. `lib/runtime/pause.ts`
6. `lib/templates/` `finalizeClosure.mustache` and its generated `.ts`
7. `lib/runtime/guard.ts` (the public method on `TimeGuard`)
8. `lib/runtime/interrupts.ts`, `lib/runtime/node.ts`, `lib/runtime/rewind.ts` (where the signals are caught)
9. `lib/runtime/agencyInterrupt.ts`
10. `lib/stdlib/cli.ts`
11. `docs/dev/runtime/pause.md`
12. `docs/site/guide/ts-helpers.md`
