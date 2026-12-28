# Where a host pause can land (issues #1746 and #1748)

## The problem

A host can ask a run to pause with `pauseSignal`. The run takes the pause at the start of its next statement, unless that statement cannot take one. `docs/dev/runtime/pause.md` lists four kinds of statement that cannot: inside a handler, inside a callback, on a branch stack or in a tool call, and where a guard trip is due.

Five more places cannot take a pause, and today they do. In each one the run then loses a value, loses the pause, or fails on the resume.

I ran each of these on main at `76321af21`. Three give different output from what the issues recorded, because PR #1752 merged since.

### 1. Before the answers to this resume have been used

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

The resume has to run from the start of the node to get back to the `raise`. The pause lands on the first statement on the way, before the `raise` has read its answer. A pause checkpoint does not hold the answers, so the next resume asks again. The fork in the issue does the same with both of its questions.

Nothing runs without approval. The person's answer is thrown away and they are asked twice.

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

Paused 50ms in, five runs out of five:

```
paused at _guard 4
asked: std::guard  A guard exceeded its time budget: 101ms elapsed (limit 100ms). …
threw: Guard exceeded its time budget: spent 100.88 of limit 100
```

With no pause it returns `ran out of time`.

The stdlib `_guard` has one statement between the end of the block and the removal of the guard. The runtime holds the guard for that statement so it cannot trip there (`StateStack.holdGuards`). The comment on `releaseGuards` says "A hold is never serialized". So the pause lands on that statement, the checkpoint forgets the hold, and the resume finds a guard that is over its limit and free to trip. It trips outside the block, where nothing turns the trip into the guard's result.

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

The pause lands on the first statement of the `finalize` block and throws `PauseSignal`. `AbortedResult.withFinalize` (`lib/runtime/abortedResult.ts`) runs the block inside `try`, and its `catch` treats anything thrown as a failed finalize. The value is dropped. The request for a pause was cleared when the signal was thrown, so the pause is lost too.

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

That message is the rule from #1752: a resume runs the step again, and it would make the first call a second time. For an interrupt, the runtime checks this before anyone is asked and refuses the raise. A host pause does not check, so the host gets a checkpoint that cannot be resumed. Neither issue has this case. I found it while testing #1748.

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

Nothing failed. The helper returns its fallback, the program carries on with it, and the host never gets its checkpoint.

## The fix

Two rules.

### Rule A. A pause waits at four more kinds of statement

`Runner.pauseIfRequested` already returns without pausing, and leaves the request set, when the statement cannot take a pause. It gets four more conditions:

1. **An answer given to this resume has not been read.** `respondToInterrupts` hands the context one answer per interrupt. The context records which have been read. While one has not, the pause waits. It then lands on the first statement after the last `raise` has its answer.
2. **A guard on the stack is held.** The stack records which guards `holdGuards` is holding. The record is not saved in a checkpoint, and it does not need to be, because no checkpoint is taken while it is set.
3. **A `finalize` block is running on this stack.** `withFinalize` marks the stack while it runs the block, the way a running handler is marked today.
4. **A resume could not continue from here.** This is the question a raise already asks: `StateStack.whyPauseCannotResume`. A pause asks it too.

### Rule B. A pause that has been taken cannot be swallowed

An interrupt already has this property. When code raises, the runner is marked as halted, and a step that finds its runner halted does not finish, whatever the helper's `catch` returned. A pause has only the thrown signal.

So when `pauseAtStep` takes a pause, it also records the signal on the context. Then:

- A runner step whose body returns normally while a pause is recorded throws the recorded signal, and does not move on to the next step.
- A statement that starts while a pause is recorded throws it too. A helper that calls another function from its `catch` does not get to run it.
- `runNodeCore` and `runResumeLoop`, which catch the signal and build the paused result, clear the record.

In the example, the helper's `catch` still runs and returns `fallback`. The step that called the helper then throws the pause again, the fallback is discarded, and the host gets the checkpoint that was taken inside `slow`. On the resume the helper runs again and gets `real`.

This protects every `catch`, including ones not written yet. `pause.md` lists five catch sites in the runtime that must pass the signal on. They stay as they are. Rule B is what holds when a site is missed, as `withFinalize` was, or when the `catch` belongs to someone's helper.

## Why not make a pause wait while a helper is calling

The issue offers that as the other fix for #1748: a pause waits whenever a helper is inside `run.call`. I am not proposing it for two reasons.

- It exempts one kind of caller. The runtime's own TypeScript calls Agency functions with `__call`, not with the handle, so it would not be covered, and the REPL's `catch` around each turn (`lib/stdlib/cli.ts`) would still swallow a pause.
- It delays a pause for as long as the helper runs.

Rule A's fourth condition already covers the helper that makes two calls. Rule B covers the helper with a `catch`.

## Steps

- Rule A, conditions 2, 3 and 4. Each is one check and a small record or an existing function. Effort: small each. Impact: high, each fixes a wrong result or a failed resume.
- Rule A, condition 1: the context records which answers have been read. Effort: small to medium, because every place that reads an answer must go through one function. Impact: medium, a person is no longer asked twice.
- Rule B. Effort: medium. It touches each runner method that runs a body. Impact: high.
- Tests (below). Effort: medium, because cases 2 and 3 depend on time.
- `docs/dev/runtime/pause.md`: the new entries under "Statements that cannot take a pause", and a section for rule B. One sentence in `docs/site/guide/ts-helpers.md`: a helper's `catch` may see a pause pass through, and its return value is then discarded. Effort: small.

One PR. It changes what a resume does, so it waits for the owner's review before merging.

## Decisions

- **A pause waits. It is never dropped and never moved into the checkpoint.** For case 1 the other choice was to save the unread answers in the pause checkpoint. Waiting is less machinery, and it matches how every other case in `pause.md` is handled.
- **The hold on a guard is not saved in checkpoints.** That would also fix case 2, by making the checkpoint complete. It changes the checkpoint format, and a guard can be suspended for other reasons that must not be confused with a hold. Waiting two statements is cheaper.
- **Rule B does not stop a helper's `catch` from running.** The same is true of a halt today: a helper's `finally` runs when its step halts, and the test `tests/agency/ts-helpers/halt-trycatch-cleanup` relies on it.

## Risks

- **A pause that waits can wait until the run ends.** If an answer is never read, for example it belongs to a branch that is never resumed, condition 1 holds for the rest of the run and the host gets the final result with no pause. The other waiting rules already behave this way. The reviewer should look for an ordinary program where an answer is never read.
- **Rule A is not built.** I ran the five failures. I have not run the fixes. The issue reports a prototype of condition 2 that gave the right result in 30 runs of 30.
- **Timing in tests.** Cases 2 and 3 need a pause to arrive while a `sleep` is in flight. The issue says a test for case 2 needs a controlled clock. The builder should use the fake clock the guard tests already use, if it reaches a real `sleep`, and say so if it does not.
- **Rule B and branches.** A pause does not land on a branch stack today, so a swallowed pause can only come from the root stack. Issue #1046 will let pauses land in branches, and rule B will need to hold there. This plan does not do that work.
- **The debugger's stop** is an interrupt, not a pause, and takes none of these paths. It is not changed.

## Tests

`tests/agency-js/host-pause/`, one program and one driver, a case for each of the five:

1. Answer with a pause already requested, in a call and in a fork: each question is asked once, and the pause lands after it.
2. A guard that runs out of time with a pause requested inside its block: `ran out of time`, and a pause after the guard.
3. A `finalize` with a pause requested before it runs: `partial answer`, and a pause after it.
4. The helper that makes two calls: the pause lands after the helper's step, and the resume finishes.
5. The helper with a `catch`: the run pauses, and the resume returns `real`.

Unit tests in `lib/runtime` for the two records (answers read, guards held), for `pauseIfRequested` returning early under each new condition, and for a step throwing a recorded pause when its body returns normally.

## Files

1. `tests/agency-js/host-pause/` (program, helper, driver, fixture)
2. `lib/runtime/runner.ts`
3. `lib/runtime/state/context.ts`
4. `lib/runtime/state/stateStack.ts`
5. `lib/runtime/pause.ts`
6. `lib/runtime/abortedResult.ts`
7. `lib/runtime/interrupts.ts`, `lib/runtime/node.ts` (where the signal is caught)
8. `docs/dev/runtime/pause.md`
9. `docs/site/guide/ts-helpers.md`
