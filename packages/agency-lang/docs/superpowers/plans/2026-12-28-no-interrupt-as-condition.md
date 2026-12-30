# A call that can hand back a rejection is not a condition

Fixes #1764. This version folds in three reviews, which are beside this file:
`…-review.md`, `…-review-2.md` and `…-review-3.md`. Where a review and this plan
disagree, this plan wins.

## The problem

```
def confirmDelete(): boolean {
  return interrupt my::delete("Delete the files?", { path: "/data" })
  return true
}

node main() {
  if (confirmDelete()) {
    return "deleted"
  }
  return "kept"
}
```

The person is asked and says no. The node returns `"deleted"`. A function
whose interrupt is rejected returns a failure, and a failure is an object, so
the condition is true.

The owner's decision: the compiler refuses such a condition. An interrupt is
not used as a boolean value.

## The fix, in two changes

1. **The compiler refuses the condition** when it can see that the function
   hands a rejection back. This plan.
2. **The runtime throws when a condition is a failure.** A later plan, for the
   owner to decide. It is not built here. See the end.

## The rule

A call may not be a condition when the function it calls **can hand a
rejection back to its caller**. A function can when, outside any block that
has its own return (see below):

- its body has an `interrupt` or a `raise`, or
- it has `return f()` where `f` can. The check reads `return f()` through
  parentheses, casts, pipes, `try`, `with`, either side of `&&`, `||` and
  `??`, and the right side of `catch`, or
- it uses `f()?` where `f` can.

**Blocks with their own return do not count.** A raise, a `return f()` or an
`f()?` inside one of these ends only that block, not the function: a block
passed to a call (`map`, `filter`, `fork`), a `guard { }`, a `parallel { }`
or `seq`, and a handler function. `insideBlock` in
`lib/typeChecker/gotoChecks.ts` already answers "is this inside such a
block". Move it to a place `lib/analysis/bodyFacts.ts` can import, and use
it for all three bullets. A `thread { }` is not such a block: a raise there
does end the function.

**A handler in the function's own body does not make it safe.** These two can
still hand a rejection back, because a handler further out can reject:

```
def inHandle(): boolean {
  handle { interrupt my::delete("?", { path: "x" }) } with approve
  return true
}
def passesOn(): boolean { return confirmDelete() with approve }
```

**A decorator does not change the answer.** A decorated function whose body
raises is refused, although its body becomes a block passed to the decorator.
A decorator that returns `block()`'s result unchanged hands the rejection back,
and the compiler does not read the decorator to find out. So it also refuses a
correct program, where the decorator turns the failure into `false`.

**The compiler does not follow variables.** `const answer = f()` then
`return answer` is not part of the rule. `env` in `stdlib/system.agency`
checks its result with `isFailure` and then returns it, and
`if (env("HOME"))` must compile.

A function that deals with the rejection itself is allowed:

```
def sentinelExists(dir: string): boolean {
  const r = read(join(dir, "sentinel.txt")) with approve
  return isSuccess(r)
}
```

Nodes are not in the table. A call to a node never returns to its caller.

### What "a condition" means

- the condition of `if`, `else if`, `while`, and `if ... then ... else`
- the guard of a `match` arm
- the operand of `!`
- **the left side of `&&` or `||`, wherever the expression is**
- the right side of `&&` or `||`, when the whole expression is in one of the
  places above

The check looks through parentheses, casts (`f() as boolean`) and pipes
(`x |> f`).

```
if (confirmDelete()) { ... }               // refused
if (ready && confirmDelete()) { ... }      // refused
while (!confirmDelete()) { ... }           // refused
confirmDelete() && deleteFiles()           // refused: the left side decides
return confirmDelete() && deleteFiles()    // refused, same reason
return ready && confirmDelete()            // allowed: the value is returned
if (confirmDelete() == true) { ... }       // allowed, and correct
if ((confirmDelete() catch false)) { ... } // allowed, and correct
if (sentinelExists(dir)) { ... }           // allowed
if (interrupt my::delete("?")) { ... }     // allowed: a rejection ends the function
```

### The message

```
AG3032: 'confirmDelete' can raise an interrupt [my::delete]. If the interrupt
is rejected, the call returns a failure, and a failure counts as true here.
Write `(confirmDelete() catch false)` instead.
```

The parentheses are part of the advice. `catch` binds more loosely than
`&&`, so `if (f() catch false && ready)` means `f() catch (false && ready)`
and runs the body when `ready` is false. `== true` is not the advice because
it is always false for a function that returns a string. The guide may show
`== true` as an equal choice for a function that returns a boolean.

When the effect has no name (a bare `interrupt("sure?")`), the brackets are
left out.

## How the compiler knows, and where the check runs

`lib/analysis/effects.ts` already answers three questions per function in one
crawl over the program, across files. "Can it hand back a rejection" is a
fourth.

- **It gets its own field** on `FunctionSymbol`, filled during the crawl from
  the function's own body. It does not reuse `interruptEffects`: the first
  pass of `propagateEffects` overwrites that with everything a function can
  reach, and starting from it would refuse `if (sentinelExists(dir))`. With
  its own field, the order of passes does not matter.
- **It does not use `collectUnansweredFacts`.** That function drops every
  raise and call inside a `handle` block or `with approve`, and this rule
  must keep them.
- The check is a tree refusal, beside the other always-on rules in
  `checkTreeRefusalsOrThrow`. It needs no type checker, so `// @tc-ignore`
  and `// @tc-nocheck` do not turn it off.
- `compileSource` in `lib/compiler/compile.ts` calls its always-on refusals
  one by one, and gets a line for this one.
- `TypeChecker.check()` calls the same function, as it does for
  `loopVariableRefusals`, so the editor shows the error. Unlike that rule,
  this one needs the table, so `TypeChecker` keeps it the way it keeps
  `unansweredEffectsByFunction`.

The first review's `prototype.diff` has most of this code. Drop its handling
of variables and its reuse of `interruptEffects`.

## What the rule does not catch

The compiler goes by the function's name. Each of these still takes the wrong
branch after a rejection, and each is pinned as "allowed" in one table-driven
unit test, so the second change can turn them over one at a time:

- the result stored first: `const allowed = f()` then `if (allowed)`; and
  inside the called function, `const answer = f()` then `return answer`
- a method, an indexed call, or a function in a variable
- a function parameter, and a partial application
- a function imported from TypeScript
- `f() ?? false`, `f() != false`, `f() == false`, `try f()`
- a block passed to `filter`, `find`, `some` or `every`, and the `if` of a
  comprehension, which the parser turns into a `filter` call before this
  check runs
- `return if go then f() else false`, `return match (...) { ... => f() }`,
  and `return guard(...) { interrupt ... }`
- a function that crashes because a call inside it was rejected

## Steps

1. Merge main into the branch. It is on v0.62.0.
2. The field, the crawl, and moving `insideBlock`. Unit tests first.
3. The check, its three call sites, the diagnostic and its explanation.
4. Rewrite the conditions the rule refuses in
   `tests/agency/interrupts/call-positions/`: 12 calls in `conditions.agency`
   and 1 in `loops-and-blocks.agency`. Use `== true`. All of these functions
   return a boolean, `==` binds tighter than `&&`, and
   `ready && confirmDelete() == true` still tests a pause on the right of
   `&&`. No expected result should change. If another change has moved more
   such conditions into `conditions.agency` by the time main is merged,
   rewrite those the same way.
5. Docs.

## Tests

One unit test file beside the check:

- each position refused, including the left of `&&` as a statement, in a
  `const` and in a `return`
- each allowed form, including the message's own `(f() catch false)`
- a function that passes a rejection along through `return f()`, through
  `f()?`, through `return try f()` and `return f() with approve`: refused
- a function whose raise is in its own `handle ... with approve`: refused
- a raise inside `thread { }`: refused
- `return f()` inside a `map` block, and a raise inside `guard { }`,
  `parallel { }` and a `fork` block: allowed
- `if (env("HOME"))`, and a function that checks a result then returns it:
  allowed
- two functions that call each other: refused, and the crawl ends
- the gaps above, as one table
- the message text, with its parentheses

The three places the check runs:

- `compileSource` with the type checker off, on the #1764 program with
  `confirmDelete` in another file (`sourcePath` set): refused
- the `agency compile` path with `// @tc-nocheck` at the top: refused
- `TypeChecker.check()`: reports AG3032

In `tests/agency/interrupts/`:

- `if ((confirmDelete() catch false))` with a person rejecting, a person
  approving, and a handler rejecting
- `(confirmDelete() catch false) && ready` with `ready` false and an
  approval: the body does not run
- `getName() catch false`, where `getName` returns a string, with a person
  rejecting and approving

## Files, largest change first

1. The new check and its test file, in `lib/typeChecker/`
2. `lib/analysis/effects.ts`, `lib/analysis/bodyFacts.ts`,
   `lib/typeChecker/gotoChecks.ts` (where `insideBlock` moves from)
3. `lib/symbolTable.ts`, `lib/compilationUnit.ts`
4. `tests/agency/interrupts/call-positions/*.agency`
5. `lib/compiler/compile.ts`, `lib/compiler/buildSession.ts`,
   `lib/typeChecker/index.ts`
6. `lib/typeChecker/diagnostics.ts`, `diagnosticExplanations.ts`
7. `docs/site/guide/interrupts.md`, `docs/dev/compiler/effect-propagation.md`,
   the generated diagnostics page
8. Doc comments of `gitIsRepo`, `notify` and `removeModel`, three standard
   library functions that return a boolean and hand back a rejection

Give a whole-compile time for the standard library, before and after, in the
PR. The first version of this plan ran the type checker on every compile and
cost 23%; this one should cost close to nothing.

## The second change: a failure is not a condition

**For the owner to decide. Not built here.**

When a value that is read as true or false is a failure, the runtime throws.
It looks at the value and not at the name, so it covers most of the gaps
above, and a function that failed for another reason: `if (loadSettings())`
is true today when `loadSettings` throws.

It does not cover `f() != false` or `f() == false`, where the condition's
value is an ordinary boolean.

It changes running programs, not only compiling ones. `if`, `while` and
match guards are evaluated by the runner, so they are one place to check.
Since #1767 a call on the right of `&&` or `||` compiles to its own `if`. The
case left for the compiler to wrap is a failure on the left, such as
`if (ok && ready)` where `ok` holds a failure.
