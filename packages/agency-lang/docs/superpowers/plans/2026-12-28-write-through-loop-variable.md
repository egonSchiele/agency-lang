# Writing through a `for` loop's variable (issue #1754)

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

## What I found by running programs on main (`76321af21`)

The issue names one form. These all go wrong, and they share the cause:

- `task.done = true` crashes.
- `task.tags[0] = "y"` crashes.
- `row[0] = i` with `for (row, i in rows)` crashes.
- A write from a block inside the loop crashes: `map([1]) as x { row.v = row.v * 2 }`.
- `name = "changed"` does nothing. The next read of `name` still gives the item. No error, no warning.
- `let n = 99` inside the loop does nothing either. Reads of `n` still give the item.
- `n += 10` works until the run pauses. `for (n in [1, 2]) { n += 10; interrupt(...); seen.push(n) }` returns `[11, 12]` when a handler approves and `[1, 2]` when a person does, because a resume hands the body the item again.

`task.count += 1` works today. It is built by other code, which does look at the list.

A destructured loop variable is already handled: `for ({ name, age } in people) { age = age + 1 }` is refused with `AG4005: Cannot reassign to constant 'age'`.

## The fix

Two rules, one for each kind of write.

**1. A write to a field or index of the loop variable goes to the item.** `AssignmentEmitter.lhs` uses the bare parameter as its base when the name is a loop variable, as a read does. The builder passes the emitter one function that answers "is this name a loop variable here", and the read path uses the same function, so the two cannot disagree again.

**2. The loop variable itself cannot be assigned or declared again inside its loop.** The type checker refuses it:

- `name = "changed"` and `n += 10`: the existing error `AG4005: Cannot reassign to constant`. The type checker declares the loop's item and second variable as constants while it checks the body. This is what a destructured loop variable gets today.
- `let n = 99`: a new error modelled on the existing `parameterRedeclared`, which refuses `let` on a parameter name for the same reason: "Reads after the redeclare would still see the parameter."

To change the item, the program declares a new variable: `const changed = n + 10`.

## Steps

- Rule 1 in the compiler. Effort: small. Impact: high, this is the crash.
- Rule 2 in the type checker: constant for the body, and the redeclare error with its entry in the diagnostics registry and explanations. Effort: small. Impact: medium, it turns three silent wrong results into compile errors.
- Fix any program in `stdlib/`, `lib/agents/`, the published packages, and the tests that rule 2 now refuses. I do not know of any. `make` will show them. Effort: unknown until built, expected small.
- Tests (below). Effort: small.
- One paragraph in `docs/site/guide/basic-syntax.md`, under the `for` loop: fields of the loop variable can be set, the variable cannot be reassigned. Effort: small.

One PR.

## Decisions

- **Refuse reassigning, do not make it work.** To make `n += 10` survive a pause, the loop variable would have to be a real local saved on the frame. That is a larger change: it touches how a loop resumes, which PR #1751 changed two days ago, and every program's checkpoints would grow by one copy of the item per loop. Refusing it is small, and matches what a destructured loop variable does today. Making the loop variable a real local would also remove the `loopVars` list entirely, which is the cleaner design. I am not proposing it here because the crash should not wait for it.
- **Rule 2 breaks programs that compile today.** `n += 10` on a loop variable works now when the run never pauses. After this it is a compile error. I think that is right: the program gives a different answer depending on whether a handler or a person approved, and nothing tells the author.
- **Constant only for the body.** The type checker keeps one scope per function, so a constant mark would outlive the loop. `let n = 5; for (n in items) { }; n = 7` compiles today and returns 7. The mark is removed when the body has been checked, so this still compiles.
- **Reuse AG4005 for reassigning.** A destructured loop variable already reports it. One message for both forms.

## Risks

- **Other places that build a write target.** `lib/backends/typescriptBuilder.ts` calls `ts.scopedVar` for a write in a few places outside the emitter (the validated assignment near line 3735, and near lines 4067 and 4132). Each needs a look. With rule 2 in place, those that only handle a bare `name = value` cannot be reached for a loop variable.
- **Comprehensions.** `[row.v for row in rows]` binds a variable too. A comprehension body is an expression, so I expect no assignment can appear there. The builder should confirm it.
- **`fork` and other blocks have parameters, not loop variables.** I did not test writes through a block parameter. If they crash too, that is a separate issue to file, not part of this PR.

## Tests

`tests/agency/loops/` (or the nearest existing folder for `for` loops), one file, one node per case:

- Set a field. Set an index. Set through the second variable form (`for (row, i in rows)`).
- Set a field inside an `if` in the loop, and from a block inside the loop.
- Set a field, pause, set another field: `task.count = 1; interrupt(...); task.done = true`. After a person approves, both fields are set on the items in the list. This checks the write after a resume lands on the list's own item.

Type checker unit tests: `name = x`, `n += 1`, and `let n = 1` on a loop variable are each refused; setting a field is accepted; `let n = 5; for (n in xs) { }; n = 7` is accepted.

A builder test for the generated write target is not needed: the execution tests fail on a wrong target.

## Files

1. The new execution test file and its `.test.json`
2. `lib/typeChecker/scopes.ts` and its test
3. `lib/typeChecker/scope.ts`
4. `lib/typeChecker/diagnostics.ts`, `diagnosticExplanations.ts`
5. `lib/backends/typescriptBuilder/assignmentEmitter.ts`
6. `lib/backends/typescriptBuilder.ts`
7. `docs/site/guide/basic-syntax.md`
