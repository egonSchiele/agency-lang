# Pausing a run from outside

A TypeScript host can stop a running node at a statement boundary, keep its
state as a checkpoint, and continue it later.

```ts
import { main, isPaused, resumeFromCheckpoint } from "./agent.js";

const pause = new AbortController();
const result = await main({ pauseSignal: pause.signal });
// Elsewhere, while main() runs: pause.abort()

if (isPaused(result.data)) {
  const resumed = await resumeFromCheckpoint(result.data);
}
```

`result.data` is a `PausedCheckpoint`: `{ type: "paused", checkpoint, runId }`.
It is plain JSON, so a host can store it and resume in another process.

## How a pause happens

1. The caller passes `pauseSignal`, a standard `AbortSignal`, to a node export,
   `respondToInterrupts`, or `resumeFromCheckpoint`. The entry runs its body
   under `withExternalSignals` (`lib/runtime/externalSignals.ts`). When the
   signal fires, it sets `execCtx.pauseRequested`. Nothing else happens then.
   A model call or fetch in flight keeps going.
2. Every runner method that starts a statement calls `pauseIfRequested`:
   `step`, `hook`, `pipe`, `thread`, `handle`, `ifElse`, `loop`, `whileLoop`,
   `fork`, and `debugger`. The call comes after `shouldSkip()`
   and before the statement does any work. In `step` and `hook` it also comes
   after the guard-trip raise.
3. If the context is cancelled, `pauseIfRequested` throws the cancel reason.
   If the statement cannot take a pause (see below), it returns and leaves the
   flag set. Otherwise it calls `pauseAtStep` (`lib/runtime/pause.ts`).
4. `pauseAtStep` stamps a checkpoint at this step, logs `checkpointCreated`
   with reason `pause`, clears the flag, and throws `PauseSignal`. It also
   keeps the signal in `ctx.pauseTaken` (see "A helper that catches a pause").
   The step counter has not advanced, so a resume runs this statement.
5. `runNodeCore` and `runResumeLoop` catch the signal and return
   `pausedReturnObject(execCtx, signal)`. That builds the return object and
   pauses the trace writer. No `agentEnd` is emitted, because the run is not
   over.

Handlers are not consulted. A pause is not an interrupt.

`withExternalSignals` detaches both listeners when the body returns or
throws. A controller that outlives the run holds no reference to it.

## Why a thrown signal

A pause has to end the whole run, whatever statement it lands in.
`restore()` already does that by throwing `RestoreSignal`, so `PauseSignal`
shares its base class, `RunControlSignal`.

An interrupt ends one function at a time. The function returns its
`Interrupt[]`, and the call that receives it throws `HaltSignal`, which ends
the statement the call is in. `HaltSignal` has the same base class. See "A call
that pauses stops its statement" in [interrupts.md](./interrupts.md).

Every catch site that must let these signals through tests the base class:

1. The generated catch in every function body (`functionCatchFailure.mustache`).
2. The generated catch in every node body (`typescriptBuilder.ts`).
3. The `catch` in `__tryCall` (`result.ts`), so `try` does not turn a restore
   or a pause into a failed result.
4. Callback errors in `hooks.ts`.
5. The thread-end hook in `runner.ts`.
6. The REPL's `catch` around each turn (`lib/stdlib/cli.ts`).

## A helper that catches a pause

The guide tells people to call Agency functions from Agency. `__call` is still
exported for compiled code, so TypeScript can reach it:

```js
export async function withFallback(fn) {
  const run = currentRun();
  try {
    return await __call(run, fn, { type: "positional", args: [] });
  } catch (error) {
    return "fallback";
  }
}
```

A pause that lands inside `fn` throws `PauseSignal` through this helper, and
the helper's `catch` catches it. The checkpoint already exists by then. If the
program went on with `"fallback"`, the host would never get that checkpoint.

So `ctx.pauseTaken` keeps the signal until the run's loop catches it.
`throwIfPauseTaken` (`lib/runtime/pause.ts`) throws it again in two places:

1. When the body of a step ends (`Runner.runInScope`). This happens whether the
   body returned or threw.
2. When a statement starts, before it looks for a guard trip.

In the example, the helper returns `"fallback"` and the step that called the
helper throws the pause again. On the resume the helper runs again and gets the
real value.

A cancel wins here too: `throwIfPauseTaken` checks for one first.

`pausedReturnObject` clears `ctx.pauseTaken`, and so does `applyRestoreSignal`.
One of them runs wherever a run's loop catches a pause or a restore.

The same helper can catch a `HaltSignal`, when `fn` raises an interrupt that
nobody has answered. The runner is already halted on the interrupts then, so
the value the helper returns is not used, and any call it goes on to make
throws the signal again (`throwIfStopped` in `lib/runtime/call.ts`).

A helper that loops forever around its `catch` never ends its step, so nothing
can throw the pause for it. Such a loop must rethrow `RunControlSignal`.

The nodes `fallback`, `cancelledInCatch`, and `listOfALoop` in
`tests/agency-js/host-pause` cover this section.

## Statements that cannot take a pause

The flag stays set in each of these cases, and the next statement that can take
the pause does.

- A handler function is executing (`StateStack.hasExecutingHandlers()`). A
  handler never pauses, so a checkpoint taken inside one could never be
  resumed; the runtime refuses it here, whatever shape the code has.
- A callback body is executing (`isInsideCallback()` in `hooks.ts`), for the
  same reason. A validator and a hidden-tools function run as callback bodies.
- The runner is on a branch stack, or inside a tool call. Tool calls, forks,
  and parallel blocks run on branch stacks. When a branch raises an interrupt,
  the join point saves the branch's threads and globals and then stamps the
  checkpoint against the parent stack. A thrown pause would skip that join,
  so the pause waits. A pause requested during an `llm()` tool loop lands on
  the node statement after the `llm()` call. Issue #1046 tracks letting a
  pause land inside a branch.
- A guard trip is due at the same step. The trip is raised first, so its
  answer is recorded before the pause lands.
- A guard on the stack is suspended (`StateStack.hasSuspendedGuard()`). The
  stdlib `_guard` holds its guard for the one statement between the end of the
  block and the removal of the guard. A hold is not saved in a checkpoint, so a
  resume there would find a guard that is over its limit and free to trip.
- A `finalize` block is running (`inFinalize` on the `Run`). The block runs
  while an abort is being turned into a value, and `AbortedResult.withFinalize`
  treats anything the block throws as a failed `finalize`. A function the block
  calls is covered too, because its run inherits the mark.
- The resume is still on its way back to where the program stopped
  (`StateStack.isReentering()`). `markReentry` sets this at the start of a
  resume. The first statement to complete with no saved frame still waiting for
  its call clears it. A checkpoint does not hold the answers a person gave, so
  a pause on the way back would lose them and the next resume would ask again.
  A statement of a handler or a callback does not clear the mark, because one
  can run on the way back.
- A resume could not continue from here (`StateStack.whyPauseCannotResume`). In
  `saved ??= save(draft())` both calls are in one step. If the pause landed
  inside `save`, the resume would run the step again and call `draft` a second
  time. So the pause waits for the next statement. A raise asks the same
  question before it asks a person. The node `pauseInSharedStep` in
  `tests/agency-js/host-pause` covers this rule.

Because of the re-entry rule, every resume completes at least the statement it
stopped on. A host that passes an already aborted signal to every resume still
gets to the end of the program.

The debugger's stop is not a pause in this sense. It is an interrupt, raised
through the same path a tool's own interrupt takes, so it lands inside a
branch: the tool loop records it on the branch, the join stamps the shared
checkpoint, and the resume re-enters the branch. Four of the rules apply to it:
a handler, a callback, a suspended guard, and a `finalize` block. Both ask
`canStopHere` (`lib/runtime/pause.ts`). The debugger's stops in the tool loop,
before a model request or a tool call, ask it as well. The other rules do not
apply to it. See `docs/dev/cli/debugger.md`.

## Resume

`resumeFromCheckpoint` (`lib/runtime/interrupts.ts`) takes the whole
`PausedCheckpoint`. It refuses a value with no `runId`, and it keeps that id so
both halves show as one run in statelog.

It calls `runResumeInvocation`, the resume lifecycle it shares with
`respondToInterrupts`. That goes through `restoreForResume`, which checks code
fingerprints and installs the root policy handler and budget from the
`invocation` option. A host that started the run with a per-invocation policy
passes the same one on every resume, as it does for `respondToInterrupts`.

The loop is `runResumeLoop`, so a resumed run can finish, raise interrupts, or
pause again. `resumeFromCheckpoint` accepts no overrides. `rewindFrom` exists
for that, and it does not take the signals.

## Cancel and pause together

`abortSignal` and `pauseSignal` can both be passed, and cancel wins:

- If the abort signal is already aborted when the call starts, the call throws
  `AgencyCancelledError`.
- If the context is cancelled when a statement starts, the statement throws the
  cancel reason before it looks at the pause flag.
- If the abort lands while a call is in flight, such as a `sleep`, the call
  stops and the run unwinds as an `AgencyAbort` with a `userKill` cause.

## Out of scope

Exported functions called through `__invokeFunction` cannot be paused. That
path never enters `graph.run`, so the state stack has no current node id, and
`Checkpoint.fromStateStack` refuses to create a checkpoint.
