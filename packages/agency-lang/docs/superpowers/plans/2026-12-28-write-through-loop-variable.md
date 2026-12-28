# Writing through a `for` loop's variable (issue #1754)

Second version, after the review in `2026-12-28-write-through-loop-variable-review.md`. The two rules are unchanged. What changed: rule 2 is a check that always runs, not a type checker error; `task.summary = llm(...)` is fixed too; the compiler's list of loop variables is corrected for nested loops and blocks; and the tests moved into existing files.

## The problem

Setting a field on the loop variable crashes:

```
for (task in tasks) {
  task.done = true
}
```

```
ERROR Node main crashed: Cannot set properties of undefined (setting 'done')
```

The loop body gets the item as a JavaScript parameter named `task`. A read uses that parameter. A write is compiled as if `task` were a local saved on the frame, which was never set:

```js
await runner.loop(2, __run3, async (__run4) => __stack.locals.tasks, async (task, _, runner2, __run4) => {
  await runner2.step(0, __run4, async (runner3, __run5) => {
    __stack.locals.task.done = true;   // should be: task.done = true
  });
});
```

The compiler keeps a list of the loop variables in scope (`loopVars` in `lib/backends/typescriptBuilder.ts`). The code that builds a read looks at the list. The code that builds a write target (`AssignmentEmitter.lhs`) does not.

When another variable has the same name, there is no crash, which is worse. The write goes to that variable and the list is unchanged:

```
let row = { v: 0 }
for (row in rows) {
  row.v = 9
}
// rows is unchanged, and the outer row is now { v: 9 }
```

## What goes wrong on main (`76321af21`)

I ran the first seven. The reviewer ran all of them.

- `task.done = true`, `task.tags[0] = "y"`, `row[0:2] = [9]`, and `row[0] = i` with `for (row, i in rows)` crash.
- So do `row.v = interrupt("value?")`, `row.v = mk()`, and a write from a block inside the loop.
- `name = "changed"` does nothing. The next read of `name` still gives the item.
- `let n = 99` inside the loop does nothing either.
- `n += 10` and `n++` work until the run pauses. `for (n in [1, 2]) { n += 10; interrupt(...); seen.push(n) }` returns `[11, 12]` when a handler approves and `[1, 2]` when a person does, because a resume hands the body the item again.
- `task.summary = llm("...")` calls the model and loses the reply, with no error. The generated code is `__stack.locals.task = await runPrompt(...)`: the `.summary` is gone. This one also happens with no loop. `obj.s = llm("hi")` replaces the whole of `obj` with the reply.
- After an inner loop that uses the same name, the outer loop's variable is forgotten: `for (x in a) { for (x in b) { }; x.v = 5 }`.

`task.count += 1` works today. A block parameter (`map(rows) as x { x.v = 9 }`, `fork`) has none of these problems.

## The fix

**Rule 1. A write to a field or index of the loop variable goes to the item.**

- `AssignmentEmitter.lhs` uses the bare parameter as its base when the name is a loop variable. The builder gives the emitter one function that answers "is this name a loop variable here", and the read path uses the same function.
- `processLlmCall` takes its target from `AssignmentEmitter.lhs`, with the access chain. Today it builds its own target and drops the chain. This fixes `task.summary = llm(...)` and `obj.s = llm(...)`.
- The list of loop variables is kept correctly:
  - A loop saves the list before its body and puts the saved list back after. Today it removes its names with a filter, which also removes an outer loop's entry of the same name.
  - While a block's body is compiled, the names the block declares or takes as parameters are left out of the list, and the list is put back after. Without this, rule 1 would send a block's own `x.v = 7` to the row.

**Rule 2. The loop variable itself cannot be assigned or declared again inside its loop.**

`name = "changed"`, `n += 10`, `n++`, and `let n = 99` in the loop body are refused when the file is compiled. To change the item, the program declares a new variable: `const changed = n + 10`.

This is a check on the tree, written beside `gotoRefusals` and `asyncRefusals` and called from `checkTreeRefusalsOrThrow` in `lib/compiler/buildSession.ts` and from the type checker, as those are. For each assignment, `+=`, or `++` it asks whether the nearest owner of the name is a `for` loop. It keeps no state. A block inside the loop that declares its own variable of the same name is accepted, since that variable now works.

## The decision in rule 2

**Rule 2 always runs. It does not depend on the type checker's settings.** The type checker is off unless a project turns it on, and with `enabled: true` it prints errors and the program still runs. A rule that lived only there would leave `n += 10` giving two different answers for most programs, with nothing printed.

The cost: a program that reassigns a loop variable compiles today and will not after this. The reviewer parsed all 2,293 tracked `.agency` files in the repo and the published packages, and none does.

It is also stricter than a destructured loop variable (`for ({ name, age } in people) { age = age + 1 }`), which is reported as AG4005 only when the type checker is on. I am leaving that as it is. Its variables are real locals, so reassigning one works and survives a pause.

I made this decision in the owner's place, so the PR waits for the owner's review before it merges.

## Steps

- Rule 1: the emitter, `processLlmCall`, and the two corrections to the list. Effort: small. Impact: high.
- Rule 2: the tree check, its message, and its two call sites. Effort: small. Impact: medium.
- Tests (below). Effort: small.
- One paragraph in `docs/site/guide/basic-syntax.md`, under the `for` loop: fields of the loop variable can be set, the variable cannot be reassigned. Effort: small.

One PR.

## Decisions

- **Refuse reassigning, do not make it work.** To make `n += 10` survive a pause, the loop variable would have to be a real local saved on the frame. That changes how a loop resumes, which PR #1751 changed two days ago, and the crash should not wait for it. It is the cleaner design: it would remove the list of loop variables, and every place that has to consult it. A call through a loop variable (`f()` inside `for (f in fns)`) has the same confusion today and is not fixed here.
- **The validated form is left alone.** `obj.v: number! = 5` also drops the access chain and replaces the whole object. It is rare and gets its own issue.

## Risks

- **The fix has not been built.** Every statement about behaviour after the change comes from reading the code.
- **A `static const` with the loop variable's name** (`static const row` and `for (row in rows) { row.v = 9 }`) is refused today before the builder runs. It should stay refused.
- **Not looked at:** `race` blocks, and writes through a loop variable inside a `finalize` block.

## Tests

In `tests/agency/forLoop.agency`:

- Set a field and an index in one node. Set through the second variable form.
- A field set from a block inside the loop.
- An outer variable with the loop variable's name: the list changes and the outer variable does not.
- `row.s = llm("...")` with a mocked reply, and `obj.s = llm("...")` with no loop.
- A field write after a nested loop that uses the same name.
- A block inside the loop with its own `let` of the same name: the row is unchanged.

In `tests/agency/substeps/loop-item-kept.agency`: set a field, pause, set another field. After a person approves, both fields are set on the items in the list.

Unit tests for the tree check: `name = x`, `n += 1`, `n++`, `let n = 1`, `i = 0` on the second variable, and `n += 1` inside `if (n != null)` are refused; a field write is accepted; a block's own `n` is accepted; `let n = 5; for (n in xs) { }; n = 7` is accepted. One test that the refusal happens with the type checker off.

## Files

1. `tests/agency/forLoop.agency` and its `.test.json`
2. The new tree check and its test, beside `gotoRefusals`
3. `lib/backends/typescriptBuilder.ts`
4. `lib/backends/typescriptBuilder/assignmentEmitter.ts`
5. `lib/compiler/buildSession.ts`, and the type checker's call site
6. `tests/agency/substeps/loop-item-kept.agency` and its `.test.json`
7. `docs/site/guide/basic-syntax.md`
