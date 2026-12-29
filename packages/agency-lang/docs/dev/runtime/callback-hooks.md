# Callback hooks

Agency lets user code register callbacks for runtime events
(`onFunctionStart`, `onNodeStart`, `onLLMCallStart`, `onToolCallStart`,
etc.) via the stdlib `callback()` function. Callbacks are side-effect
hooks: they run when the event fires and that is it.

## `interrupt` is not allowed in a callback body

The typechecker rejects any `interrupt` statement inside a `callback(...)
{ ... }` body, direct or transitive. See `checkCallbackBodyInterrupts`
in `lib/typeChecker/interruptAnalysis.ts`.

This is the static gate that lets the runtime stay simple. There is no
"callback halts the runner" path, no "callback-stamped checkpoint", no
multi-callback resume orchestration. If you need to pause execution for
user input, put the `interrupt(...)` in the calling node or function.

## `callHook` dispatch

`invokeCallbacks(...)` in `lib/runtime/hooks.ts` is the single dispatcher
that fires every callback for a given hook name. `callHook(...)` is a thin
wrapper over it that omits the `stateStack` override. Both return
`Promise<void>`. Order:

1. Global hooks registered via `registerGlobalHook` (external packages
   like `@agency-lang/mcp`).
2. Innermost stack-frame scoped callbacks (from `callback(...) { ... }`
   blocks inside an open scope).
3. Outer stack-frame scoped callbacks (walking up).
4. Top-level callbacks (registered at module init), in registration
   order.
5. The TS-passed `ctx.callbacks[name]` callback, if any.

Steps 2 through 5 are what `gatherCallbacks` returns, in that order.

All callbacks fire sequentially. A later one still runs when an earlier one
threw a plain JS error, because `fireWithGuard` logs and drops those. A
control-flow signal is different: it propagates and ends the chain. See below.

`ctx` is optional on both functions. When omitted it resolves from the active
ALS frame via `getRuntimeContext()`, which is what every codegen-emitted
`callHook(...)` site does.

`hasCallbackConsumer(ctx, name, stateStack?)` answers "is anyone listening?"
across all five sources. Use it instead of reaching into `ctx.callbacks`
directly, which only sees the TS-passed slot.

Before firing anything, `invokeCallbacks` calls `sendCallbackToParent(name, data)`
(`lib/runtime/callbackForwarding.ts`). Inside a `std::agency` `run()` subprocess
that forwards the event to the parent process, so the parent's callbacks fire for
child events. It is
fire-and-forget, strips functions, and is a no-op outside IPC. The child still
fires its own callbacks. Because a relayed event re-forwards upward, nesting
works automatically.

## `onUsage` and `onLog` are for TypeScript only

`callback("onUsage")` and `callback("onLog")` are refused in Agency code
(`TYPESCRIPT_ONLY_CALLBACKS`), and `registerGlobalHook` does not take them.
The places they are called from have no run to call an Agency body under,
and a body that hears of each log line would log lines of its own.

So they do not go through `callHook`. `tellListener` (`hooks.ts`) calls the
TS-passed function at once, waits for nothing, and turns what it throws
into a warning. `onJobStarted` is told the same way.

**They are set as soon as the run's context exists**
(`setTypescriptOnlyCallbacks`), on a fresh run, a resume and a rewind. A
resume logs its first lines before it restores, and a global variable can
make a paid call. The other TS-passed callbacks are set once the globals are
ready, so they do not fire for the code that sets globals up.

- **`onUsage`** is called at the end of `recordUsageDelta`, the one place
  every charge is counted, before any guard is checked. It is never
  forwarded: each run up the chain counts a child's charge itself, from the
  `invocationUsage` message, and calls its own `onUsage` then.
- **`onLog`** is called by the run's log client. See "Log lines to a
  callback" in `docs/dev/hosting/statelog.md`.

## TS-passed callbacks last for one call

The callbacks a TypeScript caller gives a node live on that call's execution
context. A checkpoint cannot hold functions, so they are not saved, and a
resume builds a new execution context with none. The caller passes them
again on every resume:

```ts
const result = await main({ callbacks });
await respondToInterrupts(result.data, responses, { callbacks });
```

`respondToInterrupts`, `resumeFromCheckpoint`, and `rewindFrom` all take
`callbacks` at the top level of their options, where a node call takes them.
A resume with no callbacks is silent: nothing fails, the caller's hooks are
just not called.

`metadata: { callbacks }` is the older place for them and still works. The
debugger uses it (`lib/debugger/driver.ts`). `withResumeCallbacks` in
`lib/runtime/resumeSetup.ts` folds the top-level option into the metadata at
each of the three entry points, so the rest of the resume path reads one
place. When a caller uses both, both sets fire, the metadata ones first.
The two hooks for one event run inside one function (`composeCallbacks`),
so if the metadata hook throws, the top-level hook for that event is not
called and the error is logged once.

Fixture: `tests/agency-js/resume-callbacks`.

## Errors in callback bodies

`fireWithGuard` catches any JS error thrown by a callback and logs it
via `console.error`. The next callback in the chain still fires.

Two exceptions always re-throw instead: `RestoreSignal` and `AgencyAbort`.
`AgencyAbort` covers both a cancellation and a guard trip. A guard trip raised
inside a callback must reach its owning guard, so logging and dropping it would
be wrong.

A callback written in Agency does not throw when it is stopped. Its compiled
body returns an `AbortedResult`, so `invokeCallback` checks for one and throws
it again as an `AgencyAbort`. A time guard reports its trip once. If the
result were ignored, code after the callback would run past the limit.

### A guard trip inside a callback

```
callback("onThreadEnd") as data {
  const note: string = llm("a note about the thread")
}
```

The type checker keeps `interrupt` out of a callback, but a guard can trip
inside this `llm()` call. Every handler is asked, as for any trip. When no
handler decides, a person can't be asked, because a callback cannot pause. The
trip stops the callback and goes on to the guard, whose block fails. This is the
same for every hook. The summary call of `thread(summarize: true)` runs in an
`onThreadEnd` hook, so it works the same way.

A `try` around the code that fired the callback does not catch the trip. It
belongs to the guard.

### When onThreadEnd fires

`Runner.thread` fires `onThreadEnd` once, when the block ends: at its last
statement, at a `return`, or when it is stopped by an error or an abort. A block
that pauses has not ended. It fires the hook when it ends after the resume. If
the hook ran at the pause, a guard trip in it would replace the question that is
on its way to the person.

Tests: `tests/agency/guards/trip-where-nothing-can-pause.agency` and
`trip-in-thread-summary.agency`. The rule itself is under "A guard trip in code
that cannot pause" in `interrupts.md`.

## Recursion guard

`fireWithGuard` uses an `AsyncLocalStorage`-scoped Set to prevent a
callback that synchronously re-fires its own hook, through a helper
function call, from recursing into itself. Fixture:
`tests/agency/callback-recursion.agency`.

Each `fireWithGuard` call enters its own `_activeCallbacksALS.run(...)`
scope with a freshly-allocated `new Set<object>(inherited)` containing
the parent scope's entries plus the current callback's key. Within
that scope the Set is inherited through `await` boundaries and nested
sync calls, so a synchronous re-fire of the same callback sees its
own key and is skipped. Concurrent sibling branches each enter their
OWN `.run(...)` scope, so parallel fork/tool branches can each fire
the same callback without dropping sibling invocations. ALS state is
live-only — never serialised, automatically released when the scope
exits.

## Codegen-emitted call sites

The compiler emits
`await runner.hook(id, async () => { await callHook({ name, data }) })`
for `onFunctionStart`, `onNodeStart`, `onNodeEnd`, and `onEmit`
(`ts.runnerHookStep`, `lib/backends/typescriptBuilder.ts`). The
`runner.hook` wrapper advances the substep counter, so the hook fires
exactly once across resume cycles. It intentionally skips the debug
hook that `runner.step` calls, because a codegen-emitted hook site has
no user-visible source line and pausing on one would surprise the
debugger user.

`onFunctionEnd` is the exception. It is not a `runner.hook` step. It fires
from the function's `finally` block, guarded by `__functionCompleted`, so it
does not fire when the function halted on an interrupt.

## Parallel-branch callbacks (per-tool firings)

When a callback fires from inside a parallel branch — e.g. the
per-tool `onToolCallStart` / `onToolCallEnd` in `runPrompt`'s tool
loop — `prompt.ts` calls `invokeCallbacks({ ..., stateStack:
branchStack })` so that scoped callbacks registered inside the
branch's frame chain are discovered by `gatherCallbacks`. This is
purely about scope discovery, not interrupt routing.

### Tool completion

`onToolCallEnd` fires when an invoked tool returns successfully, fails,
or is rejected. Its `result` preserves `success(...)`, `failure(...)`,
and raw TypeScript `{ type: "reject", value }` values without unwrapping them.
Plain null or undefined returns use the tool loop's existing
"ran successfully but did not return a value" placeholder.
A thrown error, including an argument-binding error, reaches the hook as
the failure the tool loop creates for it. Handoff tools use the same hooks.

A tool paused on an interrupt has not finished, so it emits no end event
until it resumes and returns or is rejected. Cancellation and guard-aborted
results also emit no end event. A call refused before invocation, such as
an identical retry of a rejected call, emits neither start nor end.

The invoke step stores the outcome and duration in `runnerState`, and the
actual result in the branch. The separate `.end` step fires the callback
once; a resume skips completed steps and can finish a pending end hook
without invoking the tool again. Failure and rejection bookkeeping stays
inside `.invoke`, before the end hook. The batch clears completed branches
at the join.

## `onStream`: which call a chunk came from

Every `onStream` chunk carries `callId`, `threadId` and `threadIdentity`
(`handleStreamingResponse` in `streaming.ts`).

- `callId` is a new `nanoid()` for each streaming model call. A retry
  after `streamInterrupted` and each round of a tool loop are new calls,
  so each gets a new id. A listener uses it to start the text over.
- `threadId` is the call's thread as a slug (`"t0"`), the form
  `currentThreadId()` gives Agency code, so a program can compare it with
  a thread it recorded. `onLLMCallStart` and the prompt events send the
  raw id (`"0"`) instead.
- A `threadId` is unique only among the threads of one thread store. A
  function called as a tool runs on a new, empty store
  (`invokeOnFreshThreadStore`), and its thread numbers start again at 0.
  So a chunk from the main conversation and a chunk from a `thread` block
  inside a tool can both say `"t0"`. `fork`, `parallel` and `async`
  branches share their parent's numbering, so their ids do not collide.
- `threadIdentity` is the same thread's `MessageThread.id` (see
  "Message-thread identity" in `threads.md`), which is unique across
  stores. Agency code reads its own with `currentThreadIdentity()` from
  `std::thread`. A listener that wants one conversation's text compares
  this field, because `threadId` cannot tell the main conversation from a
  subagent called as a tool.
- Streams that run at once deliver as they come, so their chunks
  interleave. There is no lock. Two streams never share a run: every
  branch of a `fork`, `parallel`, `async` or tool dispatch gets its own
  from `runBatch`. A shared run would throw `RunInUseError` on the second
  callback.
- A stream with no listener is read the same way, without delivering, and
  writes nothing to the console. With no `done` it fails with the
  provider's error, as it does with a listener.

## `onCheckpoint`: one statement checkpoint per event

A host that runs long jobs needs a checkpoint between yields, so a run
that dies mid-way can be resumed from its last statement. Without one,
the host can only go back to the run's last pause or interrupt.
`onCheckpoint` gives it that through the ordinary callbacks channel. The
payload is `{ runId, checkpoint }`. The host stores it and later calls
`resumeFromCheckpoint({ type: "paused", checkpoint, runId }, { callbacks })`.

Where it fires. `debugStep` (`lib/runtime/debugger.ts`) builds a
`Checkpoint` for every statement the runner reaches, hands it to the
trace writer, and then fires this hook if `hasCallbackConsumer` says
anyone is listening. The runner's gate for "take a checkpoint at this
step" (`recordsStepCheckpoints` in `lib/runtime/runner.ts`) has three
reasons: a debugger, a trace writer, or an `onCheckpoint` consumer. A
run with none of the three builds no statement checkpoints, as before.

Only the top-level stack is reported. A statement inside a fork, a
parallel block, or a tool call runs on a branch stack, and a checkpoint
taken there cannot be re-entered from outside. This is the rule a pause
follows (`pause.md`). Such statements report nothing; the next
top-level statement does. A statement the run cannot stop at, such as
one inside a `finalize` block or the one `_guard` runs while its guard
is held, reports nothing either (`canStopHere` in
`lib/runtime/pause.ts`).

The payload is `Checkpoint.toJSON()`, which is plain JSON: a scoped Agency
callback in a frame is a function ref. A host can `JSON.stringify` it, and
`resumeFromCheckpoint` revives the refs on the way back.

The checkpoint a pause returns and the checkpoint an interrupt carries
are not reported here; both already reach the host inside the run's
result.

Not forwarded from a subprocess. A `std::agency` `run()` child inherits
its parent's run id. A forwarded child checkpoint would carry the job's
run id and the child program's stack, and a host that stored it as the
job's latest state would resume the parent into the wrong program. So
`onCheckpoint` is on `NON_FORWARDABLE_CALLBACKS`.

Errors. Like every hook, a callback that throws is logged and dropped by
`fireWithGuard`. The runtime does not know that a host failed to store a
checkpoint; the host must record that itself.

`onTrace` is a different hook. It is declared with a trace-line payload
and never dispatched. Wiring it would give a host trace-file lines, not
a checkpoint.
