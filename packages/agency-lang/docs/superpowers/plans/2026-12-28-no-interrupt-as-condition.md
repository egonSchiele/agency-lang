# A call that can raise an interrupt is not a condition

Fixes #1764.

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

## The rule

A call to a function that can raise an interrupt may not be used where the
language reads a value as true or false:

- the condition of `if`, `else if`, `while`, and `if ... then ... else`
- either side of `&&` and `||`
- the operand of `!`
- the guard of a `match` arm

```
if (confirmDelete()) { ... }            // refused
if (ready && confirmDelete()) { ... }   // refused
const ok = !confirmDelete()             // refused
while (askAgain()) { ... }              // refused
```

The message names the function and says what to write:

```
AG3013: 'confirmDelete' can raise an interrupt [my::delete], so its result
cannot be used as a condition: a rejection would count as true. Take the
result first, for example `const allowed = confirmDelete() catch false`,
and test `allowed`.
```

The rule holds inside a handler too. `confirmDelete() with approve` can still
be rejected by a handler further out, and every handler in the chain is asked.

A call that is an argument of another call is not in such a position:
`if (isSuccess(confirmDelete()))` is allowed, and is one of the right ways to
write it.

## How the compiler knows

The type checker already works out, for every function, the effects it can
raise, including through the functions it calls
(`analyzeInterruptsFromScopes` in `lib/typeChecker/interruptAnalysis.ts`). The
warning AG3009, "may throw interrupts but is not inside a handler", reads that
table. The new check reads the same table, in the same file, next to it. It
walks every function and node body, where AG3009 walks only nodes.

## Always on

A program compiled with the type checker off must be refused too. PR #1757
taught us that a rule only the checker enforces does nothing for a program
that turned it off.

Today `runTypecheck` in `lib/compiler/buildSession.ts` returns early when
nobody asked for the checker. It already has a list of findings that are fatal
in any mode (`alwaysFatal`: the platform diagnostic and `unwrapNonResult`).
The change:

- `runTypecheck` always runs the checker. When nobody asked for it, it prints
  and fails on the always-fatal findings only, as it does today when the
  checker runs for the platform check alone.
- The new diagnostic joins `alwaysFatal`.

The builder measures the compile time this adds for a program with the checker
off, on the standard library build, and reports it in the PR. If the cost is
more than a few percent the builder stops and reports instead.

## What the rule does not catch

The table knows functions the compiler can name. It does not know:

- a method call or a function held in a variable: `if (holder.allowed())`
- a function imported from TypeScript

For those the condition is still true after a rejection. AG3009 has the same
blind spot. Closing it needs a check at run time, and that is a separate
decision for the owner, listed here so it is not lost:

> **Proposal, not in this plan.** When the condition of an `if` or a `while`
> evaluates to a failure, the runtime throws: "a failure was used as a
> condition". That covers every callee, and also a function that crashed
> instead of being rejected (`if (loadSettings())` is true today when
> `loadSettings` throws). Its cost is that `if (result)` on a `Result` stops
> working; today that condition is true for a success and for a failure, so
> it tests nothing.

## Decisions

- **The check is by effect, not by type.** A function declared
  `: boolean` that raises has no failure in its declared type, so a rule about
  the type of the condition would not see it.
- **`??` is not in the list.** `preset ?? env("HOME")` reads the left side as
  present or absent, not as true or false, and a failure on the right is the
  value the user asked for.
- **Existing code.** The builder compiles the standard library, the built-in
  agents, the sibling packages and every `.agency` file under `tests/` and
  `packages/examples`, lists each file the rule refuses, and rewrites it. If
  the list is long (more than about twenty files) the builder stops and
  reports the list first.

## Risks

- Programs that compile today stop compiling. That is the point of the rule,
  and the message says what to write.
- Running the checker on every compile may surface slowness or a crash in the
  checker on programs that had it off.

## Tests

- `lib/typeChecker/conditionInterrupts.test.ts`: each position in the rule,
  refused; the allowed forms (`isSuccess(...)`, `catch`, taking the value
  first, an argument of another call); a function that raises only through a
  function it calls; an imported Agency function; a function with no effects
  in a condition, allowed.
- `tests/agency/expectedCompileError/`: one file with the checker off in its
  config, to prove the rule is always on.
- `tests/agency/interrupts/`: the recommended form,
  `const allowed = confirmDelete() catch false`, with a handler that rejects.
  The body must not run.

## Files, largest change first

1. `.agency` files the rule refuses today
2. `lib/typeChecker/interruptAnalysis.ts` and the new test file
3. `lib/compiler/buildSession.ts`
4. `lib/typeChecker/diagnostics.ts`, `diagnosticExplanations.ts`
5. `docs/site/guide/interrupts.md`, the generated diagnostics page
