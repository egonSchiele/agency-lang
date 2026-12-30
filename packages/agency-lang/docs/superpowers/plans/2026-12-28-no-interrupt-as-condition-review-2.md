# Second review: a call that can hand back a rejection is not a condition

Reviews the revised `2026-12-28-no-interrupt-as-condition.md` at `59810f31c`.
The first review is `2026-12-28-no-interrupt-as-condition-review.md`.

## Verdict

The approach is right, and the new rule is much better than the first one. Fix
these before building:

1. **The rule refuses `if (env("HOME"))`, which is correct code.** Drop the
   part of the rule that follows variables.
2. **The message gives advice that breaks some programs.**
   `env("HOME") == true` is always false. Suggest `catch false`, which works on
   main now.
3. **The plan refuses the `if` of a comprehension but allows a block passed to
   `filter`.** The compiler cannot tell these apart where the check runs.
4. **The second change does not cover everything the plan says it covers.**

I applied the first review's prototype to current main (`a7816f2c5`, v0.63.0)
and ran it. "Ran" means I ran it. "Read" means I only read the code. In the
tables, a person answers the interrupt, and `RAN` means the body ran.

What I confirmed (ran):

- The narrow rule refuses 13 conditions in the repo's 2,314 `.agency` files.
  All 13 are in the tests from #1767, as the plan says.
- `confirmDelete() == true` is right in an `if`, on the right of `&&`, and in a
  match guard.
- AG3032 is still free (read).

---

## High

### 1. The rule refuses `if (env("HOME"))` (ran)

This is `env` in `stdlib/system.agency`:

```
const value = requestEnvRead(name)
if (isFailure(value)) {
  return null
}
return value
```

It deals with the rejection, and returns `null`. But the plan's second bullet
says a function hands a rejection back when it has
`const answer = confirmDelete()` and later `return answer`. `env` has that
shape, so it is marked, and `if (env("HOME"))` is refused.

| Program | Rejected | Approved |
|---|---|---|
| `if (env("HOME"))` | kept | RAN |

The program is correct, and the strict type checker accepts it today. The
error would also state something false: "the call returns a failure".

Any function that checks a result and then returns it has this problem:

```
def allowed(): boolean {
  const answer = confirmDelete()
  if (isFailure(answer)) { return false }
  return answer
}
```

`mlxServerModels` in the standard library has the same shape (read).

**Change the plan:** remove the variable case. A function hands a rejection
back when its own body raises, when it has `return f()`, or when it uses `f()?`.

I ran both versions on the whole repo. The refused conditions are the same with
and without the variable case. `env` is no longer marked. `gitIsRepo`, `notify`
and `removeModel` still are.

This does miss `const answer = confirmDelete()` followed by `return answer`.
Add it to the list of gaps. The plan already leaves the caller's variables to
the second change, so this makes the rule consistent: the compiler does not
follow variables.

### 2. `== true` is the wrong advice for a function that is not boolean (ran)

The message always says to write `f() == true`. For a function that returns a
string, that is false even after an approval:

| Condition | Rejected | Approved |
|---|---|---|
| `getName() == true` | kept | **kept** |
| `env("HOME") == true` | kept | **kept** |
| `getName() catch false` | kept | RAN |
| `confirmDelete() catch false` | kept | RAN |

The strict checker accepts `getName() == true`, so nothing warns the person who
follows the advice. Their body stops running.

The plan rejects `catch false` because of #1763. PR #1767 fixed that and is on
main. I ran `confirmDelete() catch false` in an `if`, a `while`, a match guard,
on the right of `&&`, under `!`, and stored in a variable first. A person
answered each one, once with a reject and once with an approve. I also ran it in
an `if` with a handler rejecting and a handler approving. All were right.

**Change the plan:** suggest one form that works for every return type:

```
AG3032: 'confirmDelete' can raise an interrupt [my::delete]. If the interrupt
is rejected, the call returns a failure, and a failure counts as true here.
Write `confirmDelete() catch false` instead.
```

`== true` can stay in the guide as an equal choice for a boolean function.
Remove "Both rewrites it suggested are wrong on main", because it is no longer
true of `catch false`. It is still true of `isSuccess(...)`.

---

## Medium

### 3. A comprehension's `if` cannot be told apart from `filter` (ran)

The plan refuses the first line and lists the second as a gap:

```
[x for x in xs if confirmDelete()]
filter(xs) as x { return confirmDelete() }
```

The parser rewrites the first into the second
(`lib/lowering/comprehensionDesugar.ts`, called from `lib/parser.ts`). By the
time `checkTreeRefusalsOrThrow` runs, both are a `filter` call with a block. The
prototype refuses neither. Both keep every item after a rejection.

**Change the plan:** move the comprehension to the list of gaps. The second
change catches it, because `filter` in `stdlib/index.agency` is an ordinary
`if (func(item))`.

Refusing both would also work, but it needs a rule about one standard library
function by name.

### 4. The second change misses two forms on its own list (ran)

The plan says the runtime error "covers everything in the list above". It looks
at the value of the condition. In these two, that value is an ordinary boolean:

| Condition | Rejected | Value the runtime sees |
|---|---|---|
| `if (confirmDelete() != false)` | RAN | `true` |
| `if (confirmDelete() == false) { stop } else { go }` | takes "go" | `false` |

No failure reaches the condition, so nothing throws.

**Change the plan:** say that these two stay open after both changes.

The cost section is also out of date. Since #1767, a call on the right of `&&`
or `||` compiles to its own `if`. The case left for wrapping is a failure on the
left, such as `if (ok && ready)` where `ok` holds a failure. I ran that one and
the body ran after a rejection.

I agree with doing the second change next. The gaps in this plan are common code,
and storing the result first is the most common of them.

### 5. Say which `return` forms count (ran)

"It returns the result of a function that can" also describes these:

```
return if go then confirmDelete() else false
return match (go) {
  true => confirmDelete()
  _ => false
}
```

Both hand the rejection back, and the body runs after a rejection. The
prototype sees neither.

**Change the plan:** list the forms the check reads. I suggest `return f()`
through parentheses, casts, pipes, `try`, `with`, and either side of `&&`, `||`
and `??`. List `match` and `if ... then ... else` as gaps, or add them with a
test each.

### 6. The new pass must not start from the finished effect list (ran)

`propagateEffects` runs one pass per question and writes each answer onto the
symbol. The first pass overwrites `interruptEffects`, which held only what a
function raises itself, with everything it can reach.

If the new pass runs after that one, it starts from the wide list and becomes
the first plan's rule again. I moved it to the end of the list to check, and
`if (exists(path))` was refused, where `exists` handles its own rejection.

**Change the plan:** give the new question its own field, filled by the crawl
with the direct raises, as `unansweredEffects` has. Then the order does not
matter. If it reuses `interruptEffects`, it must run first, with a comment and a
test that say so.

### 7. A raise inside a block does not always end the function (ran)

```
def askEach(): boolean {
  const answers = map([1]) as n {
    const a = interrupt my::name("Name?", { n: n })
    return a
  }
  return false
}
```

The rejection ends the block, and `askEach` returns `false`. `fork` behaves the
same way. "Its own body has an `interrupt` or a `raise`" marks both functions.

**Change the plan:** do not count a raise inside a block passed to a call. The
repo has no such condition today, so this is about users' programs.

### 8. The file list is short (read)

The new answer has to travel from the symbol to the check. The plan leaves out:

- `lib/analysis/bodyFacts.ts`, which reads one function body
- `lib/symbolTable.ts`, the field on `FunctionSymbol` and `NodeSymbol`
- `lib/compilationUnit.ts`, the table by name that the check reads
- `lib/compiler/buildSession.ts`, named only as "where
  `checkTreeRefusalsOrThrow` is called"
- `lib/typeChecker/index.ts`. `loopVariableRefusals` needs only the program.
  This check also needs the table, so `TypeChecker` has to keep it, as it keeps
  `unansweredEffectsByFunction`.

---

## Low

- **#1767 has landed.** Rebase the branch, which is still on v0.62.0, and
  shorten the "Order with the other open change" section to the 13 rewrites.
- **The 0.15 s is the cost of the lookup only.** The new pass has a cost too.
  Building the symbol table for `agent.agency` took about 0.47 s of CPU with it
  and 0.40 s without (median of 7, two runs each). I did not time a whole
  compile. Give a whole-compile number in the PR.
- **`if (interrupt my::delete(...))` is safe too (ran).** The plan says this
  only of `raise`. The compiler treats the two the same way.
- **`askAndRecord` is filed as #1770.** Remove that section.
- **"What changed from the first version"** tells the story of the review. The
  reader who builds this needs the rule and the reasons for it. Move the
  `sentinelExists` example to "The rule" and drop the rest.

## Tests to add

- `if (env("HOME"))` compiles, and so does a function that checks a result and
  then returns it.
- `getName() catch false`, with a person rejecting and a person approving.
- A function whose only raise is inside a `map` block, and one inside a `fork`
  block: allowed.
- The #1764 program with `confirmDelete` in another file, through
  `compileSource` with a `sourcePath`. An imported function reaches the check by
  a different route from a local one.
- Each gap the plan lists, as a unit test that says it is allowed. The second
  change can then turn them over one at a time.

## What I did not check

- The unit tests, generator fixtures and agency tests with the prototype in
  place.
- The editor. I read how the type checker gets its tables and did not run the
  language server.
- Six files that do not compile on their own, most of them on purpose, and 44
  that were checked with an import, splice or decorator unresolved.
- The runtime error itself. Nobody has built it.
