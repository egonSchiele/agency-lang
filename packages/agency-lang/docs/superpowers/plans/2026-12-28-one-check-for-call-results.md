# One check for every call result

Fixes #1763 and #1761. Revised after the review in
`2026-12-28-one-check-for-call-results-review.md`.

## The problem

When a function pauses on an interrupt, the call returns a list of interrupts.
The code around the call has to notice that and stop. Today the compiler writes
that check per statement shape: `x = f()`, a bare `f()`, and `x = try ...`.
Other shapes have no check, so the list of interrupts is used as an ordinary
value and nobody is asked.

```
def confirmDelete(): boolean {
  return interrupt my::delete("Delete the files?", { path: "/data" })
  return true
}

node main() {
  const ready = true
  if (ready && confirmDelete()) {
    print("deleting the files")
  }
}
```

This prints `deleting the files` on main. The list of interrupts is truthy.

A method call (`holder.method()`, `fns[0]()`, `maker()()`) has no check in any
position. Ninety small programs that lose an interrupt are saved with the
investigation, in
`/private/tmp/claude-501/s/630123267039/scratchpad/day3/call-results/findings.md`.

## The fix has two halves

**Half 1: the check moves into the runtime.** Every call in generated code goes
through `__call` or `__callMethod` in `lib/runtime/call.ts`. When the result is
a list of interrupts, the call function halts the runner of the current step
and throws `HaltSignal`. The statement that contains the call catches it and
stops. A call is covered wherever it sits in an expression.

**Half 2: a call that can pause gets a statement of its own.** A resume runs
the paused statement again from its start. So a statement may hold only one
call that can pause, or the calls before it run twice. The compiler already
lifts nested calls onto their own lines for this reason
(`docs/dev/compiler/hoist-calls.md`). It leaves out the right side of `&&`,
`||`, `??` and `catch`, because that side must not run when the left side
decides. This change lifts those too, behind an `if`:

```
const ok = ready && confirmDelete()
```

becomes

```
let __hoist_0 = ready
if (__hoist_0) {
  __hoist_0 = confirmDelete()
}
const ok = __hoist_0
```

Half 1 alone is not enough. The reviewer ran
`if (ready && load() && confirmDelete())` with only half 1: `load` runs,
nobody is asked, and the files are deleted, because the runtime rejects a
second pausing call in a statement and a rejection is truthy. With both halves
the person is asked and `load` runs once.

Between functions nothing changes. A paused function still returns its list of
interrupts to its caller, and the caller's `__call` is what stops the caller.

## Rules

1. **A call that paused stops the statement it is in.** `__call` and
   `__callMethod` become thin wrappers: each works out the result with no
   check, then passes it through `stopOnInterrupts`. No `return` inside them
   can skip the check, because there is one `return` in each.
2. **`HaltSignal` is a `RunControlSignal`.** Every `catch` that must let a
   pause through already tests that class: `try`, the generated catch in every
   function and node, the destructive-region mark, and the retry helper in the
   guide. They then let this stop through with no change of their own.
3. **Every place the runner runs user code outside a step catches the stop.**
   These are the condition of `if` and `while`, the list of a `for`, the
   options of a `thread`, and a pipe stage. One private helper in the runner,
   `stoppable(id, fn)`, does it. The helper also adds the statement's id to the
   runner's path while it runs. Without that, two conditions in one body share
   the key under which a TypeScript raise saves its answer, and the first
   approval answers the second question. `Runner.loop` and `Runner.thread`
   evaluate their list and options inside `runInScope`, so the runner that is
   halted is this scope's and not the caller's.
4. **Once a step has stopped, it makes no more calls.** If code in the step
   catches the signal and calls again, `__call` throws the signal again. A
   pause already behaves this way (`throwIfPauseTaken`).
5. **The right side of `&&`, `||`, `??` and `catch` is lifted when it contains
   a call.** `lib/preprocessors/hoistCalls.ts` does the lowering shown above,
   and `lib/preprocessors/hoistPositions.ts` tells the type checker about the
   new positions. The right side still does not run when the left side decides.
6. **A goto's arguments are worked out before the node's frame is released.**
   Today `return other(ask())` releases the frame first, so a pause in the
   argument has no frame to come back to and the node runs again from the top.
7. **Code that wants the interrupts as a value says so.** The REPL keeps a
   turn's interrupts to show them later instead of stopping
   (`callBridgeFn` in `lib/stdlib/cli.ts`, and `lib/stdlib/agentReplSession.ts`).
   That is a different operation from an ordinary call. It gets its own
   function, `callForOutcome`, which returns the value or the interrupts and
   stops nothing. `__call` is `callForOutcome` followed by `stopOnInterrupts`.
   The rule "an ordinary call stops its statement" has no exemption; a caller
   that wants the other operation names it. `AgencyFunction.invoke` already
   does this for an Agency function, but these callers are also given plain
   JavaScript functions, so they cannot use it. **The name `callForOutcome` is
   new and is for the owner to approve in the PR.**

## What is not in this change

- **The TypeScript helper calls `run.call`, `run.interrupt` and
  `agency.interrupt`.** The owner has decided to remove them; that is the next
  change. So this plan does not fix what only they can reach: `run.call` in a
  scope body outside `s.step` (#1759 stays open until the removal), and two
  calls in `Promise.all`. Rules 2, 3 and 4 are cheap and are kept anyway,
  because without them this change would make a helper worse than it is on
  main.
- **The compiler's own checks stay.** They also handle a call stopped by a
  guard or by Ctrl-C (`AbortedResult`). The interrupt half of the generated
  check only halts and returns, so skipping it loses nothing. A follow-up issue
  covers moving stopped calls to the same path and deleting the generated
  checks.
- **`fork` and `llm()`** do not go through `__call` and keep their own checks.
- **A rejected confirmation in a condition** is #1764. The owner has decided
  that the compiler will refuse an interrupting call used as a condition. That
  is its own change.

## Decisions

- **The check is in the runtime, not the compiler.** Sending method calls
  through the compiler's existing check would fix `const a = holder.method()`
  but leaves every position the compiler does not lift, and the next position
  someone adds.
- **The lowering is in this change, not a later one.** Without it the example
  in #1763 still deletes the files once a second call is in the condition.
- **`leftover-frame` fixtures change.** Three cases put `stamp()` on the right
  of `??` to reach the "this step called X before it" refusal. With the
  lowering those programs ask and finish. The builder gives those cases a shape
  that still reaches the refusal, or says in the PR that none exists.

## Risks

- A place in the runner that runs user code and is missing from rule 3. The
  reviewer read `match`, `handle`, fork setup, guards, decorators, `finalize`
  and found none, but did not run callbacks or a default parameter value.
- The lowering changes generated code for every `&&`, `||`, `??` and `catch`
  with a call on the right. The reviewer measured sixteen unit tests that
  state the old shape. Two of them check when the destructive flag is set; the
  builder must confirm no path makes the call before the flag is set.
- Source maps and the debugger's line stops for lowered expressions were not
  checked.

## Tests

`tests/agency/interrupts/call-positions/`, taken from the saved programs. Each
case asserts that the handler was used and the final value is right.

- One pausing call in each position: conditions, operators, method calls in
  each assignment target, arguments, loops, casts and `!`, blocks passed to
  `map` and `fork`.
- Two calls in one condition where the second pauses:
  `ready && load() && confirmDelete()` and
  `ready && (isAdmin() || confirmDelete())`. `load` must run once.
- The right side is not called when the left side decides.
- A `for` whose list pauses and whose body pauses.
- A goto argument that pauses after a statement with a side effect.
- `match` on a pausing call with two compared arms.
- `guard.check()` then `send()`: `send` runs once.
- Two `if` statements in a row whose conditions raise from TypeScript, with a
  handler that rejects the second. The handler must be called for both.
- The guide's `withRetry` helper around a function that pauses.
- Stepping the debugger into a call on the right of `&&`.

Also: unit tests for `stopOnInterrupts` and `callForOutcome` in
`lib/runtime/call.test.ts`, for `stoppable` in `runner.test.ts`, and for the
lowering in `hoistCalls.test.ts`. `tests/agency-js/agent-repl` must pass; it
hangs without rule 7.

## Files, largest change first

1. `tests/agency/interrupts/call-positions/*`, generated-code fixtures
2. `lib/preprocessors/hoistCalls.ts`, `hoistPositions.ts` and their tests
3. `lib/runtime/runner.ts`
4. `lib/runtime/call.ts`
5. `lib/backends/typescriptBuilder.ts` (goto arguments)
6. `lib/stdlib/agentReplSession.ts`, `lib/stdlib/cli.ts`
7. `lib/runtime/haltSignal.ts`
8. `docs/dev/runtime/interrupts.md`, `docs/dev/compiler/hoist-calls.md`
