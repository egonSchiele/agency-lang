# Review of the plan for issue #1686 (a call in the argument of a call under `with` runs again on resume)

Date: 2026-12-22. Plan reviewed: `docs/superpowers/plans/2026-12-22-with-resume-desync.md`. I made two scratch copies of the worktree, applied the plan's change to one of them, built it, and ran the same programs on both. "Unchanged" below means `origin/main` at `660d5193d`, and "changed" means the copy with the plan's change. The worktree itself was not touched. My logs are in `/private/tmp/claude-501/s/625452844567/scratchpad/logs/with-desync-review/`.

## Verdict

The change is correct for every shape the plan describes, and the handler covers the same interrupts before and after in every program I ran but one. That one is an `async` call with a checked cast in its argument under `with`: the type checker refuses it today, the plan makes the checker accept it, and its validator runs outside the handler. The plan needs that one case settled, two more test rows, and two stale comments added to its list.

## Findings

### 1. Must-fix: an `async` call with a checked cast under `with` is newly accepted, and the cast runs outside the handler

A checked cast is `x as T!`. It runs the validators of the type `T`, and a validator is an Agency function that can raise an interrupt.

```
effect test::gate { n: number }

def isPositive(value: number): Result<number> {
  raise test::gate("validate?", { n: value })
  if (value > 0) {
    return success(value)
  }
  return failure("must be positive")
}

@validate(isPositive)
type Positive = number

def plain(a: any): any {
  return a
}

export node asyncCastReject() {
  const a: any = 5
  let n = async plain(a as Positive!) with reject
  return n
}
```

| Build | `agency typecheck` | What the run does |
|---|---|---|
| unchanged | exit 1, `AG1017: This checked cast runs validators that can pause the program, and it cannot be resumed safely in this position.` | not meant to run |
| changed | exit 0, `No type errors found.` | pauses on `test::gate` for the person, although the author wrote `with reject`. After the answer it fails with `Resume desync: function "__block_0" tried to claim the saved state of "asyncCastReject".` |

Logs: `asynccast1-tc-base.log`, `asynccast1-tc-fix.log`, `r4-fix.json`.

The cause is the `async` gap in the plan's appendix. `asyncDesugar` runs before the hoist pass and moves what the call reads to a statement before the block. The preprocessed tree has `const __async_arg_0 = a as Positive!` at the top of the node body, and the `with` statement further down, around the call alone. That is the same on both builds. What the plan changes is the checker's answer: `bodyStatus` now returns `status` for every `with` statement, so the cast is "liftable" and AG1017 is no longer reported.

The plan's table says of the `async` form "not affected" and "identical on both builds". That is true of the generated code. It is not true of the diagnostic.

This is the 67th case the brief asked for. The decision that the `async` gap gets its own issue stands, and I am not asking for the gap to be fixed here. The change I want is that this PR does not start accepting a program that falls into it. Two ways to do that, for the owner's side to pick:

- Keep the refusal for this one shape. In `bodyStatus`, a `with` statement whose inner statement is an `async` call keeps the "stuck" ruling it has today, with a comment that names the `async` issue, and `castPositions.test.ts` gets a refused row for `let n = async use(a as Positive!) with reject`. The rule goes away when the `async` issue is fixed.
- Accept it knowingly. Then the program above goes into the `async` issue and into the PR description's list of newly accepted programs, with the fact that its cast is not covered by the handler.

I recommend the first. Either way, the agreement test in `hoistPositions.test.ts` should gain this program, because today no row combines `async`, `with` and a cast.

A nested interrupt in the same position is fine. `let n = async plain(interrupt test::arg("arg?", { n: 1 })) with reject` failed the build before and compiles now, and the generated code raises the interrupt inside the `runner.handle` call of the arm, where `reject()` answers it.

### 2. Should-fix: two test rows

**2a. A block body under `with`, end to end.** This is the shape that decided the wide rule, and the plan tests it only as a tree in `hoistCalls.test.ts`. Add it to `tests/agency/hoist/with-argument-pause.agency`:

```
node blockUnderWith() {
  const r = map([1, 2]) as x {
    return gatedN(inc(x), x)
  } with propagate
  return r
}
```

Unchanged, after one approval: `Resume desync: function "inc" tried to claim the saved state of "gatedN".` Changed: two pauses, the result `[2, 3]`, and `inc` runs twice in all. It would fail if the one-statement branch kept the original statement in place of the lowered one.

**2b. A `return` under `with`, inside a loop, followed by an interrupt the handler must not answer.** The `return` form now sits inside a `handle` block, so this row shows that leaving the function removes the handler:

```
def retInLoop(): any {
  for (i in [1, 2, 3]) {
    if (i == 2) {
      return gatedN(gatedArg(i), i) with approve
    }
  }
  return "fell through"
}

node afterReturn() {
  const a = retInLoop()
  const b = gatedN(5, 9)
  return [a, b]
}
```

On both builds the run does not pause inside `retInLoop`, pauses once on the `gatedN(5, 9)` in the node, and returns `[3, 5]` after an approval. It passes today and belongs in the handler test, which holds the rows that pin the region. It would fail if the handler stayed registered after the `return`.

### 3. Should-fix: two comments that state the old rule are not on the plan's list

- `lib/utils/expressionSlots.ts:331-334` says of `withModifier`: "Opaque: rewriting inside would cross the approval region". The slot stays `opaque` for generic walkers, as the `tryExpression` slot did in #1685, and the comment should say that the hoist pass has its own case for it.
- `lib/preprocessors/hoistPositions.ts:89-90` says `with` and `static` expose their statement "as an opaque expression slot".

The plan lists the header of `hoistCalls.ts` and the comment in `asyncChecks.ts`. Add these two.

### 4. Optional: two sentences about the tests

- The plan says the rows of `tests/agency/handlers/with-modifier-argument.agency` "pass on the unchanged compiler too, except the ones that resume". The file also holds the nested interrupt under `with`, which fails the build on the unchanged compiler, so the whole file is red there. Say so, or the builder will look for a reason.
- Of the two unit tests the plan says to rewrite in `hoistCalls.test.ts`, only `leaves a with statement with no unwrap untouched` (line 1009) goes red. `with-modified statements are opaque` (line 452) still passes with the change, because it counts temps at the top level of the body and they are now inside the `handle` block. Nothing forces its rewrite, so it needs doing on purpose. The third red test is the row at `castPositions.test.ts:84`, as the plan says.

## What I ran and found correct

- **Handlers, 118 runs of 83 nodes on both builds.** Each node ran with every pause approved, with every pause rejected, and, where it pauses twice, rejected then approved. The nodes cover the three builtins with: an interrupt from the argument, from the outer call, and from both; the assignment, `return` and bare call forms; a `return` inside a loop; a loop; a nested argument; two arguments; a JavaScript argument; both branches of an `if`; `thread`, `guard`, `fork` and `parallel`; a block body under `with`, and a `with` inside a block under `with`; an outer handler that approves, rejects, returns `propagate()`, and propagates the argument's effect only; nested `handle` blocks; `try` and `?` under `with`. 83 runs are identical on both builds, and every `with approve` and `with reject` run is among them. The 35 that differ are all runs that pause and resume: a desync, an argument that ran twice, or a run that never finished on the unchanged build, and the right value on the changed one. No `with reject` run lets through a call that it rejected before.
- **A `fork` under `with`.** Under `with reject` both builds reject. Under `with propagate` the unchanged build desyncs and the changed one returns `[2, 3]`.
- **After a `return`.** Four nodes like 2b. The handler is gone after the function returns, on a first run and after a resume. Same on both builds.
- **The one-statement branch.** Every case of `rewriteStatement` returns at least one statement, so the lowering cannot return none. A kept `with` holds an assignment, a `return`, a call, or an access chain, each rewritten in place, and `processWithModifier` passes whatever it holds to `processBodyAsParts`.
- **Same bytes.** I compiled `stdlib` and the agent modules with both builds: 203 files, 192 identical, 11 changed, and the 11 are the ones the plan names. `agent.agency`, `lib/repl.agency` and `stdlib/ui/cli.agency` are identical. The plan counts 205 and 194, and the difference is in which agent folders were compiled. Regenerating fixtures with the change altered no file. Three probe files that must not change are identical: three `async` forms under `with`, a `with` statement at the top level of a file with one inside a handler function, and six programs the checker refuses.
- **The type checker and the pass agree** on a cast under each builtin (accepted and lifted), in a block body under `with` (accepted and lifted), on the right of `&&` and `||`, in a `catch` fallback and in a `try` operand under `with` (AG1017 on both builds), at the top level of a file (AG1019), in a handler function (AG1020), and on `?` on the right of `&&` under `with` (AG1021). Finding 1 is the exception.
- **The two newly accepted programs.** The nested interrupt under `with approve`, `with reject` and `with propagate` gives the same result as the same statement in a `handle` block, and so does the cast with a valid and an invalid value. Under `with reject` the call does not run.
- **Removing `rewritesWithStatement` and `containsUnwrap`.** No other caller in `lib`. `pnpm run typecheck` passes. The `?` operator under each builtin gives the same result on both builds, and `tests/agency/unwrap` and `tests/agency-js/unwrap-resume` pass with the change.
- **Existing tests with the change:** `tests/agency/handlers`, `unwrap`, `hoist` and `return-with-modifier`, and `data-wikidata`, `unwrap-resume` and the four `try-` tests. All pass, and `data-wikidata` logs no desync. Of 462 unit tests in `lib/preprocessors` and five related files, the two named in finding 4 fail and the rest pass.

## What I only read

- The upgrade note. The lines it cites exist and say what the note says: `_setDefersUndecided` at `lib/stdlib/agentReplSession.ts:96`, the `propagate()` in `stdlib/policy.agency:1509-1511`, `settingsReadRule` in `lib/runtime/builtinPolicies.ts`, the `static` initializer in `globalInstructions.agency:29`, and the three modules a saved session is paused in (`docs/dev/agents/agent-sessions.md`). I did not run the agent to see a prompt.
- `Runner.handle` registering the handler again on a resume. The file is not changed, and the programs above depend on it.
- The fixture line `print(foo()) with reject` and its 38 new lines of generated code.
- The four dev doc edits. The plan names the places, and I checked that each still states the old rule.

## Seen and left alone

These are the same on both builds, and I am not asking for a change in this PR.

- An if-expression or a `match` expression as the value under `with`, such as `const x = if (c) then f(g(1)) else 0 with propagate`, crashes the compiler with `mapBodies: a 'withModifier' wraps exactly one statement, but the transform returned 2 statements`.
- `let n = async plain(a as Positive!)` with no `with` is accepted, and after its validator's pause is answered it fails with a resume desync.
- The right side of `&&` under `with` still desyncs, as the plan says.

## Notes for the review of the pull request

- Run the program in finding 1 through `agency typecheck` on the PR's build.
- Compile `stdlib` and the agent modules with both builds again and compare the list of changed files with the 11.
- Run the handler nodes again, with attention to the `with reject` rows.
