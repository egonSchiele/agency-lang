# A call in the argument of a call under `with` runs once across a pause

Issues: #1686, and #1687 for the `async` call under `with`. Builds on PR #1685 and its plan, `docs/superpowers/plans/2026-12-22-try-resume-desync.md`.

## The problem and the fix

A call written under `with approve`, `with reject` or `with propagate` runs the calls in its arguments a second time when the run is resumed after a pause. This is the smallest program that shows it:

```
effect test::gate { a: number }

def inc(n: number): number {
  return n + 1
}

def gatedN(a: number, b: number): number {
  raise test::gate("ok?", { a: a })
  return a
}

node main() {
  const n = gatedN(inc(1), 2) with propagate
  return n
}
```

After the pause is answered, the run returns this failure where it should return `2`:

```
Resume desync: function "inc" tried to claim the saved state of "gatedN"
```

The hoist pass gives every call in an argument its own statement, so that a resume skips the calls that already finished. `docs/dev/compiler/hoist-calls.md` explains why. The pass leaves a `with` statement whole, because a `with` statement holds exactly one statement. So `inc(1)` stays inline and runs again on resume.

The fix is for the pass to lower the statement inside a `with` the way it lowers any other statement. When the lowering produces more than one statement, they go inside a `handle` block with the same builtin handler. The pass already does this for a `with` statement that holds the `?` operator and, since #1685, for one that holds a tried call with a call in its arguments. This plan makes it the rule for every `with` statement.

## Outline

| Step | Effort | Impact |
|---|---|---|
| 1. Change the `withModifier` case of `rewriteStatement`, and remove `rewritesWithStatement` | small: 13 lines added and 29 removed in the prototype | high: this is the fix |
| 2. Make `hoistPositions` treat a `with` statement as the statement it wraps | small, 4 lines | high: the type checker must agree with the pass |
| 3. Unit tests in three existing test files | small, about 80 lines | high |
| 4. Two new end-to-end tests in existing folders | small, about 200 lines with their JSON | high |
| 5. One line added to an existing generator fixture | 1 line of source, 41 lines of generated code | medium |
| 6. Dev docs: four docs, about 20 lines changed | small | medium |

No change to `lib/backends/typescriptBuilder.ts`, `lib/runtime/`, interrupt code, or the checkpoint format. A `handle` block already compiles to the same `runner.handle` call a `with` statement does (`processHandleBlockWithSteps` and `processWithModifier`, `lib/backends/typescriptBuilder.ts:4437-4476`).

## The change

Today (`lib/preprocessors/hoistCalls.ts:265-289`), the `withModifier` case asks `rewritesWithStatement(stmt)` and returns the statement untouched when the answer is no. The new case:

```ts
case "withModifier": {
  const lowered = rewriteStatement(stmt.statement, counter);
  if (lowered.length === 1) {
    return [{ ...stmt, statement: lowered[0] }];
  }
  return [
    {
      type: "handleBlock",
      body: lowered,
      handler: { kind: "functionRef", functionName: stmt.handlerName },
      loc: stmt.loc,
    } as unknown as AgencyNode,
  ];
}
```

As built, the `handleBlock` literal moved into `handleBlockFor` in `lib/types/withModifier.ts`, because the `async` change builds the same node. That removed the `as unknown as AgencyNode` cast the old line had. The one-statement branch is needed: a `with` statement holds exactly one statement, and keeping the node keeps every `with` statement that lowers to itself compiling to the same bytes. `rewritesWithStatement` (`hoistCalls.ts:566-576`) has no caller left and is removed. So is `containsUnwrap` in `lib/utils/node.ts`, which only that function called.

In `lib/preprocessors/hoistPositions.ts:113-118`, `bodyStatus` returns `status` for every `withModifier` owner, where today it does so only when `rewritesWithStatement(owner)` is true. `static` keeps its `"stuck"` ruling. The plan review found one shape where that is wrong, an `async` call under `with`. The section on #1687 below settles it.

The measurements below were made with this change as a prototype, and again after the build.

### Generated code for the smallest program

Before, with the halt guards trimmed. `inc` is inside the step that calls `gatedN`:

```js
await runner.handle(1, __run3, async (__run4, __data) => propagate(), async (runner2, __run4) => {
  await runner2.step(0, __run4, async (runner3, __run5) => {
    __stack.locals.n = await __call(__run5, gatedN, {
      type: "positional",
      args: [await __call(__run5, inc, { type: "positional", args: [1] }), 2]
    });
    // halt guards
  });
});
```

After. `inc` has step 0 and `gatedN` has step 1, both inside the same `runner.handle` call:

```js
await runner.handle(1, __run3, async (__run4, __data) => propagate(), async (runner2, __run4) => {
  await runner2.step(0, __run4, async (runner3, __run5) => {
    __stack.locals.__hoist_0 = await __call(__run5, inc, { type: "positional", args: [1] });
    // halt guards
  });
  await runner2.step(1, __run4, async (runner3, __run5) => {
    __stack.locals.n = await __call(__run5, gatedN, {
      type: "positional",
      args: [__stack.locals.__hoist_0, 2]
    });
    // halt guards
  });
});
```

The `with` statement is step 1 of the node in both. The statements after it keep their step numbers. The whole diff of the compiled file is those lines, the module fingerprint, and one more source-map entry.

## Key decisions

### 1. The condition: lower every `with` statement, and wrap when there is more than one statement

The issue proposed a narrower condition: rewrite when lowering the inner statement produces any temp. The owner chose the wider rule above. The two differ in three places.

- **A call inside a block body under `with`.** In the statement below, lowering produces no statement beside the assignment, because the temp for `inc(x)` belongs inside the block. The narrow condition leaves the statement whole, and the bug remains. The wide rule lowers the block body and keeps the `with`. I ran this node on both builds. Unchanged, it ends in the same resume desync. With the prototype it pauses twice and returns `[2, 3]`.

  ```
  const r = map([1, 2]) as x {
    return gatedOuter(inc(x), 0)
  } with propagate
  ```

- **The `?` operator inside a block body under `with`.** The narrow condition has to keep its separate `containsUnwrap` clause for this shape, because it also produces no sibling temp and a `?` left in place throws in codegen. I read this from the code and did not build the narrow version. The wide rule needs no clause.
- **The type checker.** With the wide rule `hoistPositions` has no rule of its own for `with`: a position is liftable under `with` exactly when it is liftable without it. With the narrow condition the checker has to run a trial lowering of every `with` statement to learn whether the pass rewrites it.

The wide rule is also less code: the prototype's diff is 13 lines added and 29 removed in `hoistCalls.ts`, and 2 added and 4 removed in `hoistPositions.ts`. The narrow condition is a change of about three lines. In `stdlib` and `lib/agents` both change the same statements, because no shipped `with` statement has a block body.

### 2. The top level is not touched

The `with` statement at the top level of a file is not touched. The pass enters only function and node bodies (`hoistCallsInProgram`, `hoistCalls.ts:76-90`), and a top-level initializer cannot pause.

### 3. One line in an existing fixture

I regenerated every fixture with the prototype and none changed, because no fixture has a call in the argument of a call under `with`. `tests/typescriptGenerator/withModifier.agency` and `expectedFunction.agency` each have a `with` statement with no call in its arguments, and both regenerate to the same bytes. To pin the new generated code as text, add one line to `withModifier.agency`:

```
  print(foo()) with reject
```

I measured it: `withModifier.mjs` gains 38 lines and loses 3. No new fixture file.

## What I measured

### Which compiled modules change (point 1)

I compiled what `make` compiles, with the unchanged compiler and with the change, and compared the 205 compiled files byte for byte: the 122 modules of `stdlib/` and the 83 under `lib/agents/` in the folders `agency-agent` (74), `eval` (5), `optimize` (2), `policy` (1) and `review` (1). The plan review counted 203 from a different set of agent folders and found the same 11.

- 194 are identical.
- 11 changed. Eight are data connectors: `stdlib/data/wikidata`, `usaspending`, `finance/edgar`, `news/gdelt`, `people/littlesis`, `social/bluesky`, `tech/hackernews`, `tech/yc`. Three are agent modules under `lib/agents/agency-agent/lib/`: `projectContext`, `globalInstructions`, `sessionChanges`.

These are the 11 modules that hold the 27 shipped statements the issue counted. A grep finds about 91 one-line `with` statements in 46 shipped source files. The 57 in the 35 other files compile to the same bytes, and so do the 7 statements in the changed modules that have no call in their arguments, such as `const made = mkdir(folder) with approve`. A `with` statement whose inner statement lowers to itself compiles as before: the existing unit test `leaves a tried call with no call argument under with approve untouched` compares the trees and passes with the prototype.

After the build, with the `async` change included, the same 11 changed and no other, and `agent.agency`, `lib/repl.agency` and `stdlib/ui/cli.agency` are byte-identical to `origin/main`.

### Handlers (point 2)

Handlers are safety infrastructure, so this part has the most evidence.

**Every lifted statement is inside the handler region.** The lowered statements are the `body` of the `handle` block, and the builder emits a block's body inside the callback of `runner.handle`. The generated code above shows both steps inside it.

**The handler is registered before any lifted call runs, and again on a resume.** `Runner.handle` (`lib/runtime/runner.ts:885-947`) pushes the handler and then runs the callback. It returns early without pushing only when the whole block has finished (`getCounter() > id`). A resume that is partway through the block has not passed that id, so the handler is pushed again, and then the finished steps inside are skipped. The handler is removed in a `finally`. This is the code path a hand-written `handle` block uses.

**What the handler covered before and after, for an interrupt raised by the argument.** Before the change the argument was evaluated inside the `with` statement's one step, which was already inside `runner.handle`. So the handler covered the argument before, and it covers it after. Coverage does not change in either direction. I ran 66 cases on both builds. Each case is one node, run to the end twice, once answering every pause with an approval and once with a rejection. The nodes cover the three builtins with:

- an interrupt raised by the argument, `const n = plain(gatedArg(1)) with reject`
- an interrupt raised by the outer call, `const n = gatedOuter(inc(1), 2) with reject`
- both, the `return` form, the bare call form, the statement in a loop, and a JavaScript function as the argument
- the statement inside an outer handler that rejects, approves, or returns `propagate()`

52 of the 66 give identical results on both builds: the same pauses in the same order, the same final value, and the same number of runs of each function. Every `with approve` and `with reject` case that does not pause is in that group. For example, `plain(gatedArg(1)) with reject` rejects the argument's interrupt on both builds, and `with approve` approves it on both.

The 14 that differ are the cases that pause and resume. Twelve returned the resume desync before. They now return the value after an approval and the rejection after a reject. Two are the JavaScript argument, which ran twice before and runs once now.

**After a resume.** One more node puts the statement `gatedOuter(gatedArg(1), 2) with approve` inside an outer handler that propagates only the argument's effect. The run pauses once, on the argument. After the answer, the outer call's interrupt is approved by the `with approve` handler and there is no second pause. That shows the handler is registered on the resume that skips step 0.

An interrupt cannot pause the run inside `with reject`, because every interrupt raised there is rejected at once. So there is no resume case for it.

### Every statement kind `with` can wrap (point 3)

The parser accepts five (`withModifierParser`, `lib/parsers/parsers.ts:6944-6978`).

| Inner statement | What the pass does | Evidence |
|---|---|---|
| assignment, `const n = f(g(x)) with approve` | temps and the assignment in a `handle` block | ran it |
| return, `return f(g(x)) with propagate` | temps and the `return` in a `handle` block. The return leaves the function, as it does from any `handle` block | ran it: returns `4` after an approval |
| bare call, `f(g(x)) with propagate` | temps and the call in a `handle` block | ran it |
| `static` or another modified assignment | left whole. `static` stays opaque, and it is legal only at the top level, which the pass does not enter | read |
| async call, `let n = async f(g(x)) with approve` | `asyncDesugar` runs before this pass. It puts `g(x)` in a `handle` block of its own before the fork. See the section on #1687 | ran it |

Shapes the pass still leaves inline:

- **The right side of `&&`, `||` or `??`.** `const r = flag && gatedOuter(inc(1), 2) with propagate` still ends in the resume desync on both builds. The same statement without `with` does too. It stays on the list of residual shapes.
- **A nested interrupt and a checked cast** are lifted under `with` now, as they are without it. See the behaviour changes below.

**The type checker agrees with the pass by construction.** The pass lowers the inner statement with the function it uses for every statement, and `hoistPositions` gives the inner statement the status it gives every statement. The agreement test in `hoistPositions.test.ts` runs both on the same programs. With the prototype, all its rows pass, including the existing row `use(target()) with approve`, which is now liftable and lifted.

### The upgrade note (point 4)

The generated code of the 11 modules above changes, so their checkpoint fingerprints change. A run that is paused inside one of them cannot resume after the upgrade. This is the same kind of note #1685 carried for `safeBash.agency`. This section goes in the PR description.

**A saved `agency agent` session that is paused at its prompt keeps working.** Such a session is paused in `agent.agency`, `lib/repl.agency` and `std::ui/cli` (`docs/dev/agents/agent-sessions.md`). None of the three is among the 11. The newest saved session on this machine records fingerprints for exactly those three modules.

**A served agent** waiting on an approval inside a data connector gets HTTP 409 on `/resume` and has to send the request again.

**A saved session can be paused inside `sessionChanges` or `projectContext` only while an approval prompt is on screen.** Every submitted line, a slash command included, runs with deferral on (`_setDefersUndecided`, `lib/stdlib/agentReplSession.ts:96`). An interrupt no rule decides then gets `propagate()` from the policy handler (`answerByPolicy`, `stdlib/policy.agency:1509-1511`), which outranks `with approve`. The session is saved at that point, restored in the same process, and the person is asked. Once they answer, the line ends and the next save is at the prompt. So the only session this upgrade ends is one whose terminal was closed while one of the prompts below was showing. I read this from the code and the docs and did not run the agent to see it.

A first interactive run asks the person to pick `minimal` or `recommended`, and a first run with no terminal saves `recommended` (`getPolicyForAgent`, `lib/agents/agency-agent/lib/policy.agency:102`). What a rule decides for a user on `recommended`:

| Module | When it raises under `with approve` | On `recommended` |
|---|---|---|
| `sessionChanges` | `/preset save` reads and writes `settings.json` in the agent home | The read is approved by a rule (`settingsReadRule`). The write has no rule, on purpose (`lib/runtime/builtinPolicies.ts`, the comment above `settingsReadRule`). So every `/preset save` shows one `std::write` prompt, and a session closed while that prompt is showing cannot be continued after the upgrade |
| `projectContext` | Only in a line sent after the agent's working directory changed. It reads `AGENTS.md` or `CLAUDE.md`, where one exists, in each folder from the repository root down to the new directory | Reads under the launch directory are approved by a rule (`readScopeRules`, `{.,./**}`). A read is left to the prompt only when an instruction file exists in a folder outside the launch directory: the agent was started in a subfolder of a repository, or a coder moved outside the launch directory. The scratch folder's `mkdir` is approved by a rule |
| `globalInstructions` | Never in a line. Its read runs from a `static` initializer at process startup | Not reachable |

`with-writes` gives the same answers, because its write scope is the launch directory and the agent home is outside it. `approve-all` decides everything, so no session is ever paused in these modules. `minimal` has no file rules at all. Under it, or under a custom policy with no read rule for the launch directory, every `projectContext` read after a move is left to the prompt, and so are the read and the write of `/preset save` and the read of `/preset <name>`.

### Evaluation order and other behaviour changes (point 5)

1. **A call in the argument of a call under `with` runs once across a pause.** This is the fix.
2. **Evaluation order.** The lifted calls keep their order. A lifted call now runs before a plain variable in an earlier argument is read, which is the rule for every statement outside `with`. All 23 connector statements have the shape `connectorFetch(BASE, DOMAINS, buildPath(args))`, where the other arguments are constants and the lifted call builds a string, so nothing observable changes. The four agent statements lift `join(dir, name)`, `instructionFolders(dir)` and `modelChoices()`, with the same result.
3. **A checked cast to a tagged type under `with` is accepted.** `const n = plain(a as Positive!) with approve` was refused with AG1017. The pass now lifts the cast inside the `handle` block, so the checker accepts it. One existing test in `castPositions.test.ts` pins the refusal and has to change.
4. **A nested interrupt under `with` compiles.** `const n = plain(interrupt test::arg("arg?", { n: 1 })) with approve` failed the build in esbuild with `Unexpected "const"`. It now compiles, and the interrupt is raised inside the handler.

For 3 and 4 I ran each statement under `with` beside the same statement in a `handle` block, with the prototype. All six pairs give the same result:

| Statement | `approve` | `reject` |
|---|---|---|
| the nested interrupt | approved, the call runs | rejected, the node returns the rejection, the call does not run |
| the cast, a valid value, with a validator that raises an interrupt | `success(5)` | the rejection |
| the cast, an invalid value, same validator | the failure `must be positive` | the rejection |
5. **A call inside a block body under `with` is lifted inside the block**, as in decision 1.

Existing tests, run once with the prototype after recompiling `stdlib` and the agents with it. All passed:

- `tests/agency-js`: `data-finance-edgar`, `data-news-gdelt`, `data-people-littlesis`, `data-tech-hackernews`, `data-tech-yc`, `data-usaspending`, `data-wikidata`, `agent-global-instructions`, and the #1685 and `?` tests `try-handle-resume`, `try-argument-behaviour`, `try-argument-resume`, `try-argument-llm`, `unwrap-resume`. Bluesky has only a `-live` test, which I did not run.
- `data-wikidata` logs `Resume desync` on two lines with the unchanged build and on none with the prototype.
- `tests/agency/handlers` (81 tests), `tests/agency/hoist` (14), `tests/agency/unwrap` (20), `tests/agency/return-with-modifier.agency` (1).
- Agent tests: `projectContext` (11), `grounding` (3), `presetSession` (50), `presets` (19). No test calls `saveToPreset` or `changePreset` in `sessionChanges` directly.
- `pnpm run typecheck` and `pnpm run lint:structure` pass.
- Six unit test files, 208 tests: 206 pass. The two that fail pin the old rule, and step 3 rewrites them.

## For the PR description

- The upgrade note above, with its table.
- Behaviour changes 1 to 5. Changes 3 and 4 are programs the compiler refused and now accepts: a checked cast to a tagged type under `with`, and a nested interrupt under `with`. Each is covered by the handler the author wrote, and the handler test pins that.
- What it does not fix: the right side of `&&`, `||` or `??`, and the cast before a `fork` in the appendix.
- That it also fixes #1687, with the before and after table.
- The module counts, and that no file under `lib/backends`, `lib/runtime` or the checkpoint schemas changes.

## Tests to add

**Unit, in existing files.**

- `lib/preprocessors/hoistCalls.test.ts`. Rewrite `with-modified statements are opaque` (line 452) and `leaves a with statement with no unwrap untouched` (line 1009), which pin the old rule. The first still passes with the change, because it counts temps at the top level only, so its rewrite also asserts that the body is a `handleBlock` followed by the `return`. New cases: the temp and the statement in one `handleBlock`, for the assignment, `return` and bare call forms and for each builtin; a `with` statement with nothing to lift equals its input; a call on the right of `&&` under `with` is not lifted; a block body under `with` is lowered and the statement stays a `withModifier`.
- `lib/preprocessors/asyncDesugar.test.ts`. Two cases for an `async` call under `with`.
- `lib/preprocessors/hoistPositions.test.ts`. Four new rows in `PROGRAMS`: the right of `&&` under `with`, a `return` under `with`, a block body under `with`, and an argument of an `async` call under `with`. The test now runs `asyncDesugar` before the pass, as production does.
- `lib/typeChecker/castPositions.test.ts`. Move the row `use(a as Positive!) with approve` (line 84) from the refused list to the allowed tests, add a refused row for a cast on the right of `&&` under `with`, and an allowed row for a cast in the argument of an `async` call under `with`.

**End to end.**

- `tests/agency/hoist/with-argument-pause.agency` and its `.test.json`. The smallest program above, with an approval and with a rejection, plus the `return` form, the bare call form, the statement in a loop, and a block body under `with`, which is the shape that decided the wide rule. Each node also returns how many times `inc` ran, counted in a global. Every row is red on the unchanged compiler.
- `tests/agency/handlers/with-modifier-argument.agency` and its `.test.json`. For each builtin: an interrupt raised by the argument and one raised by the outer call. Then the statement inside an outer rejecting handler, and the after-resume node described under "Handlers". Then a `return` under `with` inside a loop, followed by an interrupt that must pause because the handler left with the function. Then the two newly accepted programs, each beside the same statement in a `handle` block. Then the `async` rows from the section on #1687. The file as a whole is red on the unchanged compiler, because it holds a nested interrupt under `with`, which fails the build there. Its rows exist so that a later change cannot move a lifted statement out of the handler.

For each new test I will break the line it guards and see it fail, as in #1685. For the handler test, that means building the `handle` block with an empty body and the temps before it.

## Docs

More than a sentence or two, because four docs state the old rule. About 20 lines in all.

- `docs/dev/compiler/hoist-calls.md`: the `with`/`static` row of the table, the `with` bullet under "Calls in a `try` operand", and the residual list under "The tripwire".
- `docs/dev/language/with-approve.md`: the paragraph on a `with` statement that compiles to more than one step.
- `docs/dev/language/unwrap-operator.md`: the "Under `with approve`" section, the sentence on the two `hoistPositions` rules, and the `containsUnwrap` line in the file list.
- `docs/dev/language/interrupt-as-value.md`: it lists `label(interrupt feel("q")) with approve` as a shape that fails the build. That example goes.

Four comments also describe a `with` statement as opaque: the header of `hoistCalls.ts`, `lib/typeChecker/asyncChecks.ts:73-77`, `lib/utils/expressionSlots.ts:331-334`, and `lib/preprocessors/hoistPositions.ts:89-90`. The slot in `expressionSlots.ts` stays `opaque` for generic walkers, and its comment says the hoist pass has its own case. `docs/dev/runtime/async.md` gains a section for the `async` call under `with`.

## Risks

- **The handler region.** A mistake here would run a lifted call outside the handler the author wrote. The lowered statements are the block's body by construction, and the handler test pins it.
- **A user's module with the shape** changes its generated code too. A run of theirs that is paused inside such a module cannot resume after they upgrade.
- **Newly accepted programs.** Changes 3 and 4 make the compiler accept programs it refused. Both are lifted by the same code that lifts them outside `with`.

## Not verified

- I did not run the `-live` connector tests or the full suites. CI runs the full suites.
- I read the policy answers in the upgrade note from the code and did not run the agent to see a prompt.
- The one-statement branch of the new case keeps the `with` node. I did not measure a version that always builds a `handle` block.

## Files

Largest diff first.

1. `tests/agency/handlers/with-modifier-argument.agency` and `.test.json` (new)
2. `tests/agency/hoist/with-argument-pause.agency` and `.test.json` (new)
3. `lib/preprocessors/hoistCalls.test.ts`
4. `tests/typescriptGenerator/withModifier.mjs` (regenerated) and `withModifier.agency` (one line)
5. `lib/preprocessors/hoistCalls.ts`
6. The four dev docs
7. `lib/preprocessors/hoistPositions.test.ts`, `lib/typeChecker/castPositions.test.ts`
8. `lib/preprocessors/asyncDesugar.ts` and its test file
9. `lib/preprocessors/hoistPositions.ts`, `lib/utils/node.ts`, and comments in `lib/typeChecker/asyncChecks.ts` and `lib/utils/expressionSlots.ts`

## The `async` call under `with` (issue #1687)

The plan review found that the wide rule made the checker accept `let n = async plain(a as Positive!) with reject`, which main refuses with AG1017, while the cast's validator ran outside the handler. The cause is #1687: `asyncDesugar` copies what an async call reads into `const __async_arg_N` statements before the fork (`snapshotCall`), and the `with` was rebuilt around the call alone. The first build kept a `"stuck"` ruling for this shape. The owner then asked for the gap to be closed here if the change was small, and it was.

**The change.** `underTheHandler` in `asyncDesugar.ts`, 17 lines: when the async statement is under `with` and has temporaries, they go in a `handle` block with the same builtin handler.

```
handle {
  const __async_arg_0 = gatedArg(1)
} with reject
parallel(shared: true) {
  seq {
    let n = plain(__async_arg_0) with reject
  }
  seq {
  }
}
```

The `handle` block holds only the temporaries. It must not hold the `parallel` block, because a handler around the block would answer the statements that run beside the call, which the author did not put under `with`. The call keeps its `with` inside its arm, and the join is where it was. With the gap closed the `"stuck"` ruling is removed, so the checker follows the general rule.

Results, calling each node from JavaScript and answering a pause with an approval. Every node is `let n = async plain(X) with H`, then `return n`:

| `X`, handler | main: checker, run | after: checker, run |
|---|---|---|
| `gatedArg(1)`, `reject` | accepted. Pauses on `test::arg`, then returns `2` | accepted. No pause, returns the rejection |
| `gatedArg(1)`, `approve` | accepted. Pauses, then returns `2` | accepted. No pause, returns `2` |
| `gatedArg(1)`, `propagate` | accepted. Pauses, then returns `2` | the same |
| `a as Positive!`, `reject` | AG1017 | accepted. No pause, returns the rejection |
| `5 as Positive!`, `reject` | AG1017 | accepted. No pause, returns the rejection |
| `risky()?`, `reject` | accepted. Pauses on `test::arg`, then returns the value | accepted. No pause, returns the rejection |
| `interrupt test::arg(...)`, `reject` | accepted, then the build fails in esbuild | accepted. No pause, the call does not run, and `n` is left unset, as in the `handle` block form |

The `handle` block forms, `handle { let n = async plain(gatedArg(1)) } with reject` and `with approve`, gave the rejection and `2` with no pause on main, and the `with` forms now match them.

No shipped module and no fixture has an `async` call with an argument under `with`, so this part changes no compiled module and no fixture. `tests/agency/async` passes (66 tests).

**Tests.** Rows in the handler test: the argument's interrupt under `reject`, `approve` and `propagate`, the call's own interrupt under each, a resume, and the cast under `reject`. The `reject`, `approve` and cast rows for the argument are red on main. The `propagate` row sits inside an outer approving handler, so it is red on main too: there the outer handler approves the argument and nothing pauses.

## Appendix: for a separate issue

Found while testing. Not caused by this PR, and independent of `with` and `async`.

**An assignment whose whole right side is a checked cast does not stop when its validator raises an interrupt that no handler settles.**

```
effect test::gate { n: number }

let notes: string[] = []

def isPositive(value: number): Result<number> {
  raise test::gate("validate?", { n: value })
  if (value > 0) {
    return success(value)
  }
  return failure("must be positive")
}

@validate(isPositive)
type Positive = number

def note(text: string) {
  notes.push(text)
}

export node castOwnLine() {
  const a: any = 5
  const v = a as Positive!
  note("after the cast")
  return { notes: notes, v: v }
}
```

On main (`660d5193d`) and on this branch, called from JavaScript: the node returns with no pause, `notes` is `["after the cast"]`, and `v` is a list of one `test::gate` interrupt. The interrupt reaches a person only if `v` is later passed to a call.

`const r = a as Positive! with propagate` in place of the cast line gives the same result. Main refuses that statement with AG1017, and this PR accepts it, as it accepts the same statement in `handle { } with propagate` or with no handler. A refusal under `with` alone would protect no one, so the general rule stays. `with approve` and `with reject` settle the interrupt at once and are not affected.

One consequence is a resume desync when a `fork` follows the cast: `const t = a as Positive!` and then `const r = fork([1]) as x { return plain(t) }` pauses, and after an approval returns `Resume desync: function "__block_0" tried to claim the saved state of "main"`. `let n = async plain(a as Positive!)` lowers to that shape and fails the same way, with or without `with propagate`.
