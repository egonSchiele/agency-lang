# Review: a call that can raise an interrupt is not a condition

Reviews `2026-12-28-no-interrupt-as-condition.md` at `c27674d73`.

## Verdict

The bug is real, and the compiler should refuse it. The plan needs four changes
before anyone builds it:

1. **The rule is too broad.** It refuses 52 places in 10 files, and none of
   them is the bug. A narrower rule refuses none of them and still catches the
   bug.
2. **Both suggested rewrites are wrong today.** `confirmDelete() catch false`
   does not ask the person, and the body runs. `isSuccess(confirmDelete())` is
   false even after an approval. `confirmDelete() == true` works.
3. **The type checker is not needed.** The compiler already has the list of
   effects before the checker runs. Forcing the checker on costs about 23% more
   compile time.
4. **"Always on" misses programs run by `run()`**, because they are compiled by
   `compileSource`, which never calls `runTypecheck`.

"Ran" means I ran it. "Read" means I only read the code. The programs, the
prototype and the logs are in
`/private/tmp/claude-501/s/630123267039/scratchpad/day3/review-cond/`
(`programs/`, `prototype.diff`, `scan2.txt`).

Most runs below use a small driver, `programs/drive.mjs`. It calls each node
and answers every interrupt that comes back with a reject or an approve. "In
the program" means a `handle` block answered instead.

---

## High

### 1. The rule refuses 52 places, and none is the bug (ran)

I built the plan's check and ran it on all 2302 tracked `.agency` files: the
standard library, the agents, `tests/`, `evals/`, `packages/examples` and the
sibling packages. Six files do not parse, most of them on purpose, and 44
more were checked with an import, splice or decorator unresolved.

```
node scratch-review-cond/scan.mjs scan2.json
files 2302 ok 2252
hits 52 in files 10
```

| File | Lines | Source | Count |
|---|---|---|---|
| `lib/agents/agency-agent/lib/repl.agency` | 212, 217 | `if (changePreset(...)) {` | 2 |
| `lib/agents/agency-agent/tests/claudeSkills.agency` | 120, 131, 141, 173, 255, 268 | `if (!buildTree()) {` | 6 |
| `lib/agents/agency-agent/tests/learn.agency` | 27, 39, 59, 75 | `if (!sandboxed("...")) {` | 4 |
| `lib/agents/agency-agent/tests/presetSession.agency` | 347, 360, 368, 376, 385, 396, 430, 440, 449, 468, 475, 482, 492, 502, 511, 523, 537, 552 | `if (!useSavedPresets(...)) {` | 18 |
| `lib/agents/agency-agent/tests/presetTools.agency` | 37, 49, 60, 71, 82, 98, 110, 126, 138, 158, 178 | `if (!startFrom(...)) {` | 11 |
| `lib/agents/agency-agent/tests/projectContext.agency` | 60, 70, 96, 130, 172 | `if (!buildTree()) {` | 5 |
| `lib/agents/agency-agent/tests/projectContext.agency` | 85 | `if (!addFile(repo, "CLAUDE.md", "linked rules")) {` | 1 |
| `tests/agency/agency-test-fn.agency` | 159 | `if (!sentinelExists(dir)) {` | 1 |
| `tests/agency/agency-test-fn.agency` | 201 | `if (sentinelExists(dir)) {` | 1 |
| `tests/agency-js/leftover-frame/agent.agency` | 124 | `return ready && saveAsked("b")` | 1 |
| `tests/agency/expectedError/inANode.agency` | 55 | `return isReady && confirmed(ready())` | 1 |
| `tests/agency/safeBashSavedOutput.agency` | 179 | `const afterNested = text(nested).trim() == "3000" && copyExists(path)` | 1 |

The standard library, `packages/examples` and the sibling packages have none.

- **(a) Real bugs like #1764: 0.**
- **(b) Harmless but rightly refused: 0.**
- **(c) False positives: 52.** I read every called function to classify them.

There are two kinds of false positive.

**The function deals with the rejection itself (50).** A rejection ends only
the function that raised the interrupt. A function further up gets a failure
back and carries on. For example, `sentinelExists` always returns a real
boolean:

```
def sentinelExists(dir: string): boolean {
  const r = read(join(dir, "sentinel.txt")) with approve
  return isSuccess(r)
}
```

The plan refuses `if (sentinelExists(dir))` because `read` appears somewhere
below it. The advice in the message does not help here, since there is no
failure to catch.

This will hit users too. The plan refuses each of these conditions:

```
if (mlxServerRunning()) { ... }     // stdlib; returns false when rejected (read)

def modelSaysUrgent(ticket: string): boolean {
  return llm("Is this urgent? ${ticket}", tools: [read])
}
if (modelSaysUrgent(ticket)) { ... }
```

In the second one, a rejected `read` goes back to the model as a tool result.
It is not the function's result.

**The call is not tested (3, one of which is also in the first group).** In
`return ready && saveAsked("b")`, the right side of `&&` is the value being
returned. The plan allows `preset ?? env("HOME")` for exactly this reason, so
`cached || read(path)` should be allowed too. Two of these three tests exist to
check what the runtime does with a pause inside `&&`. Rewriting them would
remove the test.

**Change the rule:** refuse a call when the function can *hand back* the
rejection. A function can when:

- its own body has an `interrupt` or `raise`
- it returns the result of a function that can, as `return f()`, or `x = f()`
  then `return x`
- it uses `f()?` on one

`lib/analysis/effects.ts` already runs one pass per question ("everything
raised", "raised and unanswered", "capabilities needed"). This is one more
question for the same pass, so it works across files. Also count the right side
of `&&` or `||` only when the whole expression is itself a condition.

| Rule | Refused in the repo |
|---|---|
| The plan | 52 |
| Hands back the rejection | 2 (`leftover-frame:124`, `inANode:55`) |
| Same, right side counted only in a condition | 0 |

On my test program, the narrow rule still refuses every dangerous position the
plan lists. It also refuses a function that passes the rejection along, a cast,
a pipe and an imported function.

It is still slightly too broad. `env()` turns a rejection into `null`, and the
narrow rule cannot see that. It can also miss a function that crashes *because*
a call inside it was rejected. `copyExists` reads `.stdout` of a failure, for
example (read, not run).

### 2. The suggested rewrite does not ask, and the body runs (ran)

```
node main() {
  const allowed = confirmDelete() catch false
  if (allowed) { return "RAN" }
  return "kept"
}
```

When nobody in the program answers, so the question should go to a person:

```
p01_catchfalse       asked 0  -> "RAN"
```

This is #1763: `f() catch x` without `try` does not check for a pause. The list
of interrupts is not a failure, so `catch` passes it through, and it counts as
true. The plan's own test would not notice, because it uses a handler that
rejects.

The other form the plan calls right is also wrong.
`isSuccess(confirmDelete())` asks correctly, but is false after an approval,
because plain `true` is not a success `Result`.

| Form | Person rejects | Person approves | Handler rejects | Handler approves |
|---|---|---|---|---|
| `const a = f() catch false`, then `if (a)` | **RAN, not asked** | RAN, not asked | kept | RAN |
| `const a = try f() catch false`, then `if (a)` | kept | RAN | kept | RAN |
| `if (f() == true)` | kept | RAN | kept | RAN |
| `if (isSuccess(f()))` | kept | **kept** | kept | **kept** |
| `if (!isFailure(f()))` | kept | RAN | kept | RAN |
| `if (try f() catch false)` | **RAN, not asked** | RAN, not asked | kept | RAN |

**Recommend `if (confirmDelete() == true)`.** It is the shortest, and it needs
no extra variable. It works in `while` too. It also never ran the body by
mistake. On the right of `&&` and in a `match` guard, #1763 still loses the
question today, so even an approval gives `kept`. That is wrong, but safe, and
the change for #1763 should fix it.

What the forms do for a function that is not boolean:

- `== true` is false for a string or a `Result`, so the body does not run.
- `try getName() catch false` gives the name, which counts as true.
- `try getNull() catch false` gives `null`.
- `try f() catch false` unwraps `success(false)` to `false`.

A strict type check accepts `f() catch false`, `try f() catch false` and
`f() == true`.

Suggested message:

```
'confirmDelete' can raise an interrupt [my::delete]. If the interrupt is
rejected, the call returns a failure, and a failure counts as true here.
Write `confirmDelete() == true` instead.
```

Drop "Take the result first" (see finding 3). Fix the paragraph that recommends
`isSuccess(confirmDelete())`, and add a test where the interrupt goes to a
person.

### 3. Storing the result first avoids the rule and keeps the bug (ran)

```
const allowed = confirmDelete()
if (allowed) { return "RAN" }
```

After a rejection this returns `RAN`. The rule does not see it, and the plan
does not list it as a gap. The message makes it likely: "Take the result first"
is the half of the advice people will follow.

**Change the plan:** list this under "What the rule does not catch", and do not
suggest a variable. I would not follow variables in this change. This correct
code would need exceptions:

```
const answer = confirmDelete()
if (isFailure(answer)) { return "no" }
if (answer) { ... }
```

### 4. Running the checker on every compile is slow and not needed (ran)

`make` cannot measure this. The repo's `agency.json` already turns the checker
on, so the plan's "standard library build" would show no difference. I compiled
`stdlib/` with `--force` and a config that turns it off, five times each, and
took the median:

| | CPU | Elapsed |
|---|---|---|
| Today, checker off | 13.7 s | 9.9 s |
| My cheaper check | 13.7 s | 9.8 s |
| Checker forced on, as planned | 16.8 s (+23%) | 12.3 s (+24%) |

`stdlib/safeBash.agency` alone went from about 4.9 s to 6.8 s elapsed. This is
past the plan's limit of "a few percent", so the builder would have to stop.

The checker did not crash on any file. `unwrapNonResult` fired nowhere.

**The cheaper way:** `buildCompilationUnit` already fills
`info.interruptEffectsByFunction` from the symbol table, for local and imported
functions. Reading that found the same 52 places as the checker, with no
difference either way. The check took 0.15 s for all 2302 files.

The two lists can differ. The symbol table does not count a function passed as
a tool, as in `llm(..., tools: [read])`. With the narrow rule that is what we
want.

**Change the plan:** put the check in `checkTreeRefusalsOrThrow`, with the
other always-on rules, and pass it `info`. Leave `runTypecheck` alone. Call the
same function from `TypeChecker.check()`, as `loopVariableRefusals` does, so
the editor shows it.

### 5. Programs compiled by `compileSource` skip the rule (ran)

```
PROTO_COND=always node scratch-review-cond/src.mjs
compileSource: true
```

That is the #1764 program, accepted with the plan's change in place.
`compileSource` in `lib/compiler/compile.ts` runs the checker only when the
config asks. It is used by `run()`, by tools and workflows an agent writes, and
by the deploy bundle (read). That is where a missed rejection matters most,
since a model wrote the program.

`compileSource` calls some always-on refusals one by one. **The new check needs
a line there**, and a test that compiles the #1764 program with the checker
off.

These paths did refuse it: `agency compile`, `agency run`, `agency test`. The
incremental cache is safe, because its key includes a hash of the compiler
(read).

### 6. A comment turns the planned rule off (ran)

Checker findings obey `// @tc-ignore` and `// @tc-nocheck`:

| | Plan (through the checker) | With the other always-on rules |
|---|---|---|
| no comment | refused | refused |
| `// @tc-ignore` above the `if` | **compiles** | refused |
| `// @tc-nocheck` at the top | **compiles** | refused |

Finding 4's change fixes this too.

---

## Medium

### 7. The list of positions (ran)

Every program was run with a rejecting handler and with a person rejecting. The
result was the same unless noted.

| Position | Body wrongly runs | Plan refuses |
|---|---|---|
| `if`, `else if`, `while`, `if ... then ... else` | yes | yes |
| left or right of `&&` and `\|\|` in a condition | yes | yes |
| `match` arm guard | yes | yes |
| `!f()` | the opposite: a rejection reads as "allowed" | yes |
| `if ((f()))` | yes | yes |
| `if (f() as boolean)`, `if (f() as boolean!)` | yes | only if the builder handles casts |
| `if (x \|> f)` | yes | only if the builder handles pipes |
| `if (f() ?? false)` | yes | **no** |
| `if (f() != false)` | yes | **no** |
| `if (f() == false) { stop } else { go }` | takes the "go" side | **no** |
| `filter(xs, \x -> f(x))`, `filter(xs, f)`, `[x for x in xs if f(x)]` | yes, keeps every item | **no** |
| `find`, `some`, `every` | yes | **no** |
| `if (try f())` | yes | **no**, but AG2002 when the checker is on |
| `if (raise my::delete(...))` | no, the rejection ends the function | no |
| `if (f() == true)` | no | no |
| `match (f()) { true => ... }` | no, takes the `_` arm | no |
| `if (f()?)` | does not compile (AG2023) for a boolean | not needed |

**Change the plan:**

- Say that casts and pipes are looked through.
- Add the comprehension `if`, and a block or function passed to `filter`,
  `find`, `findIndex`, `some` or `every`. A comprehension's `if` looks like a
  condition to the person writing it. Nothing in the repo would be refused.
- List `??`, `!= false`, `== false` and `try` as gaps.
- Say that `if (raise ...)` stays allowed, and why. The owner's words, "an
  interrupt must not be used as a boolean value", could be read to include it.
  **This is a question for the owner.** It is safe today.

### 8. What the rule cannot see (ran)

With a rejecting handler, each of these returned `RAN` and was not refused:

- `holder.allowed()`, `fns[0]()`
- `const ask = confirmDelete`, then `if (ask())`
- `const ask = confirmPath.partial(path: "/x")`, then `if (ask())`
- a function parameter, `if (ask())`, even when its type says
  `raises <my::delete>`

These are seen: functions that declare `raises`, `f() with approve` inside
another function, imported Agency functions, and `read` and `env`. `input()`
raises no interrupt. A function imported from TypeScript is not in the list
(read).

The plan names only methods, variables and TypeScript. Add parameters, partial
application and stored results. The parameter whose type has a `raises` clause
could be caught, because the type states the effect.

The check goes by name. A parameter with the same name as a function that
raises is treated as that function.

### 9. AG3013 is taken (ran)

`AG3013` is `raisesExceeded`. AG3001 to AG3031 are all in use. The next free
code is **AG3032**.

### 10. The two changes in flight conflict (ran, on uncommitted tests)

The order is right for the compiler. The refusals run before
`TypescriptPreprocessor`, where the other plan's lowering happens (read).

The tests conflict. Branch `call-result-check` has new tests that use pausing
calls as conditions, such as
`if (ready && load() && confirmDelete())`. This rule refuses 12 calls in
`call-positions/conditions.agency` and one in
`loops-and-blocks.agency`, line 74. The plan's version also refuses 23 more,
where `flag && ask()` is only a value.

**Change the plan:** land the other change first, then rewrite those conditions
as `confirmDelete() == true`. They still test a pause on the right of `&&`.

---

## Low

- `docs/dev/compiler/effect-propagation.md` counts the readers of the effect
  list. Add this one.
- A bare `interrupt("sure?")` has the effect name `unknown`, so the message
  would say "can raise an interrupt [unknown]". Leave the brackets out then.
- The plan's wording is plain and adds no new names for existing things.
- Three exported boolean functions in the standard library hand back a
  rejection: `gitIsRepo`, `notify` and `removeModel`. `if (gitIsRepo())` is
  natural to write, and a rejection reads as "yes, a repo". Their doc comments
  could show `== true`.
- Found on the way, a different bug: `askAndRecord` in
  `stdlib/toolbox.agency:768` tests `answer != null` after `question(prompt)`.
  I ran that test alone: a rejected `question` is not null. So the rejection is
  probably recorded as the user's answer (read).

---

## The runtime error for a failure used as a condition (opinion)

I would do this as the next change, not in this one.

- It covers what the compiler cannot see: stored results, methods, parameters,
  partial application, and functions that crash. It also covers `filter`, whose
  body in `stdlib/index.agency` is an ordinary `if (func(item))`.
- It should break little. The type checker already refuses `if (result)` on a
  `Result` (AG2002). I ran the checker on 2296 files and **none** had that
  error. Conditions of type `any` are not covered by that count.
- The plan's version misses `const ok = !confirmDelete()`, because `!`, `&&`
  and `||` are plain JavaScript operators in the generated code. The checker
  does not report `!result` either.

It should be separate because it changes running programs, not only compiling
ones, and because the compile rule is useful alone. If only one could ship, I
would pick the runtime error.

---

## What I did not check

- The rewrites on the `call-result-check` branch. I expect
  `confirmDelete() catch false` to ask once it lands, but did not run it.
- The full test suite, unit tests or fixtures with the prototype in place.
- Hosted serving, `spawn`, splice generators and the browser platform.
- Agency code inside Markdown docs, beyond a text search that found no refused
  example.
- How often a condition of type `any` holds a failure in practice.
- Windows or a cold disk cache for the timings. The machine was busy, so trust
  the CPU column over the elapsed one.
