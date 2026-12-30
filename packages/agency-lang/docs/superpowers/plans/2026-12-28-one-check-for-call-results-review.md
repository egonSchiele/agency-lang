# Review: one check for every call result

Plan reviewed: `docs/superpowers/plans/2026-12-28-one-check-for-call-results.md`

## Verdict

Moving the check into `__call` and `__callMethod` is right. It fixes method
calls, and handlers, guards, locks and threads all behaved correctly under the
thrown signal in the programs I ran.

The plan should change before it is built, for two reasons.

1. As written, it adds a new silent yes. A question from a TypeScript helper in
   an `if` is answered with the answer to the previous question. The person is
   not asked, and a handler that would reject is not called (finding 1).
2. The example in #1763 still deletes the files if one more call is added to the
   condition (finding 2). The plan says the runtime refuses this loudly. It
   does not.

The change I recommend is to do the compiler work the plan leaves for "another
day" now: turn `a && f()`, `a || f()` and `a ?? f()` into statements. I built
it. It is about 45 lines in `lib/preprocessors/hoistCalls.ts`, on the pattern
already used there for the `?` operator. It fixes findings 2, 4, 5, 7 and 8.

## How I tested

Three builds, the same programs on each:

- **main**: `c27674d73`. For the programs, this was main's `call.js`, `result.js` and
  `runner.js` swapped into the first prototype's build. Those are the only files
  that prototype changes.
- **first prototype**: the patch the plan is based on, unchanged.
- **second prototype**: my version, saved at
  `/private/tmp/claude-501/s/630123267039/scratchpad/day3/review-call/prototype-v2.diff`.

Each program was compiled and then run by a small script. The script calls
`main()`, prints `ASKED:` for each question, approves it, passes the checkpoint
through JSON, and prints `RETURNED:` at the end. It gives up after eight
questions. The commands were:

```
node dist/scripts/agency.js compile scratch-review-call/a/a06_two_ifs_ts.agency
node scratch-review-call/drive.mjs scratch-review-call/a/a06_two_ifs_ts.js
```

The scratch folder is deleted, as asked. All output is in
`/private/tmp/claude-501/s/630123267039/scratchpad/day3/review-call/`, in files
named `a-main.log`, `a-proto.log` (first prototype), `a-v2.log` (second), and so
on for batches `a` to `e`. Batch `h` ran on the second prototype only.

In the programs below, `ask()`, `askTrue()` and `askList()` are Agency functions
that raise an interrupt and then return a value. `bump("payment")` is a
TypeScript function that prints how many times it has run.

## Findings I ran, most serious first

### 1. One approval answers a later question, and a rejecting handler is not called

`tsConfirm` is a TypeScript helper that calls `run.interrupt(...)` and returns
whether it was approved.

```
if (flag && tsConfirm("first: read the file?")) {
  log.push("read")
}
if (flag && tsConfirm("second: delete the disk?")) {
  log.push("deleted")
}
```

First prototype (`a06`):

```
ASKED: first: read the file?
  [tsConfirm first: read the file? -> approve]
  [tsConfirm second: delete the disk? -> approve]
RETURNED: ["read","deleted"]
```

The second question was never shown. `while (n < 3 && tsConfirm("round?"))`
asks once and runs three rounds (`a07`).

With a handler that rejects `"delete?"` around two such `if` statements (`d06`),
the handler is called for `"read?"` and never for `"delete?"`, and the program
returns `["read","deleted"]`. CLAUDE.md calls a skipped handler a critical
issue.

On main all three programs crash with `Runner halted by agency.interrupt()`. So
the plan turns a crash into an approval nobody gave.

**Cause (read).** `run.interrupt` saves its answer under a key made from the
runner's step path. `ifElse`, `whileLoop`, `loop`, `thread` and `pipe` evaluate
their condition, list, options or stage without adding their own id to that
path. Every condition in one body therefore shares one key, and a saved answer
is returned before any handler is asked. Rule 2 of the plan catches the signal
in these places, and that is what makes the shared key reachable.

**Change to the plan.** Rule 2 should say that the private helper also adds the
statement's id to the path while it runs the condition, list, options or stage.
In the second prototype this is `stoppable(id, fn)` in `runner.ts`. All three
programs then ask every question, and the handler rejects the delete.

### 2. The example in #1763 still deletes the files when another call comes first

```
if (ready && load() && confirmDelete()) {
  print("deleting the files")
  return "deleted"
}
```

First prototype (`d04`), the same as main:

```
  [load ran, time 1]
deleting the files
RETURNED: "deleted"
```

Nobody is asked and nothing is logged. `if (ready && (isAdmin() ||
confirmDelete()))` does the same (`d05`). That is an ordinary way to write a
permission check.

The plan says the #1756 refusal is "a loud error at the time of the pause, in
place of a silent yes". It is not an error. The refusal **rejects** the
interrupt. `confirmDelete` then returns a failure, a failure is truthy, and the
body runs.

The plan's own example is also wrong. `if (loadSettings() && confirmDelete())`
is not refused, because the compiler already lifts the left side onto its own
line. It asks, and runs the first call once (`a09`). The refusal needs both
calls to be right of an operator.

**Change to the plan.** Lower the three operators in this change. `a && f()`
becomes:

```
let __hoist_0 = a
if (__hoist_0) {
  __hoist_0 = f()
}
```

With that, `d04` and `d05` ask, and each call runs once. The right side is still
skipped when it should be: `no && ask()`, `yes || ask()` and `some ?? ask()` ask
nothing (`h02`). `flag && ask() with reject` still rejects (`h01`).

If this stays out of scope, #1763 must stay open, and the plan must say that
these programs still act without asking.

### 3. The agent REPL hangs, and its test catches it

`tests/agency-js/agent-repl` passes on main in 32 seconds. On the first
prototype it printed nothing for over four minutes and I stopped it. On the
second prototype it passes in 34 seconds.

The first prototype does not contain rule 5, so this shows that rule 5 is
required. The unit tests did not notice: all 8,315 that I ran in `lib/runtime`,
`lib/stdlib` and `lib/backends` passed.

**Change to the plan.** Name `tests/agency-js/agent-repl` as the test that must
pass. The plan says "the REPL tests that exist for a turn that stops on an
interrupt"; I found no unit test in `agentReplSession.test.ts` for that.

### 4. Some programs ask the same questions forever

```
for (x in nothing ?? askList()) {
  const w = ask()
  log.push("${x} ${w}")
}
```

First prototype (`a04`): `list?`, `go?`, `list?`, `go?`, until my limit of eight.
The list is evaluated again on every resume, so its question is raised again and
the answer to `go?` is lost. `thread(label: flag && ask()) { out = askB() }`
does the same (`a05`).

`return last(flag && ask())`, where `last` is a node and an earlier statement
has already paused, asks `go?` forever (`d02`).

On main these lose the first question and do not loop.

**Fix.** The lowering from finding 2 gives the question its own step. All of
these then ask once per question and finish.

### 5. A `goto` argument that pauses runs the node again from the top

```
node main() {
  const flag = true
  bump("payment")
  return last(flag && ask())
}
```

First prototype (`d01`): `payment` runs once before the question and once after
it. On main it runs once and the question is lost.

**Cause (read).** The compiler emits `__run.stack.release(__stack)` before the
arguments, so the checkpoint has no frame for the node.

**Fix.** The lowering is enough for this program. I also changed
`typescriptBuilder.ts` to work the arguments out before the release, so that no
argument can hit this. That second change alters four goto fixtures.

### 6. The retry helper from our own guide never stops

`docs/site/guide/ts-helpers.md` shows `withRetry`, which rethrows
`RunControlSignal` and retries everything else. `HaltSignal` is a plain `Error`,
so on the first prototype the helper retries the pause forever. The person is
never asked, and the code before the interrupt runs each time (`c01`, stopped by
my cap after five). On main it asks once and returns `"yes"`, so this is a
regression.

A helper that tries three times (`b01`) runs the callee three times before
asking.

**Change to the plan.** Make `HaltSignal` extend `RunControlSignal`. The guide's
advice is then already correct, and rules 3 and 4 need no code, because
`__tryCall` and `markOnThrow` already pass that class on. The generated catch in
functions and nodes passes it on too. With a plain `Error`, that catch turns an
uncaught signal inside a function into a failure value, so the "Risks" section
is wrong to call it loud (read).

### 7. A plain TypeScript function in the same condition runs twice

`if (flag && bump("payment") > 0 && askTrue())` runs `payment` before the
question and again after it (`a08`). The plan says such a call is "refused, not
run twice". The refusal only knows about Agency functions, which have frames.
The lowering fixes it.

### 8. `match` takes the wrong arm

```
return match(flag && ask()) {
  "no" => "a"
  "yes" => "b"
  _ => "c"
}
```

`ask` returns `"yes"`. The first prototype asks and returns `"c"` (`a03`). The
compiler copies the matched expression into each arm's condition, so the second
arm calls `ask` again and is refused. The lowering makes it return `"b"`.

The plan's test list includes `match`. That test needs at least two compared
arms, or it will pass while this is broken.

### 9. A helper that catches the stop can carry on making calls

```ts
try { await run.call(ask); } catch {}
return await run.call(act);
```

First prototype (`b03`): `act` runs, then the person is asked, then `act` runs
again.

**Change to the plan.** `__call` and `__callMethod` should throw `HaltSignal`
again when the current step has already stopped on interrupts. A pause already
works this way (`throwIfPauseTaken`). In the second prototype `act` runs once,
after the answer. A helper that calls `run.interrupt` after swallowing the stop
still raises its own question (`d07`); I did not close that.

### 10. `run.call` in a scope outside `s.step` still returns interrupts as a value

`withResumableScope(async (s) => { const v = await run.call(fn); ... })` puts
the list of interrupts into the returned string on all three builds (`a17`). The
run a scope body gets has no `runner`, and the prototype returns the value
unchanged when there is none. So #1759 is only partly fixed.

**Change to the plan.** Say what happens with no runner. I suggest an error that
tells the author to use `s.step(...)`. Returning the interrupts silently is the
bug this plan exists to remove.

### 11. `f() catch ask()` is still refused silently

When `f` fails and `ask` pauses, the value is the refusal failure (`b10`), on
all three builds. The lowering I wrote does not cover `catch`. The same method
would work. Otherwise it should be listed as not fixed.

### 12. A sibling call keeps running after the stop

In `Promise.all([run.call(ask), run.call(slow)])` the throw ends the wait at
once, so the person is asked while `slow` is still running. `slow`'s payment
then runs twice (`c03`, both prototypes).

This changes one existing fixture. `tests/agency-js/leftover-frame` fails on both
prototypes and passes on main, because in its case `onePauses` `"stamped a"` is
recorded once where the fixture has it twice. That the early stop is the cause
is my reading, from the order of the output in `c03`. The guide already says
this pattern is not supported, so I would update the fixture and add a sentence
to the guide.

### 13. The prototype misses one return of `__callMethod`

Its last line, `return callPlain(...)`, is not checked (read). Rule 1 covers it in
words. Making `__call` and `__callMethod` thin wrappers, as rule 5 describes,
closes it with no return to forget.

### 14. Stepping in the debugger

I stepped through two programs in a scratch test.

`if (ready && allowed())`, where `allowed` returns `false`: on main the body
runs, because the debugger's stop inside `allowed` is itself a truthy list of
interrupts. Both prototypes skip the body. The plan fixes this, and it deserves
a test.

`if (ready && (isAdmin() || allowed()))`, where only `allowed` returns `true`:
the first prototype fails with "`allowed` paused, and this step called `isAdmin`
before it". The program has no interrupts at all. The second prototype runs it
correctly. Main also returns the right answer, which may be luck, given the
first program.

## The callers of `__call` (read)

The plan asks the builder to check `lib/stdlib` and `lib/serve`. I read them:

- **Need `callForOutcome`:** `agentReplSession.ts:60` and `cli.ts:50`
  (`callBridgeFn`, used for `onSubmit` and for `status`).
- **Fine as they are:** `store.ts:197` (inside a step), `markdown.ts:132`,
  `concurrency.ts:12`, `learnedFunction.ts:24`, `agency.ts:424` and `:426`.
- **Fine, but missing from the plan:** `thread.ts:826` (`_runGuarded`). The
  thrown signal reaches its `catch`, which removes the guards. I ran this in a
  fork: a 400 ms limit still trips after the resume (`c04`, the same as the
  checked form in `c05`).
- `lib/serve` has no caller.

`callForOutcome` is a new name. An Agency function already has one for this:
`AgencyFunction.invoke` returns the interrupts. `callBridgeFn` also receives
plain JavaScript functions, so it cannot use `invoke` directly, and I think the
new function is justified. The name is for the owner to approve.

## Leaving the compiler's checks in place

I agree with this. The interrupt half of the generated check only halts and
returns. It saves nothing, so skipping it loses nothing (read). The tests below
also passed with both in place.

## What the lowering costs

- `lib/preprocessors/hoistPositions.ts` tells the type checker which positions
  are lifted. It must change with the lowering. The type checker uses it to
  refuse a checked cast, `?` or `async` on the right of `&&`, and some of those
  refusals could then be dropped.
- On the second prototype 16 unit tests fail out of 9,076 in `lib/runtime`,
  `lib/stdlib`, `lib/backends`, `lib/preprocessors` and `lib/debugger`:
  - Eight in `hoistPositions.test.ts` and `hoistCalls.test.ts` state that the
    right side is not lifted.
  - Five are generated-code fixtures: four with a goto, and `euler-0004`, which
    has `&& isPalindrome(...)`.
  - Two are copies of one destructive test that expects the flag to be set
    before the first `runner.ifElse(`. The flag is now set later, inside the
    new `if` (read). Check that no path makes the call before setting it.
  - One was a mistake in my prototype: it read `run.runner` before the check
    for a missing run. The saved patch has the fix, and that test file passes.

## Test runs

| Run | main | first prototype | second prototype |
|---|---|---|---|
| Unit tests | not run | 8,315 passed, 0 failed (three folders) | 9,049 passed, 16 failed (five folders, causes above) |
| 18 related `tests/agency` folders | not run | 717 of 718 | 718 of 718 |
| `tests/agency-js`, 61 related folders | the two failures only | 59 of 61 | 59 of 61 |
| `tests/agency-js/agent-repl` | passes | hangs | passes |

Failures on the first prototype:

- `tests/agency/interrupts/interrupt.test.json`, node `bar`: a real model was
  asked to add 2 and 2 and answered `4`, and the judge wanted a sentence. The
  node has no interrupt. The same test passed on the second prototype, so I put
  it down to the model.
- `tests/agency-js/try-argument-llm`: a real model's wording differs from the
  fixture. It fails on main too.
- `tests/agency-js/leftover-frame`: finding 12.

Failures on the second prototype:

- `tests/agency-js/try-argument-llm`: the model's wording, as above.
- `tests/agency-js/leftover-frame`: finding 12, plus three cases that call
  `stamp()` on the right of `??`. The fixture expects the #1756 refusal there.
  With the lowering they ask and finish, so the fixture has to change. Those
  cases need a new program shape if the refusal is still to be tested.

## Tests the plan should add

The plan's cases have one pausing call per statement. Every serious finding here
needs two of something. Please add:

1. Stepping the debugger into a call in an `&&` condition.
2. Two `if` statements in a row whose conditions raise from TypeScript, with a
   handler that rejects the second.
3. A `while` condition that raises from TypeScript on each round.
4. Two calls in one condition, where the second pauses: `ready && load() &&
   confirmDelete()` and `ready && (isAdmin() || confirmDelete())`.
5. A `for` whose list pauses and whose body pauses.
6. A goto argument that pauses after an earlier statement with a side effect.
7. `match` with at least two compared arms.
8. The guide's `withRetry` around a function that pauses.
9. The right side is not called when the left side decides.

## Weighing the TypeScript helper findings

Findings 6, 9, 10 and 12 need a hand-written TypeScript helper. Findings 6 and 9
cost one line and one small check. Findings 10 and 12 could be an error message
and a sentence in the guide. Finding 1 also needs a helper, but it skips a
handler, so I would not defer it. Findings 2, 4, 5 and 8 need only Agency code.

## Wording

- "That is a loud error at the time of the pause": wrong, see finding 2.
- "`agency.interrupt()` does [this] today, so the mechanism is not new": it is
  new for conditions, lists, options and pipe stages, where main crashes.
- "No position has to be listed": rule 2 then lists positions. The list looks
  complete to me (read), and it is still a list that a new `Runner` method has
  to join.

## What I did not check

- A host pause landing inside a condition.
- Callbacks: my test program was faulty and showed nothing.
- The debugger beyond those two small programs.
- A default parameter value that contains a pausing call: my program did not
  produce a usable result.
- `agency serve` and subprocesses, apart from the existing test folders above.
- Rejecting in each position. A rejected confirmation still runs the body
  (`b22`, `c06`). That is #1764, which the plan sets aside.
- The rest of the `tests/agency` suite, and the sibling packages.
- What the lowering does to source maps, or to the size and speed of generated
  code.
