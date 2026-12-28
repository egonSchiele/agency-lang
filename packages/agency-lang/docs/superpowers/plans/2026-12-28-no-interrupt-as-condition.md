# A call that can hand back a rejection is not a condition

Fixes #1764. Revised after the review in
`2026-12-28-no-interrupt-as-condition-review.md`.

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
2. **The runtime throws when a condition is a failure.** A second plan, after
   this one. It covers what the compiler cannot see. It is described at the
   end so the owner can decide on it.

## What changed from the first version of this plan

The review built the first version and ran it on all 2,302 `.agency` files in
the repo. Four things were wrong:

- **It refused 52 places, and none was the bug.** Fifty call a function that
  deals with the rejection itself. `sentinelExists` below always returns a real
  boolean, and the first version refused `if (sentinelExists(dir))` because
  `read` is somewhere beneath it.

  ```
  def sentinelExists(dir: string): boolean {
    const r = read(join(dir, "sentinel.txt")) with approve
    return isSuccess(r)
  }
  ```

- **Both rewrites it suggested are wrong on main.**
  `const allowed = confirmDelete() catch false` asks nobody and runs the body
  (#1763). `isSuccess(confirmDelete())` is false after an approval.
- **It ran the type checker on every compile.** That cost 23% more compile
  time on the standard library, and a `// @tc-ignore` comment turned the rule
  off.
- **It missed programs compiled by `compileSource`,** which is what `run()`
  and agent-written tools use.

## The rule

A call may not be a condition when the function it calls **can hand a
rejection back to its caller**. A function can when:

- its own body has an `interrupt` or a `raise`, or
- it returns the result of a function that can: `return confirmDelete()`, or
  `const answer = confirmDelete()` and later `return answer`, or
- it uses `?` on a call to a function that can.

A function that calls `read` and looks at the result with `isSuccess` does not
hand the rejection back, so it is allowed.

"A condition" means:

- the condition of `if`, `else if`, `while`, and `if ... then ... else`
- the guard of a `match` arm
- the `if` of a comprehension
- the operand of `!`
- either side of `&&` or `||`, when the whole expression is in one of the
  places above

The check looks through parentheses, casts (`f() as boolean`) and pipes
(`x |> f`).

```
if (confirmDelete()) { ... }            // refused
if (ready && confirmDelete()) { ... }   // refused
while (!confirmDelete()) { ... }        // refused
return ready && confirmDelete()         // allowed: the value is returned
if (confirmDelete() == true) { ... }    // allowed, and correct
if (sentinelExists(dir)) { ... }        // allowed
```

The message:

```
AG3032: 'confirmDelete' can raise an interrupt [my::delete]. If the interrupt
is rejected, the call returns a failure, and a failure counts as true here.
Write `confirmDelete() == true` instead.
```

When the effect has no name (a bare `interrupt("sure?")`), the brackets are
left out.

`confirmDelete() == true` is the form to recommend. The review ran six forms
with a person approving, a person rejecting, a handler approving and a handler
rejecting. It is the shortest one that was right in all four, and it never ran
the body by mistake.

The rule holds inside a handler too. `confirmDelete() with approve` can still
be rejected by a handler further out.

`if (raise my::delete(...))` stays allowed. A rejected `raise` ends the
function that wrote it, so the condition is never read.

## How the compiler knows, and where the check runs

`lib/analysis/effects.ts` already answers three questions per function in one
pass over the program, across files: everything it raises, what it raises with
no handler, and the capabilities it needs. "Can it hand back a rejection" is a
fourth question for the same pass.

The check itself is a tree refusal, next to the other always-on rules in
`checkTreeRefusalsOrThrow`. It does not need the type checker, so:

- it costs nothing measurable (0.15 s for all 2,302 files in the review's
  prototype),
- `// @tc-ignore` and `// @tc-nocheck` do not turn it off.

`compileSource` in `lib/compiler/compile.ts` calls its always-on refusals one
by one. It gets a line for this one.

`TypeChecker.check()` calls the same function, as it does for
`loopVariableRefusals`, so the editor shows the error.

## What the rule does not catch

The compiler goes by the function's name. It cannot see:

- the result stored first: `const allowed = confirmDelete()` then
  `if (allowed)`
- a method, an indexed call, or a function in a variable:
  `holder.allowed()`, `fns[0]()`, `const ask = confirmDelete`
- a function parameter, and a partial application
- a function imported from TypeScript
- `confirmDelete() ?? false`, `confirmDelete() != false`,
  `confirmDelete() == false`, `try confirmDelete()`
- a block or function passed to `filter`, `find`, `some` or `every`
- a function that crashes because a call inside it was rejected

Every one of these still takes the wrong branch after a rejection. The review
ran each. This is the reason for the second change.

## Order with the other open change

PR #1767 (a pausing call stops its statement) adds tests that use a pausing
call as a condition, such as `if (ready && load() && confirmDelete())`. This
rule refuses 13 of them. So #1767 lands first. This change then rewrites those
13 as `confirmDelete() == true`, which still tests a pause on the right of
`&&`.

## Tests

- A unit test file beside the check: each position refused; each allowed form;
  a function that passes a rejection along through `return`, through a
  variable, and through `?`; an imported Agency function; a function that
  deals with the rejection, allowed.
- `compileSource` on the #1764 program with the type checker off: refused.
- The same program with `// @tc-nocheck` at the top: refused.
- `tests/agency/interrupts/`: `if (confirmDelete() == true)` with a person
  rejecting, a person approving, and a handler rejecting.

## Files, largest change first

1. The new check and its test file, in `lib/typeChecker/`
2. `lib/analysis/effects.ts`
3. `tests/agency/interrupts/call-positions/*.agency` (the 13 rewrites)
4. `lib/compiler/compile.ts`, and where `checkTreeRefusalsOrThrow` is called
5. `lib/typeChecker/diagnostics.ts`, `diagnosticExplanations.ts`
6. `docs/site/guide/interrupts.md`, `docs/dev/compiler/effect-propagation.md`,
   the generated diagnostics page
7. Doc comments of `gitIsRepo`, `notify` and `removeModel`, three standard
   library functions that return a boolean and hand back a rejection

## The second change: a failure is not a condition

**For the owner to decide.** I recommend it, as the next change.

When a value that is read as true or false is a failure, the runtime throws:

```
A failure was used as a condition. The call was rejected or failed:
<the failure's message>. Compare with `== true`, or check `isFailure` first.
```

This covers everything in the list above, because it looks at the value and
not at the name. It also covers a function that failed for another reason:
`if (loadSettings())` is true today when `loadSettings` throws.

It should break little. The type checker already refuses a `Result` as a
condition (AG2002). The review ran the checker on 2,296 files and none had
that error.

What it costs:

- It changes running programs, not only compiling ones.
- `if`, `while` and match guards are evaluated by the runner, so they are one
  place to check. `!`, `&&` and `||` are plain JavaScript operators in the
  generated code. Checking them means the compiler wraps their operands, which
  changes most generator fixtures.

It is separate because the compile rule is useful alone and is small.

## Also found by the review

`askAndRecord` in `stdlib/toolbox.agency:768` tests `answer != null` after
`question(prompt)`. A rejected `question` is not null, so the rejection is
probably recorded as the user's answer. The reviewer read this and did not run
it. To be checked and filed.
