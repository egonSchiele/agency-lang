# One check for every call result

Fixes #1763, #1761 and #1759.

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

## The fix

Every call in generated code already goes through two runtime functions,
`__call` and `__callMethod` in `lib/runtime/call.ts`. The check moves there.
When the result of a call is a list of interrupts, the call function halts the
runner of the current step and throws `HaltSignal`. The statement that contains
the call catches the signal and stops. This is what `agency.interrupt()` does
today, so the mechanism is not new. Only the place it is used from is.

The signal leaves the expression from any depth. No position has to be listed,
and a shape added to the language later is covered without anyone remembering
to add a check.

Between functions nothing changes. A paused function still returns its list of
interrupts to its caller, and the caller's `__call` is what stops the caller.

## Rules

1. **A call that paused stops the statement it is in.** `__call` and
   `__callMethod` pass their result through one function, `stopOnInterrupts`.
   It also covers the case the two functions handle today where an argument is
   already a list of interrupts.
2. **Every place the runner runs user code catches the stop.** Today only
   `Runner.step` catches `HaltSignal`. The condition of `if` and `while`, the
   list of a `for`, the options of a `thread`, and a pipe stage run outside a
   step, so each of those catches it too, through one private helper in the
   runner. `Runner.loop` and `Runner.thread` evaluate their list and options
   inside `runInScope`, so that the runner that is halted is this scope's and
   not the caller's.
3. **`try` and `catch` do not turn the stop into a failure.** `__tryCall`
   throws `HaltSignal` on, as it does for a pause.
4. **A function marked destructive is not marked as run by the stop.**
   `markOnThrow` lets `HaltSignal` pass, as it does for a pause.
5. **Code that wants the interrupts as a value says so.** The REPL keeps a
   turn's interrupts to show them later instead of stopping
   (`lib/stdlib/agentReplSession.ts`, `lib/stdlib/cli.ts`). That is a
   different operation from an ordinary call, and it gets its own function,
   `callForOutcome`, which returns the value or the interrupts and stops
   nothing. `__call` is `callForOutcome` followed by `stopOnInterrupts`. The
   two REPL callers use `callForOutcome`. This is not an exemption for them:
   the rule "an ordinary call stops its statement" holds for every caller, and
   a caller that wants something else calls something else.
6. **`run.call(fn)` in a TypeScript helper stops the helper's step.** It goes
   through `__call`, so #1759 is fixed with no code of its own. The guide's
   rule "return what `run.call` gives you unchanged" goes away.

## What is not in this change

- **The compiler's own checks stay.** They also handle a call that was stopped
  by a guard or by Ctrl-C (`AbortedResult`), which runs `finalize` and carries
  a saved draft. Until that half moves to the same place, the generated check
  cannot be deleted. With this change the interrupt half never fires for a
  plain call, because `__call` stops first. A follow-up issue will cover moving
  stopped calls to the same path and then deleting the generated checks. A
  stopped call has the same gap today (`flag && slowCall()`); the next
  statement looks at the abort signal, so the harm is smaller.
- **`fork` and `llm()`** do not go through `__call` and keep their own checks.
  The investigation ran `llm()` with a pausing tool in a variable, a field, an
  object, a bare statement and a `try`, and all of them asked.
- **A rejected confirmation in a condition.** `if (confirmDelete())` runs its
  body after the person says no, because a rejected function returns a failure
  and a failure is truthy. That is a question about failures, not about lost
  interrupts. It has its own issue.

## Decisions

- **The check is in the runtime, not the compiler.** The other design is to
  send method calls through the compiler's existing check. That fixes
  `const a = holder.method()` but not `&&`, `||`, `??`, `+=`, a `catch` with no
  `try`, or #1759, because a check there would have to sit inside an
  expression.
- **A second call in the same statement is refused, not run twice.** In
  `if (loadSettings() && confirmDelete())`, `loadSettings` has finished when
  `confirmDelete` pauses. A resume runs the statement again, which would call
  `loadSettings` a second time. The runtime already refuses this with the
  message "`confirmDelete` paused, and this step called `loadSettings` before
  it" (#1756). That is a loud error at the time of the pause, in place of a
  silent yes. Making the right side of `&&` its own step, so that this shape
  works, is a compiler change for another day.
- **A helper's `catch` around `run.call` runs when the call pauses.** The
  scope still stops, because the runner is halted before the throw. The guide
  already tells helper authors to rethrow run-control signals; `HaltSignal` is
  added to that sentence.

## Risks

- A place in the runner that runs user code and is not in rule 2. The signal
  would then surface as an error named `HaltSignal`, which is loud. The tests
  below put a pausing call in every position the investigation found.
- Standard library TypeScript that calls `__call` and looks at the result.
  `lib/stdlib/store.ts` does so inside a step of `withResumableScope`, which
  catches the signal. The builder must check each caller of `__call`,
  `__callMethod` and `callBlock` in `lib/stdlib` and `lib/serve` and run its
  tests.
- The debugger and the agent REPL were not run with the prototype.

## Tests

- `tests/agency/interrupts/call-positions/`: one file per group of positions
  (conditions, operators, method calls in each assignment target, arguments,
  loops, `match`, casts and `!`, blocks passed to `map` and `fork`), taken from
  the ninety programs. Each case asserts that the handler was used and the
  final value is right. About forty cases; each takes under a second.
- The late-question program: `guard.check()`, then `send()`. `send` must run
  once.
- `tests/agency/ts-helpers/`: a helper that uses the value of `run.call(fn)`.
- Unit tests for `stopOnInterrupts` and `callForOutcome` in
  `lib/runtime/call.test.ts`, and for each new catch in `runner.test.ts`.
- The REPL tests that exist for a turn that stops on an interrupt.

## Files, largest change first

1. `tests/agency/interrupts/call-positions/*`
2. `lib/runtime/runner.ts`
3. `lib/runtime/call.ts`
4. `lib/stdlib/agentReplSession.ts`, `lib/stdlib/cli.ts`
5. `lib/runtime/result.ts`, the destructive tracking file
6. `docs/dev/runtime/interrupts.md`, `docs/site/guide/ts-helpers.md`
