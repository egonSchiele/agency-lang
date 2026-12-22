# Review of the plan for issues #1506 and #1629 (a call in the argument of a tried call runs again on resume)

Date: 2026-12-22. Plan reviewed: `docs/superpowers/plans/2026-12-22-try-resume-desync.md`. I applied the builder's prototype (`prototype4.patch`), built it, ran programs against it and against the unchanged build, and then reverted it. My logs are in `/private/tmp/claude-501/s/625452844567/scratchpad/logs/try-desync-review/`.

## Verdict

The design is correct, and I could not break it. I ran about sixty small programs on both builds, covering every shape in the review brief, and each one either behaved the same as today or ran its argument once where today it runs twice or desyncs. The plan needs two changes before it is built: Task 8 has to come out of the text, and one case of `destructiveRan` changes although the decision was that it stays as it is today.

## Findings

### 1. Must-fix: Task 8 is still in the plan, in seven places

The decision is that `lib/agents/agency-agent/lib/repl.agency` is not changed in this PR, because any edit to it ends every saved `agency agent` session. The plan still tells the builder to make that edit. A builder who follows the plan as written will make it.

The places:

- Outline, item 8.
- Risks, item 3, second sentence ("Task 8 adds `lib/repl.agency` to the changed modules").
- "Files this plan touches", the last line.
- "What the upgrade means for saved runs": the line "`lib/agents/agency-agent/lib/repl.agency`, through Task 8" in the list of changed modules, and the bullets "With Task 8", "Removing only the comment" and "So at this moment Task 8 would be the only reason".
- The whole of "Task 8: the workaround in the agent".
- "Not verified", the last bullet.
- "Open questions", item 1.

The change I want: delete those passages, and state once, in "What the upgrade means for saved runs", that `repl.agency` is left alone on purpose and why. Finding 3 covers the `make` step that Task 8 carried.

### 2. Must-fix: `destructiveRan` changes when a destructive argument throws

The decision is that `destructiveRan` when an argument throws stays as it is today. The plan keeps it for one case, a destructive tried call whose argument throws (`stampTriedCall`). It changes it for the opposite case: a tried call that is not destructive, with an argument that is a destructive JavaScript function and throws.

The program:

```
import { destructive boomD } from "./helpers.js"

def wrap(s: string): string {
  return "[${s}]"
}

def inside(): any[] {
  const r = try wrap(boomD("destructive argument threw"))
  return [r]
}

export node insideNode() {
  const out = inside()
  return out
}
```

`boomD` is `export function boomD(message) { throw new Error(message); }`. The function returns the failure inside a list so that the stamp a function puts on a failure it returns does not hide the value the `try` produced.

| Build | `destructiveRan` on `r` |
|---|---|
| unchanged | `false` |
| prototype | `true` |

Logs: `d2-main.json` and `d2-proto.json`.

The cause is in `processTryExpression` (`lib/backends/typescriptBuilder.ts:1536` to `1541`). It adds `destructiveRan: true` to the failure options when `node.call` names a destructive function. For a lifted argument, `node.call` is the argument's own call. The generated code for `try takesString(wipe("x"))` in the builder's behaviour test shows it. The argument's step carries the option, and the tried call's step does not:

```js
__stack.locals.__hoist_0 = await __tryCall(__run3.log, async () => await __call(__run3, wipe, {
  type: "positional",
  args: [`x`]
}), {
  checkpoint: __run3.ctx.getResultCheckpoint(),
  functionName: "destructiveArgument",
  args: __stack.args,
  destructiveRan: true
}, {
  earlier: [],
  isArgument: true
});
```

Today the whole operand is one `try`, and its options are worked out from the tried call alone.

Two sentences in the plan are wrong for the same reason. "Behaviour that stays the same" says a lifted argument "is handed the same failure options as the tried call". The rule for `hoist-calls.md` in Task 7 says the same. Three of the four options are the same. `destructiveRan` is worked out per call.

The change I want: in `processTryExpression`, do not add the `destructiveRan` option when `node.isArgument` is set. The failure built from the argument's throw is then born without the mark, and `stampTriedCall` adds the mark when the tried call is destructive, which is what happens today in both cases. I did not build this change, so the builder should confirm it with the program above. Add that program as a row of `try-argument-behaviour`, expecting `false`, and keep the existing row `destructiveCalleeArgumentThrowsNode`, which expects `true`. If the builder's side prefers the new value, that is a decision for the owner, and the case then belongs in "Behaviour that changes" and in the PR description.

The flag on the calling function is not affected. A function that fails later still reports `destructiveRan: true` on both builds (`probe3-proto.json` and `probe2-main.json`, node `destructiveArgThrowsThenFailsNode`).

### 3. Should-fix: no step compiles the shipped modules with the new compiler and runs them

Seventeen places in shipped code have the shape: ten in `stdlib/safeBash.agency`, and one each in `skills.agency`, `toolbox.agency`, `agents/planner.agency`, `agents/brains/coordinator/router.agency`, `endCheck.agency`, `serving.agency` and `sessionSearch.agency`. `pnpm run build` does not compile the stdlib. The only `make` in the plan is in Task 8, which is dropped. The existing tests listed in Task 6 have the shape in the test files themselves, so they do not show that `safeBash` works with its ten tried calls lowered the new way. The plan's Evidence section has no run that does.

I did this once with the prototype. All eight modules compiled, with 17 argument steps in total (`compile-shipped-*.log`). With `safeBash.js` compiled by the prototype, `tests/agency/safeBash.agency` passed 211 of 211 and `tests/agency/safeBashSteps.agency` passed 24 of 24 (`shipped-safeBash.log`, `shipped-safeBashSteps.log`).

The change I want: move the `make` step from Task 8 to the end of Task 6, and add those two test files to the list Task 6 runs after it.

### 4. Should-fix: four behaviours have no test, and one planned unit test cannot fail for its stated reason

Each program below gives the right answer with the prototype. I ask for them as rows of `tests/agency-js/try-argument-behaviour`, because nothing in the planned tests would fail if a later change broke them.

**4a. A handler that must answer an interrupt raised after a resume.** No planned test has a second interrupt after the resume, so none shows that the handler is registered again when the resume skips the finished argument steps. Handlers are the part of this change that most needs a test of its own.

```
def gatedN(a: number, n: number): number {
  raise test::gate("ok?", { n: n })
  return a
}

export node handleResumeKeepsHandler() {
  let r: Result = success(0)
  handle {
    r = try gatedN(gated(1), 2)
  } with (intr) {
    if (intr.data.n == 2) {
      return reject()
    }
    return pass()
  }
  return r
}
```

Expected, after approving the one pause: the run pauses once, on `{ n: 1 }`, and the result is the failure "interrupt rejected" with `rejected: true`. The same holds with `r = try gatedN(gated(1), 2) with propagate` inside the block. It would fail if a lifted step ended up outside the handler's body, or if the handler were missing on the resume. In that case the second interrupt would reach the person as a second pause.

**4b. A loop where an argument threw in an earlier iteration.** The temps are frame locals, so the wrapper of a thrown argument from iteration 1 is still in `__hoist_0` when iteration 2 starts. I checked that no later iteration reads it, across a resume too:

```
export node forLoopPauseThrowPause() {
  let out: string[] = []
  for (i in [0, 1, 2]) {
    const r = try gatedAdd(boomIf("arg${i}", i == 1, i), 10)
    out.push(describe(r))
  }
  return out
}
```

`boomIf(label, cond, value)` is a JavaScript helper that records the label and throws when `cond` is true. `gatedAdd` raises an interrupt and then adds. `describe` is an Agency function that turns a `Result` into text.

| Build | Result | Helper calls |
|---|---|---|
| unchanged | `["ok:10","fail:boom arg1","ok:12"]` | `arg0, arg0, arg1, arg2, arg2` |
| prototype | `["ok:10","fail:boom arg1","ok:12"]` | `arg0, arg1, arg2` |

Iteration 2 succeeds, so it did not read iteration 1's thrown wrapper. The reason is that every step that reads an earlier temp comes after the step that writes it, in the same straight run of steps, and a resume skips a step only when that step finished in the current iteration. I saw the same with a `while` loop, with the throw in the first iteration, with a pause on a statement before the `try`, and with `with propagate` and `with approve` on the statement.

**4c. The second of two arguments pauses.**

```
export node secondArgPauses() {
  const r = try add(noteNumber("first ran", 1), gated(2))
  return r
}
```

Today the result is `success(3)` and `noteNumber` runs twice. With the prototype it runs once. The planned row `interruptInArgument` has the pausing call as the only argument, so nothing is saved before the pause. In this row the checkpoint holds the first argument's wrapper, and the second argument's step reads it after the resume.

**4d. A block argument with a temp of the same name.** The plan says its unit test "does not rewrite a temp of the same name inside a block argument" fails only when the whole `try` rule is removed. This program fails for the stated reason:

```
def listFor(s: string): number[] {
  return [1, 2]
}

export node blockSameNamePause() {
  const r = try map(listFor(note("outer"))) as x {
    return gatedN(noteNumber("inner ${x}", x), x)
  }
  return r
}
```

| Build | Result |
|---|---|
| unchanged | failure: `Resume desync: function "listFor" tried to claim the saved state of "map".` |
| prototype | `success([1, 2])`, with `outer`, `inner 1` and `inner 2` each recorded once |

The outer statement and the block each have a `__hoist_0`. If `readArgumentValues` walked into the block, the block's `gatedN` would be handed `__hoist_0.value`, which is `undefined`, and the result would no longer be `[1, 2]`.

### 5. Optional: the code fences in Task 7 are nested

The new section for `hoist-calls.md` is given inside a ```md fence, and it contains two ```agency fences of its own. In the plan file the first inner fence closes the outer one, so it is not clear where the text to paste ends. Give the section in a fence of four backticks, or say in words that it runs from "## Calls in a `try` operand" to the bullet about `try async f()`.

## What I ran and found correct

Each line was run on the unchanged build and on the prototype. "Once" means each argument call ran once across the pause, where today it runs twice or desyncs.

- Resume: the second of two arguments pauses, the inner call of a nested argument `f(g(h(x)))` pauses, an argument pauses twice, and the tried call pauses twice. All once. When both arguments pause, the unchanged build was still pausing on the second one after eight answers, and the prototype gives `success(3)` after two.
- Places: a `for` loop, a `while` loop, both branches of an `if`, both arms of a `match`, a `handle` block, a `thread` block, a `guard` block, a `fork` branch and a `parallel` branch (two interrupts answered together), a `map` block, a block nested inside a lifted argument, `return try`, `try ... catch`, and a `try` used as the argument of another call. All once.
- Stale temps: the six loop programs described under 4b, and a function whose own `__hoist_0` holds a thrown wrapper before a block that has its own `__hoist_0`.
- Error boundary: a JavaScript function that throws as the tried call, an Agency function that throws as an argument, `catch` with an argument that throws, a rejected interrupt in each position. Same results as today.
- Handlers: the generated code for a `handle` block and for all three `with` forms has every lifted step inside the body that `runner.handle` runs. `Runner.handle` registers the handler before it runs the body, and it does so again on a resume while the block is still in progress (`lib/runtime/runner.ts:899` and `:933`). The programs in 4a, `with propagate` in a function with two pauses, and `return try ... with approve`, `with reject` and `with propagate` all give the right answer.
- Checkpoints: every pause above went through `JSON.parse(JSON.stringify(...))` before it was answered, with value wrappers and a thrown wrapper in the saved locals.
- Forgery: an argument that returns `{ thrown: true, failure: failure("forged") }` from Agency, the same shape from JavaScript, and the same as the first of two arguments. The tried call ran every time, and so did the second argument.
- Same bytes: with the prototype, `node dist/scripts/regenerate-fixtures.js` changed no tracked file (`fixtures-proto.log`).
- Which shipped modules change: I ran `agency preprocess` on all 267 `.agency` files under `stdlib` and `lib/agents` and counted the argument marker. Exactly the eight modules the plan lists have it. `agent.agency`, `lib/repl.agency` and `stdlib/ui/cli.agency` have none (`isArgument-scan.txt`). So with Task 8 dropped the upgrade note is right: a session saved at the prompt still resumes, and a session or a served run waiting on a shell approval does not, because it is paused inside `safeBash.agency`.
- Access chains: `try add(makePoint().x, 1)`, `try add(makeList()[0], 1)`, `try wrap(note("x").toUpperCase())`, `try note("a").concat(note("b"))`, and named arguments.
- The two accepted order changes: `takesTwo(try wrap(note("g")), noteNumber("k", 1))` records `k, g` today and `g, k` with the prototype, as the plan says.
- The builder's five new tests and the three unit test files pass with the prototype (`green-*.log`, `unit-proto.log`).

## What I only read

- A guard trip, a cancel, an abort and a restore thrown by an argument. `tryArgument` reaches them through the unchanged `catch` of `__tryCall`, and the planned unit test covers the cancel. I could not write a guard trip probe, because the fake clock is only importable under the test harness.
- A wrapper that holds a failure with a checkpoint that is not null. No program of mine or of the builder's produces one. Nothing in `lib/runtime/state` treats a failure in a local specially, so the wrapper adds one level of nesting and nothing else.
- The list of readers of a `tryExpression`. A search of `lib` for the node type gives the files the plan names and no others. No pass before the hoist pass builds a `tryExpression`.
- The builder change. The placeholder third argument uses the same condition that decides whether the options are pushed, so the fourth argument cannot land in the third position.
- A rewind or a debugger restore across a step that holds a wrapper. The plan lists this as not verified, and I did not run it either.
- The agency syntax of the plan's snippets. The ones I checked are copies of test files that compiled.

## Seen and left alone

These are the same on both builds, and I am not asking for a change in this PR.

- `if (isSuccess(try gatedText(note("x"))))`, where `gatedText` raises an interrupt with no handler, does not pause. It takes the false branch. This is the `f(try g(x))` shape that the plan keeps out of scope.
- `try` cannot start a statement, so a bare `try f(g(x))` with no assignment is a parse error and needs no rule.
- `try takesAny(throw("x"))` fails to compile on both builds, with a different internal error on each.

## Notes for the review of the pull request

- Check finding 2 with the program above, on the PR's build.
- Check that `git diff origin/main -- lib/agents/agency-agent/lib/repl.agency` is empty.
- Check that `tests/typescriptGenerator/tryArguments.mjs` is the only fixture file in the diff.
- Read the final `processTryExpression` and `walkTry` against the patch reviewed here, and run the programs in 4a to 4d again if they were not added as tests.
