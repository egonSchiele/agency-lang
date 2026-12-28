# Review: writing through a `for` loop's variable (issue #1754)

## Verdict

Change the plan before building it. The bug is real, the cause in the plan is right, and every program in "What I found" behaves as the plan says. The two rules are the right two rules.

Four things need to change:

1. `task.summary = llm("...")` stays broken after rule 1. It is written by code that never reaches `AssignmentEmitter.lhs`, and it goes wrong outside loops too.
2. Rule 2 does nothing for a program with no type checker settings, because the checker is off by default. With `enabled: true` it prints an error and the program still runs.
3. The list of loop variables that rule 1 relies on is wrong in two cases, a nested loop and a block. Rule 1 would make writes follow those mistakes.
4. Marking the variable constant in the scope has two holes. A check that only walks the tree has neither, and it also solves item 2.

Rule 2 breaks no `.agency` file in the repo.

## How I checked

I wrote small programs in a scratch folder in the worktree, ran them on `76321af21`, and deleted them. "Ran" below means the result came from running the program. The repo's `agency.json` has `typechecker.enabled: true`, so the checker was on unless I say otherwise.

Programs from the plan:

| Program | Result |
|---|---|
| `row.v = 9` | crashes |
| `row.tags[0] = "y"` | crashes |
| `row[0] = i` with `for (row, i in rows)` | crashes |
| `row.v = ...` from `map([1]) as x { }` inside the loop | crashes |
| `name = "changed"`, then read `name` | reads the item |
| `let n = 99`, then read `n` | reads the item |
| `n += 10; interrupt(...)` | `[11, 12]` with a handler, `[1, 2]` when a person approves |
| `row.v += 1`, `row.v++` | work |
| destructured `age = age + 1` | prints AG4005, **then runs and prints 2, exit code 0** |
| `let n = 5; for (n in [1]) { }; n = 7` | no error, prints 7 |

Other ways to write:

| Program | Result |
|---|---|
| `row[0:2] = [9]` | crashes |
| `val.v = 9` with `for (k, val in record)` | crashes |
| `row.v = interrupt("value?")`, `row.v = mk()`, `row.v = thread { }`, `row.r = a \|> f` | each crashes |
| `row.v = 5` inside `parallel { seq { } }` | crashes |
| `n++` | works with no pause, like `n += 10` |
| the loop inside a `map` block, a `fork` branch, or an inline handler | crashes |
| `row.s = llm("hi")` with a mocked reply | **no crash, the item is unchanged** |
| `obj.s = llm("hi")` with no loop, mocked reply | **`obj` becomes the string `"hello"`** |
| a loop at the top level of a file | refused, AG3017 |

The same name used twice:

| Program | Result |
|---|---|
| `let row = { v: 0 }; for (row in rows) { row.v = 9 }` | **changes the outer `row`, no crash** |
| the same with a function parameter or a module variable named `row` | same |
| the same with `static const row` | compile error, "Cannot reassign static variable 'row'" |
| `for (x in a) { for (x in b) { }; x.v = 5 }` | crashes at `x.v = 5` |
| `let x = "local"`, then two nested `for (x ...)`, reading `x` after the inner one | reads `"local"` instead of the outer item |
| `let n = 99` in a `map` block inside `for (n ...)` | reads give the loop's item |
| `x = 5` in `map([7]) as x { }` inside `for (x ...)` | the read gives 7 |
| `[x for x, i in ["p", "q"]]` inside `for (x in ["outer"])` | `["outer", "outer"]` |
| `f()` inside `for (f in [b])`, with an outer `let f = a` | calls `a` |

Block parameters:

| Program | Result |
|---|---|
| `x.v = 9` and `x.t[0:2] = [8]` in `map(rows) as x { }` | work |
| `x.v = 9` in `fork(rows) as x { }` | works |
| `x = 50`, `x += 50` in a `map` block | work |
| `x += 10; interrupt(...)` in a `map` block, a person approves | `[11, 12]`, correct |

Type checker:

| Program | Result |
|---|---|
| the destructured case with `-c` pointing at `{}` | no error at all, prints 2 |
| the same with `strict: true` | stops with AG4005, exit code 1 |
| `const n = m; n += 5` | AG4005 |
| `const n = m; if (n != null) { n += 5 }` | **no error** |
| `const n = 5; for (n in [1]) { }; n = 7` | AG4005, correct |

I also parsed all 2,293 tracked `.agency` files (625 `for` loops) and searched for writes to a loop variable. The same script found every such write in my own scratch programs.

## Findings

### 1. A field assigned from `llm()` is still wrong after rule 1

Ran. This is a common thing to write in an agent program:

```
for (task in tasks) {
  task.summary = llm("Summarize ${task.name}")
}
```

The model is called, the reply is lost, and nothing is printed. The generated code is `__stack.locals.task = await runPrompt(...)`. The `.summary` is gone.

`_processAssignmentInner` calls `processLlmCall(variableName, typeHint, value, node.scope!)` and does not pass the access chain. `processLlmCall` then builds its own target with `ts.scopedVar`, near line 4067. The plan lists that line and says rule 2 makes it unreachable for a loop variable. Rule 2 allows field writes, so it is reached.

The same mistake happens with no loop:

```
let obj = { s: "", v: 1 }
obj.s = llm("hi")
return obj        // "hello", expected { s: "hello", v: 1 }
```

**Change:** have `processLlmCall` take its target from `AssignmentEmitter.lhs`, with the access chain and block depth. That fixes both programs. If you want this PR to stay on loops, file the general bug now and say in the PR that `task.summary = llm(...)` is still broken. I would fix it here, because a reader of "fields of the loop variable can be set" will try this.

The validated assignment near line 3735 also drops the access chain. `obj.v: number! = 5` replaces the whole of `obj` with a failure (ran). It is a rare form, so a separate issue is enough.

### 2. Rule 2 is not a compile error for most programs

Ran. The plan says "After this it is a compile error" and "it turns three silent wrong results into compile errors". `runTypecheck` in `lib/compiler/buildSession.ts` shows what happens:

- With no `typechecker` setting, the checker does not run. `n += 10` keeps giving two different answers and nothing is printed.
- With `enabled: true`, the error is printed and the program runs.
- With `strict: true`, the program stops.

The repo already has a place for refusals that must always apply: `checkTreeRefusalsOrThrow` in the same file. `gotoRefusals` and `asyncRefusals` are called there and again from the type checker.

**Change:** write rule 2 as a function beside those, for example `loopVariableRefusals(program.nodes)`, and call it from both places. If you prefer to keep it in the type checker only, correct the plan's wording, because the wrong answer after a pause stays silent by default.

This is the one decision for the owner. The always-on version stops programs that compile today, whatever their settings. It would also be stricter than the destructured form, which is reported only when the checker is on.

### 3. The list of loop variables is wrong after a nested loop and inside a block

Ran for the reads. The effect of rule 1 on them is from reading the code.

`processForLoopWithSteps` removes names with `this.loopVars.filter((v) => v !== node.itemVar && ...)`. When an inner loop uses the same name, this removes the outer loop's entry too. After the inner loop, `x` is no longer known to be a loop variable:

```
for (x in outers) {
  for (x in inners) { }
  x.v = 5          // still crashes after rule 1
}
```

The list also ignores that a block can have its own variable with the same name:

```
for (x in rows) {
  map([1]) as q {
    let x = { v: 50 }
    x.v = 7        // today: writes the block's x. After rule 1: writes the row.
    return q
  }
}
```

Today the write in this program is right and the read is wrong. Rule 1 makes both use the row, so a program that leaves its rows alone today would start changing them.

**Change:** two small edits in the builder, in the same PR as rule 1.

- Save the list before a loop and put the saved list back after it, in place of the `filter`.
- While compiling a block's body, leave out the names that block declares or takes as parameters, then put the list back. A loop inside the block still adds its own names.

The second edit also fixes the comprehension that returns `["outer", "outer"]`.

### 4. "Constant only while the body is checked" works, with two holes

The phase question first. From reading, there is no later pass to worry about. Both constant checks run inside the walk that visits the loop body:

- `name = x` is checked in `declareVariable`.
- `+=` and `++` are checked in `checkConstMutations`, which `walkScopeBody` calls on each statement.

The later flow-aware pass checks the types of assignments and never asks whether a name is constant. `walkScopeBody` also runs earlier, when return types are inferred, and the mark would behave the same there.

The holes:

- **An `if` that narrows the variable hides the mark.** The `if` body gets a child scope with its own copy of the name, and the copy is not constant. `isConst` finds the copy first. I ran this with a plain `const` and got no error, so `for (n in vals) { if (n != null) { n += 5 } }` would not be refused.
- **A block parameter with the same name erases the mark.** `declareBlockParam` runs `delete target.consts[name]`. After `map([5]) as n { }`, a later `n += 10` in the loop is accepted. This one is from reading.

Removing the mark also has to restore what was there before. If it always clears, `const n = 5; for (n in xs) { }; n = 7` stops being refused, and the end of an inner loop unmarks the outer loop's variable. `Scope` has no way to do this today, so it would need a new method.

**Change:** use the tree check from finding 2. For each assignment, `+=`, or `++`, it looks at the enclosing loops and asks whether the nearest owner of the name is a loop. It keeps no state, so it needs no restoring and has neither hole. `paramRedeclaration.ts` is 44 lines and has the shape to copy. `scope.ts` and `scopes.ts` then stay unchanged.

The narrowing hole is an existing bug for every `const`. File it separately.

### 5. Say what the redeclare rule does inside a block

`parameterRedeclared` skips declarations inside a block, because a block has its own scope. If the new error copies that, `let n = 99` in a `map` block inside `for (n ...)` is accepted, and reads of it still give the loop's item (ran).

With the block edit from finding 3, skipping blocks is right, because the block's `n` then works. Without that edit, the plan leaves a silent wrong result it does not mention. Do not refuse the name inside blocks instead: `[x for x, i in xs]` compiles to a block containing `const x`, so the user would get an error about a `const` they did not write.

### 6. The plan leaves out the case where the write goes to a different variable

Ran. When another variable has the loop variable's name, there is no crash:

```
let row = { v: 0 }
for (row in rows) {
  row.v = 9
}
// rows is unchanged, and the outer row is now { v: 9 }
```

Rule 1 fixes this. It is worse than the crash because nothing reports it, so it belongs in the problem section and needs a test.

### 7. Correct the reason for not using a real local

The plan says a real local would make "every program's checkpoints grow by one copy of the item per loop". Since PR #1751, `Runner.loop` already stores `{ item, second }` on the frame every round, under a `__round_` key. The copy is there now.

I agree with leaving the larger design out of this PR. The reasons left are that it changes how a loop resumes and that the crash should not wait. The last row of the "same name" table is a further argument for doing it later: calls through a loop variable have the same confusion, and every such site needs its own fix while the list exists. File that one as its own issue.

### 8. Tests

Each case costs about 0.4 seconds, so CI time is not a concern.

Put them in files that exist. `tests/agency/loops/` does not exist. Use `tests/agency/forLoop.agency`, and `tests/agency/substeps/loop-item-kept.agency` for the pause case. That second file already tests that a `push` before and after a pause reaches the list, so the new node there needs only the field-assignment version.

Merge or drop:

- "Set a field" and "set an index" build their target in the same function. One node can do both.
- "Inside an `if`" uses the same code as the plain case. Drop it.

Add:

- An outer variable with the loop variable's name. Check that the list changed and the outer variable did not.
- `row.s = llm("...")` with a mocked reply.
- A field write after a nested loop that uses the same name.
- A block inside the loop with its own `let` of the same name. Check that the row is unchanged.
- For the refusals: `n++`, the second variable (`i = 0` in `for (x, i in xs)`), `n += 1` inside `if (n != null)`, and a block's own `n` being accepted.
- If the check is always on, one test that it refuses with the type checker off.

One test with a slice is optional. It goes through `lhs` as well.

### 9. Comprehensions: the reason is wrong, the conclusion holds

The plan expects that no assignment can appear in a comprehension. `+=` and `++` are expressions, so `[row.v += 1 for row in rows]` compiles, and it changes the rows (ran). It works because a comprehension becomes a `map` block and the variable becomes a block parameter. No change is needed beyond finding 3. Correct the sentence.

## Existing code that rule 2 would refuse

None. The search covered `stdlib/`, `lib/agents/`, `tests/`, the published packages, and the examples. It found no reassignment, compound assignment, or redeclaration of a loop variable inside its loop, no field write through one, and no nested loop that reuses a name. Six files do not parse. All six are broken on purpose, as test inputs. A rougher text search of Agency code inside `.ts`, `.md`, and `.json` files also found nothing.

The step "Fix any program that rule 2 now refuses" can be removed.

## Architecture and anti-pattern check

- **Effort and impact:** rule 1 is small and worth doing. Findings 1 and 3 add a few lines each. Rule 2 as a tree check is about the size of `paramRedeclaration.ts`.
- **State that must be set in order:** the mark that is set before the body and removed after it is this anti-pattern. The tree check avoids it.
- **Reuse:** AG4005 for reassigning is a good choice. The new redeclare error is justified, because the AG4012 message says "parameter" and tells the reader to assign to it, which is wrong advice here.
- **Documentation:** one paragraph in the guide is the right amount.

## Checked and found correct

- The cause, and the generated code shown in the plan (ran).
- All seven items in "What I found", `task.count += 1` working, and the AG4005 message for a destructured variable (ran).
- Block parameters do not have this crash, in `map` or `fork`, and a changed parameter survives a pause (ran). There is no separate issue to file for them.
- One function that answers "is this a loop variable" for both reads and writes is the right shape for rule 1 (reading).
- `lhs` is the single place for the slice, interrupt, function call, thread, and pipe forms. All five crash today (ran) and all five build their target through it (reading).
- `processPlainForLoop`, the second loop generator in the builder, does not use the list of loop variables. It needs no work, because nothing sets `insideHandlerBody` to true any more and the function is never reached (reading).

## Not tested

- The fix itself. Every statement about behavior after the change comes from reading the code.
- `static const row` with `for (row in rows) { row.v = 9 }`. It is refused today by the preprocessor, before the builder runs, so I expect it to stay refused after rule 1.
- `race` blocks, and writes through a loop variable inside a `finalize` block.
- The full test suite.
