# How interrupts resume inside blocks (substeps)

## Background

Agency uses a step-counter system to resume execution after an interrupt. The compiler gives every statement in a node or function body an integer step id, and wraps it in a `runner.step` call:

```typescript
await runner.step(0, async (runner) => {
  // statement 0
});
await runner.step(1, async (runner) => {
  // statement 1
});
```

`Runner` (`lib/runtime/runner.ts`) owns the counter. `step()` returns immediately when the counter has already passed the id, and advances the counter once the body finishes. When an interrupt fires, the counter is serialized on the frame. On resume the completed statements are skipped and execution picks up at the right statement.

That works for top-level statements. Blocks (if/else, loops, threads) were originally one step each, so an interrupt inside a block could not resume at the right statement within it.

**Substeps** solve this. Each block construct gets its own runner method, and the body statements inside it get their own nested counter.

## The step path

All substep tracking is built on a path of integers that tracks the current position in the step hierarchy. It works like a scope stack. The compiler side is `StepPathTracker` (`lib/backends/typescriptBuilder/stepPathTracker.ts`), and the runtime side is `Runner.path`.

- `processBodyAsParts` pushes the step index before processing each statement and pops after
- The block processors do the same for their body statements
- At runtime, `Runner` pushes the id before running a nested body and pops in a `finally`

The path names the frame locals that hold the tracking state. A path of `[3, 1]` gives a key of `"3.1"`, which produces locals like `__substep_3.1` and `__condbranch_3.1`. Nested blocks at different positions can therefore never collide. `Runner.getCounter()` reads `__substep_<key>` when the path is non-empty, and `frame.step` at the top level.

## If/else blocks

Codegen lowers an if/else chain to a single `runner.ifElse` call. `processIfElseWithSteps` (`lib/backends/typescriptBuilder.ts`) builds the `runnerIfElse` IR node, and `lib/ir/prettyPrint.ts` prints it through `runnerIfElse.mustache`:

```typescript
await runner.ifElse(3, [
  { condition: async () => cond1, body: async (runner) => { /* then body */ } },
  { condition: async () => cond2, body: async (runner) => { /* else-if body */ } },
], async (runner) => { /* else body */ });
```

`Runner.ifElse` uses one tracking local:

- `__condbranch_<key>` — which branch was taken. It holds the branch index, or `-1` when no branch matched and there is no else.

It evaluates the conditions ONCE, in order, and caches the winning index. On resume the cached value re-dispatches to the same branch without re-evaluating anything. Statements inside the chosen branch are ordinary `runner.step` calls, so they get their own `__substep_<key>` counter under the pushed path.

Every statement inside a branch keeps its counter, so an interrupt deep inside an else-if resumes at exactly the statement it paused on.

## Match blocks

Match blocks reuse `runnerIfElse`, exactly like if/else: `processMatchBlockWithSteps` (`lib/backends/typescriptBuilder.ts`) turns each match case into a branch with an `===` equality condition against the scrutinee, and the `_` case (if present) becomes the else branch. Arm bodies are processed through `processBodyAsParts`, the same helper if/else uses, so each statement in an arm gets its own `__substep_<key>` counter — a multi-statement block arm resumes mid-arm exactly like a multi-statement if/else branch resumes mid-branch. The `__condbranch_<key>` cache means the winning arm is decided once and re-dispatched to (not re-matched) on resume, even if the scrutinee or a guard has side effects.

Code generation goes through the same `runnerIfElse.mustache` template used for if/else. There is no separate match-specific template.

### Match *expressions*

When a match is used as an expression (`const x = match(...) { ... }` or `return match(...) { ... }`), the lowered `runnerIfElse` / `runner.ifElse(...)` call additionally carries a `matchId`, and each arm's yielding `return expr` lowers to a `matchYield` node that compiles to:

```typescript
runner.exitMatch(<matchId>, <value>);
return;
```

`Runner.exitMatch(matchId, value)` (`lib/runtime/runner.ts`) does two things: it writes `value` into the frame local `__matchval_<matchId>` (so it lives in `__stack.locals`, not a bare `let`, and survives interrupt serialization), and it sets a private `_matchExit = matchId` flag. That flag is checked by `shouldSkip()` right alongside `_break`/`_continue` — while it's set, every subsequent runner construct (steps, nested `ifElse`, loop iterations) short-circuits, exactly like an in-flight `breakLoop()`. This unwinds through the rest of the arm and out to the match's own `runner.ifElse(...)` call, which is the only site that owns the id: its `finally` block clears `_matchExit` (`if (opts.matchId !== undefined && this._matchExit === opts.matchId) this._matchExit = null`), so code after the match resumes normally. An `ifElse` that doesn't own the pending id (an outer if/else or loop the match is nested in) leaves the flag set and keeps propagating.

`_matchExit`, like `_break`/`_continue`, is transient in-process unwind state and is **never serialized** — an interrupt cannot fire while a match-exit unwind is in flight, only in between statements.

The consuming statement (the `const x = ...` or `return ...` around the match) reads `__matchval_<matchId>` back out of `__stack.locals`. **No end-of-iteration reset is needed for `__matchval_<matchId>`**, unlike `__condbranch_`, `__substep_`, and `__iteration_`: the all-paths-yield check (enforced at lowering time — every code path through an expression-position arm must `return` a value) guarantees the local is freshly written before it's ever read in the same pass through the match, so a stale value from a previous loop iteration can never leak through unread. Loop-iteration resets for the other prefixes live in `loop()` and `whileLoop()` in `lib/runtime/runner.ts`, as `this.frame.clearLocalsWithPrefix(...)` calls after each iteration. No template is involved; `runnerIfElse.mustache` is the only template in match and if/else codegen.

Interrupt walkthrough for an expression-position match:

```agency
const val = match(r) {
    success(v) => {
        print(v)                     // substep 0
        const ok = interrupt("ok?")  // substep 1 — pauses here
        return "${v}:${ok}"          // substep 2 — calls runner.exitMatch
    }
    failure(e) => e.message
}
```

Pausing at the `interrupt` serializes `__stack.step`, `__condbranch_<key> = 0` (the `success` arm), `__substep_<key> = 1`, and locals. On resume: outer guards skip completed statements; the cached condbranch re-enters the `success` arm without re-matching `r`; the substep guard skips `print`; the interrupt statement completes with the response; the `return` statement calls `runner.exitMatch(matchId, ...)`, writing `__matchval_<matchId>` and setting `_matchExit`; the owning `ifElse` call's `finally` clears the flag; the outer `const val = __matchval_<matchId>` statement reads the value. Checkpoint/`restore()` behave identically to if/else since all of this tracking lives on `__stack`.

## Thread blocks

A `thread { }` or `subthread { }` block compiles to `runner.thread(id, method, optsThunk, callback)`. `Runner.thread` creates or reopens the thread, pushes it on the active stack, runs the callback, and pops in a `finally`. The body statements inside the callback are ordinary `runner.step` calls with their own substep counter, so an interrupt inside a thread body resumes at the right statement.

`Runner.thread` remembers the thread id in the frame local `__thread_<stepPath>`. That is what makes the create idempotent: a resume re-runs the whole method, and without the local it would create a second thread.

See [threads.md](./threads.md) for what the thread machinery itself does.

## While loops

While loops are the most complex, because the body executes many times. `processWhileLoopWithSteps` emits a `runnerWhileLoop` node, which prints as:

```typescript
await runner.whileLoop(7, async () => condition, async (runner) => {
  // body statements, each its own runner.step
});
```

`Runner.whileLoop` uses three tracking locals:

- `__iteration_<key>` — how many rounds have finished. It lives in `frame.locals` and survives serialization.
- `__round_<key>` — set when a round starts and cleared when it ends. For a `for` loop it also holds that round's item and second variable.
- `__substep_<key>` — which statement within the current iteration, maintained by the body's `runner.step` calls.

### How iteration skipping works

On a resume the loop starts after the rounds that finished: `currentIter` starts at `__iteration_<key>`. The conditions of finished rounds are not asked again.

### A loop goes back into the round it paused in

When `__round_<key>` is set, a round was in progress when the program paused. The runner enters that round without asking the condition, the way `ifElse` keeps the branch it took. The substep counter then guides execution to the exact statement.

The condition cannot be trusted here, because the body may have changed what it reads before it paused:

```
while (round < 2) {
  round = round + 1
  save("draft ${round}")
}
save("secret")
```

A pause inside `save("draft 2")` saves `round` as 2. If the runner asked `round < 2` again, the loop would be skipped, and `save("secret")` would be the next call to ask for a saved frame. It would take the frame of `save("draft 2")`, skip its own raise, and run on an approval given to something else (issue #1726).

A `for` loop has the same problem with its list, so it also saves the round's item. On a resume the body gets the list's own item or the saved one by the rule a resumed call uses for an argument (`resumesWithSaved` in `lib/runtime/resumedValue.ts`, described in `docs/misc/stateStack.md`). When the two are equal in the form a checkpoint stores, it gets the list's own item, so a change the body makes to the item still reaches the list. It gets the saved item when the list has changed or is now too short, and when the body gave the saved item a second name. The rounds after the paused one read the list as it is at the resume.

### How end-of-iteration reset works

At the end of each iteration the runner does three things:

1. Deletes every nested tracking local under this loop's path prefix
2. Sets `__iteration_<key>` to the next iteration number
3. Advances `currentIter`

**The reset is critical for correctness.** Without it, tracking locals from a previous iteration would persist into the next one. A `__condbranch_` value cached in iteration 0, where `x == 0`, would stop the condition being re-evaluated in iteration 3, where `x == 3`.

`clearLocalsWithPrefix` is a method on the `State` class in `lib/runtime/state/stateStack.ts`. It walks every key in `frame.locals` and deletes those starting with the given prefix. `loop()` and `whileLoop()` both call `clearIterationLocals`, which clears ten prefixes:

- `__substep_<path>` — substep counters from nested blocks
- `__condbranch_<path>` — cached branch decisions from if/else and match blocks
- `__iteration_<path>` — iteration counters from nested loops
- `__round_<path>` — this loop's mark that a round has started, and the same mark from nested loops
- `__interruptId_` — the saved id of each `interrupt` or `raise` statement. If an id is not cleared, the next round finds it and takes the previous round's answer, so one approval covers every later round. This clears every id on the frame, not only the ones under the loop's path, because the two paths can differ. The compiler names the id by the path in the enclosing function, joined with underscores, as in `__interruptId_2_0_0`. A block, such as the body of a `guard` or of a decorated function, has its own runner, whose path starts at the block. Clearing them all is safe. When a round ends, each id on the frame was answered in that round or belongs to a step that has finished. Blocks and fork branches keep their ids on their own frames.
- `__interrupt_<path>` — the same id for an interrupt raised from TypeScript with `agency.interrupt()` (`lib/runtime/agencyInterrupt.ts`). The runner's own path names this one, so the prefix matches in a block too.
- `__race_winner_<path>` — which branch of a nested `race` won. If it is not cleared, the next round tries to resume that branch, which no longer exists, and fails.
- `__thread_<path>.` and `__thread_resumed_<path>.` — the id of each nested `thread` block's conversation, and whether it was reopened. Without these, every round of a loop would reopen the first round's conversation instead of starting an empty one. These two prefixes end in a dot. A thread id names a conversation, so clearing a sibling's by mistake would turn it into a new one, and without the dot loop `1` would also match `__thread_10`, the thread block at step 10. The counter prefixes have no dot; a later sibling holds no counter while an earlier loop runs, so the looser match is harmless for them.
- `__pipe_result_` — pipe-chain intermediates

A round that pauses keeps its locals until it finishes, so a resume inside a `thread` block finds the same conversation. `tests/agency/threads/thread-in-loop.agency` checks both.

The prefix approach is deliberately broad. Enumerating specific keys would be fragile and would break whenever a new kind of tracking local appears.

**If you add a new kind of tracking local**, you must either name it with one of the existing prefixes and the runner's own path, so the sweep already covers it, or add a `clearLocalsWithPrefix` call for the new prefix to `clearIterationLocals` in `lib/runtime/runner.ts`, which both `loop()` and `whileLoop()` call. Skip that and the local persists across iterations, and resume after an interrupt goes wrong.

## For loops

For loops go through `Runner.loop(id, items, callback)`. The runtime, not codegen, owns the iteration: `loop()` classifies the value with `classifyIterable` (`lib/utils/iteration.ts`), which is shared with `_pairsOf`, so comprehensions and `for` loops can never disagree about what is iterable. Arrays iterate by element, records by key, and anything else iterates zero times.

`processForLoopWithSteps` handles the surface forms:

- **Range:** `for (i in range(5))` becomes an `Array.from({length: ...}, ...)` expression passed as `items`
- **Indexed:** `for (item, idx in items)` passes `indexVar`, and the callback's second argument is the array index or, for a record, the value at the current key
- **Basic for-each:** `for (item in items)` passes the iterable straight through

The iterable is emitted as a thunk (`async () => <expr>`). A `return` earlier in the function halts the runner and skips the steps that assign the locals the expression reads, so evaluating it eagerly would dereference an unset local.

For arrays the runner re-reads `.length` each turn rather than snapshotting, so a body that appends to the array it is iterating keeps going. `tests/agency/for-loop-live-iteration.agency` pins that.

Iteration skipping, substep counters, and the end-of-iteration reset all work exactly as in while loops.

## A call that pauses stops its statement

```agency
if (ready && confirmDelete()) {
  deleteFiles()
}
```

`confirmDelete` raises an interrupt that nobody answers. A paused function returns its list of interrupts, and a list counts as true. So the call itself has to stop the `if`, or `deleteFiles` would run with nobody asked (issue #1763).

Every call in generated code goes through `__call` or `__callMethod` (`lib/runtime/call.ts`). When the function returns interrupts, they do two things:

1. They halt the runner of the statement with the interrupts (`Runner.haltOnInterrupts`).
2. They throw `HaltSignal`, which ends the statement however deep in it the call sits.

`Runner.stoppable` catches the signal at the edge of the statement. Every part of a statement that calls user code runs inside it: the body of a step, the condition of an `if` or a `while`, the list of a `for`, the options of a `thread`, and a stage of a pipe. The function then returns the interrupts to its own caller, whose `__call` does the same. So the signal never leaves the function it was thrown in.

Rules:

- **Do not add a check at a call site.** A new kind of statement needs `stoppable` around the part that calls user code, and nothing at the calls. The checks codegen still prints after a call (`hasInterrupts(...)`) are not reached for interrupts that came through `__call`.
- **`stoppable` keeps the statement's id on the path while it runs.** `agency.interrupt` saves its answer under the path. Without the id, two `if` statements in a row would share one answer, and the handler would not hear the second question.
- **`HaltSignal` is a `RunControlSignal`.** So `try`, and the catch around a generated function body, let it through.
- **After a stop, no more calls.** A TypeScript helper can swallow the signal and go on. Its next `run.call` throws the signal again.
- **A call with no runner returns the interrupts.** Code at the top level of a file has no statement to stop.
- **`callForOutcome` stops nothing.** It returns a value or interrupts, for code that does something with the interrupts of a call. The REPL prints that a turn stopped, and the agent saves its session at an approval. `__call` is `callForOutcome` and then the check. The linter refuses an import of `callForOutcome` in any file that is not listed in `CALL_FOR_OUTCOME_IMPORTERS` in `eslint.config.js`.

A stop leaves the statement unfinished, so the resume runs it again from its start. That is only correct when no other call in it has finished. [hoist-calls.md](../compiler/hoist-calls.md) explains how the compiler gives each call a statement of its own.

A `goto` works out its arguments before it releases the node's frame. An argument can pause, and the resume needs that frame to come back to the `goto`.

`tests/agency/interrupts/call-positions/` has a program for each position a call can be in.

## Callback hook firing

Codegen-emitted hook sites (`onFunctionStart`, `onFunctionEnd`,
`onNodeStart`, `onNodeEnd`, `onEmit`) are wrapped in
`await runner.hook(id, async () => { await callHook({ ctx, name, data }) })`.
The `runner.hook` wrapper advances the substep counter (so the hook
fires exactly once across resume cycles) but intentionally skips the
debug hook — codegen-emitted hook sites have no user-visible source
line, so pausing on one would surprise the debugger user.

Callback bodies cannot raise interrupts: the typechecker rejects any
`interrupt` statement inside a `callback(...) { ... }` body (see
`checkCallbackBodyInterrupts`). A callback that throws a JS error is
caught and logged by `fireWithGuard` in `lib/runtime/hooks.ts` —
control flow continues to the next registered callback.

## Overriding local variables when resuming from an interrupt

`respondToInterrupts` takes an optional `overrides` option that lets you change local variables in the execution state before resuming.

That is useful when you want to both answer the interrupt and correct a value computed earlier in the run.

### API

A compiled module exports `respondToInterrupts` along with the two response constructors, `approve(value?)` and `reject(value?)`:

```ts
respondToInterrupts(interrupts, [approve()], { overrides: { mood: "happy" } });
respondToInterrupts(interrupts, [reject()], { overrides: { retryCount: 0 } });
respondToInterrupts(interrupts, [approve(resolvedValue)], { overrides: { mood: "happy" } });
```

The responses array is positional: one response per interrupt in the array you were handed.

### What you can override

`overrides` is a `Record<string, unknown>`. It sets values in the locals of the stack frame where the interrupt occurred, so you can override any local that exists at that point.

### Example

```agency
node main(message: string) {
  const mood: "happy" | "sad" = llm("Categorize: ${message}")
  const result = interrupt("Confirm mood: ${mood}")
  const response: string = llm("Respond to ${mood} user")
  return { mood, response }
}
```

From TypeScript:

```ts
import { main, respondToInterrupts, approve, isInterrupt } from "./agent.js";

const result = await main("I feel fine");

if (isInterrupt(result.data)) {
  // The LLM said "sad" but we want to correct it to "happy" AND approve
  const fixed = await respondToInterrupts(result.data, [approve()], {
    overrides: { mood: "happy" },
  });
  console.log(fixed.data.mood); // "happy"
}
```

The override is applied to the checkpoint state before execution resumes, so the later LLM call sees `mood = "happy"`.

### Implementation

`applyOverrides` lives in `lib/runtime/rewind.ts`. `respondToInterruptsCore` in `lib/runtime/interrupts.ts` calls it after fetching the checkpoint and before creating the resumed execution context.

## Key files

| File | Role |
|------|------|
| `lib/ir/tsIR.ts` | IR node definitions (`TsRunnerStep`, `TsRunnerIfElse`, `TsRunnerLoop`, `TsRunnerWhileLoop`, `TsRunnerThread`) |
| `lib/ir/builders.ts` | Factory functions for IR nodes |
| `lib/ir/prettyPrint.ts` | Code generation for each IR node kind |
| `lib/runtime/runner.ts` | `Runner` — step counters, `ifElse`, `loop`, `whileLoop`, `thread`, `hook`, `handle` |
| `lib/backends/typescriptBuilder.ts` | `processIfElseWithSteps`, `processMessageThread`, `processWhileLoopWithSteps`, `processForLoopWithSteps`, `processMatchBlockWithSteps` |
| `lib/backends/typescriptBuilder/stepPathTracker.ts` | `StepPathTracker` — the compile-time step path |
| `lib/runtime/state/stateStack.ts` | `State.clearLocalsWithPrefix()` for loop reset |
| `lib/templates/backends/typescriptGenerator/runnerIfElse.mustache` | The one template in if/else and match codegen |
| `tests/agency/substeps/` | Integration tests for all block types |

## Handler verdicts, merge, and registration-site scoping

A serve host can put a policy at the root of this chain per invocation
(`InvocationOptions.policy`); see the "Root interrupt policy" section of
`docs/dev/hosting/how-hosted-serving-works.md`. It decides interrupts on the
raise — including raises made during a resume leg, because the resume path
re-installs it on the fresh execution context. Nothing about resume changes:
the caller's answers to already-surfaced interrupts still resolve by id, as
described above.

Three pieces of the handler chain live in the runtime (added for the
resumable-guards work; see `docs/superpowers/plans/2026-07-16-resumable-guards.md`):

**The `pass()` verdict.** A handler that returns nothing means "no
opinion." `pass()` is the same verdict as a value, so match arms can
express it. The chain normalizes `undefined` to `{type: "pass"}` the
moment a handler returns (`runHandlerChain`, `lib/runtime/interrupts.ts`),
so statelog and the verdict logic only ever see one spelling.

**Per-effect approval merge.** When several handlers approve one
interrupt, the values combine through `mergeFor(effect)`
(`lib/runtime/effectMerge.ts`). The table is total and CONSTANT — no
registration surface, on purpose: a runtime registry would be per-run
state in a module global, it would silently diverge across the subprocess
boundary, and user merge closures would sit on the function-refs-across-
checkpoints surface. The default merge reproduces the historical
outer-overwrites behavior byte-for-byte; `std::guard` accumulates. The
cross-process path (`mergeChainOutcomes`) uses the same table via
`mergeForIpc`, whose default differs one notch (a valueless outer approve
defers to the inner value, because JSON cannot distinguish "no value"
from an explicit undefined).

**Registration-site scoping.** Every handler entry on `ctx.handlers`
carries `liveGuardIds` — the guard ids live on the registering branch's
stack at registration time (`HandlerEntry`, `lib/runtime/types.ts`).
While a handler runs, the raising branch suspends every installed guard
NOT in that set (`StateStack.beginSuspension`), so the handler's own
work is metered by its registration site's guards only. Key mechanics,
each load-bearing:

- The capture point is `Runner.handle` (`lib/runtime/runner.ts`) — the
  path Agency `handle` blocks actually take. TS callers capture at call
  time in `withPushedHandler`; `preapprove()`, the top-level init
  wrappers, and the `--policy` handler register with an explicit `[]`.
- The captured set is memoized first-write-wins in the registering
  frame's locals, keyed by the callsite's step path, deleted on pop. On
  resume the guard array is restored from JSON BEFORE replay re-runs the
  registration, so a fresh capture would see guards that did not exist
  at the original registration. Never key this by counting events —
  replay skips completed statements and iterations (`Runner.handle`
  returns before `pushHandler` for a completed block), so counters count
  different events on replay. Position or content only.
- Cost-guard suspension is STACK-scoped (`suspendedGuardIds`, consulted
  by `enforceGuards`/`chargeGuards`), not a flag on the guard object: a
  shared CostGuard flagged object-wide would blind sibling branches.
  TimeGuard suspension is object-scoped (clones are per-branch) and pins
  the clock paused across `Runner.beforeStep`'s resume-all.
- Nothing about suspension serializes. A handler that propagates gets
  checkpointed mid-suspension; the resumed run's guards must meter.

**Branch scoping.** Every entry also carries `stack`, the stack that
registered it, and `runHandlerChain` skips an entry registered in a
sibling branch of the raise (`inSiblingBranch`, `lib/runtime/interrupts.ts`).
Example: a fork with arms A and B. A `handle { } with approve` live in arm A
is skipped for a raise in arm B. A `handle` around the whole fork is on the
parent stack and is consulted for both arms.

The rule is "the two stacks sit in separate subtrees":

1. the raising stack is not the entry's stack and not a branch started from
   it (`StateStack.isWithin`, which walks `parent`), and
2. the entry's stack is not a branch started from the raising stack.

The first condition isolates siblings. The second makes the rule fail
closed. If a raise path ever passed an ancestor of the stack it really runs
on, a handler registered on that branch would still be consulted, as it was
before this rule existed, instead of being skipped. Legitimately, a raiser
is never an ancestor of a live handler's stack, because a parent stack waits
while its branches run.

Which entries have a stack:

- `Runner.handle` (every `handle` block and runner-scope `with` modifier)
  records `this.stack`.
- `withPushedHandler` takes the stack. `AgencyFunction.preapprove()` passes
  the run's stack from the wrapped call, so a preapproved function running
  in one branch approves only that branch's raises. `agency.withHandler`
  passes `currentRun().stack`.
- `null`, meaning every branch, only for the two registrations with no
  runner stack: the `--policy` handler and the global-init wrapper
  (`withHandlerWrapper.mustache`).

The `stack` parameter of `pushHandler` and `pushRunHandler` is required, so
a new registration path has to choose instead of applying everywhere by
omission.

Both return the entry they pushed, and the caller removes that entry with
`removeHandler` when its scope ends. Branches share the list and leave their
blocks in any order, so removing the newest entry (`popHandler`) would take
a sibling's handler away while it was still live, and leave the caller's
own handler applying after its scope ended. `popHandler` is kept only for
the global-init wrapper, which runs before any branch exists.

Every caller of the chain passes the stack the raise runs on: generated
`interrupt` code passes `run.stack`, which inside a branch is the branch
stack `runInBranchAlsFrame` installed; guard trips pass the stack whose gate
tripped; a subprocess's forwarded interrupt passes the stack `_run` was
called on, an ancestor of everything the child does. `parent` is live-only,
but `runBatch` sets it on every entry into a branch, including re-entry
after a resume, before the branch runs any code. A resumed raise therefore
sees the same ancestry as the original one, and a replayed `Runner.handle`
records the resumed branch's live stack.

## Guard trips as interrupts (resumable guards, PR 2)

A cost-guard trip raises an ordinary interrupt (effect `std::guard`)
instead of throwing. The pieces, and where they live:

- **Detection and raising:** `runPrompt` runs an idempotent guard-gate
  step (`pr.step("guardGate.*")`) before every request step and once
  before returning. The gate runs `raiseGuardTripsUntilClear`
  (`lib/runtime/guardTripInterrupt.ts`), which loops on
  `stack.detectTrippedGuard()` and raises one interrupt per trip.
  It loops because one answered question does not clear the gate:
  approving an inner guard can leave an outer one over its own limit,
  and each budget is owed its own question. The gate lives at the
  pr.step level — NOT inside `_runPrompt` — because a raise inside a
  non-idempotent llm-call step body breaks replay (the body would
  re-push its user message on resume). The old in-`_runPrompt` pre-call
  check remains as a throwing backstop; the post-charge check is gone
  (its trips raise at the next gate, and nothing paid runs in between).
- **The scope:** `GuardScope` (`lib/runtime/guardScope.ts`) is the
  runtime name for what one Agency `guard(...)` call pushed — up to two
  runtime guards, two ids. The interrupt carries `scopeIds`; approve
  resolves the scope ON THE RAISING BRANCH'S STACK and applies the
  merged payload via `scope.extend` (additive; negative grants clamp to
  zero with a warning; `disarm` is explicit; a root-budget scope
  refuses; an answer leaving the tripped dimension over budget and
  armed is a runtime error — it would re-trip forever).
- **Resume idempotency:** the trip's persisted interrupt id lives in
  `stack.other` under a key DERIVED from guard state
  (`__guardTrip_<scopeIds>#<dimension>@<limit>`) — stable across
  replays of one trip, necessarily fresh for the next (an approve
  strictly raises the limit; disarm ends the dimension). Never count
  events for such keys: replay skips completed work.
- **Guard ids after a resume:** ids are counted per process (`nextGuardId`,
  `lib/runtime/guard.ts`), and a restored guard keeps its saved id. Both
  `fromJSON` methods call `reserveGuardId`, which moves the counter past
  the restored id, so a guard opened after a resume in a new process never
  shares an id with a restored one. Trips, scopes and answers are all
  routed by id.
- **Fork dedupe (cost only, by construction):** the shared `CostGuard`
  object carries a live `pendingTrip` record. A sibling branch that
  detects the same guard over budget parks on it, then re-detects.
  Set before the first await (mutual exclusion), settled in the
  `finally` on every exit (a missed settle would hang the fork join).
  Time clones are per-branch objects — nothing to dedupe.
- **What still throws:** root budgets (`isRootBudget`, serialized),
  the parent-side subprocess telemetry site (`ipc.ts` — an IPC message
  callback has no runner to raise from; documented v1 limit), and
  `addCost` (raising from arbitrary TS-helper contexts inside
  non-idempotent step bodies has the same replay hazard as raising
  inside `_runPrompt`).
- **Rejecting** delivers the original `GuardExceededError` at the gate;
  everything downstream — `AbortedResult`, the level rule, `finalize`,
  the guard boundary's conversion — is untouched.

### A guard trip in code that cannot pause

Some code can never pause: a handler function, a callback, a validator, a
hidden-tools function, and a `finalize` block. `isInCodeThatCannotPause`
(`lib/runtime/pause.ts`) says whether the run is in one of them.

A guard can still trip there, in an `llm()` call for example. `raiseOneTrip`
asks every handler first, and an approval or a rejection stands. When no
handler decides, it throws the trip's error, as it does for a rejection. It
does not store the question's id in `stack.other`.

The id matters because it means "a person has this question". The next check
that finds it raises the same question again and does not ask the handlers.
Storing it for a question that never left the run would skip a handler that
now wants to reject (issue #1771).

The error stops the callback or validator and goes on to the guard, whose block
fails. No person is asked. Every place that runs such code has to pass the error
on: `fireWithGuard` and `Runner.thread` for callbacks, `_eagerSummarizeIfNeeded`
for the summary of `thread(summarize: true)`, `runValidator`,
`readHiddenCatalog`, and `AbortedResult.withFinalize`. A place that drops it
loses a rejection. It also switches off a time guard, which reports its trip
only once.

**Two aborts can meet.** A thread's body is stopped by the outer guard's trip,
and then its `onThreadEnd` callback trips the inner guard. A `finalize` block
can trip a guard in the same way. `StateStack.outermostAbort` picks the one that
goes on: a cancel first, then the outermost guard. If the inner trip went on,
the inner guard would turn it into a Result and the outer trip would be lost.

**An aborted signal keeps its cause.** A time guard whose timer fired has also
aborted the signal on its stack. Code that finds the signal aborted throws
`ctx.cancelledError(stack)`, which carries the trip. An `AgencyCancelledError`
with no cause reads as a cancel and ends the whole run.

**No frame is left behind.** `runPrompt` keeps its frame when it returns
interrupts, so that a resume can come back to it. In code that cannot pause it
releases the frame, because those interrupts are refused. A tool that raises an
interrupt in a validator's `llm()` call is an example. A leftover frame would
switch off the guards after a later resume, because no guard trips while a saved
frame is unclaimed (`tripWaitsForPausedFrame`).

## The guard construct (guard keyword)

`guard(...) { }` is a language construct that desugars, in the
preprocessor AND at the TypeChecker entry, to the exact
`functionCall` + `blockArgument` shape the old stdlib-function syntax
parsed to — calling `_guard` (stdlib/index.agency, on the auto-import
prelude). Nothing at this layer changed: the same gates, raise
surfaces, trip keys, and frames run under the construct. `_guard`'s
`std::guard` effect is seeded at its symbol
(`TS_SIDE_EFFECT_SEEDS`, lib/symbolTable.ts) because its trips are
raised by this runtime machinery, invisible to the interrupt-statement
walk. See docs/superpowers/specs/2026-07-17-guard-keyword-design.md.

The construct's type is `Result<T>`, with `T` from the block's returns.
The runtime passes a returned `Result` through unchanged and wraps any
other value, and the type follows each return the same way
(`passedThroughSuccessType` in `lib/typeChecker/synthesizer.ts`). `return f()`
with `f(): Result<number>` gives `Result<number>`, a type alias of a
`Result` counts as one, and a block that returns either `f()` or `2`
also gives `Result<number>`.

## Time trips (resumable guards, PR 3)

Time budgets burn between paid actions, so the gates alone cannot catch
them. PR 3 adds two raise surfaces and the join rule:

- **The derived abort signal:** `stack.abortSignal` is now an accessor.
  The setter stores the BASE signal (user cancel, race loser);
  `rebuildAbortSignal()` composes base + every installed guard's
  `armedSignal()` via `AbortSignal.any`. Push, pop, suspension
  brackets, and `GuardScope.extend` all recompose — re-arming an
  approved guard is a rebuild, not a save/restore chain (the old
  `previousSignal` field is gone).
- **Step-boundary raise:** `Runner.step` AND `Runner.hook` (loop bodies
  compile to hook) probe `stack.firstRaisableTrip()` before
  `shouldSkip`'s consuming walk, and call `raiseGuardTripsAtStep`
  (`lib/runtime/guardTripInterrupt.ts`) when it fires. That helper loops
  on `stack.detectStepRaisableTrip()`, the non-consuming sibling of the
  gate's detector. Then: approve applies
  and the step body runs; reject throws exactly what shouldSkip would
  have thrown; unanswered checkpoints AT THIS STEP and halts. The resume
  applies the recorded answer at the first step of the frame that paused
  (see "A guard's trip during a resume" below). The probe is
  `Guard.raisableTripAtStep()`: cost guards always decline (cost only
  ripens at paid actions, which sit behind the gates; raising it at
  arbitrary steps would re-ask settled questions and deliver a reject
  outside the owning boundary), and time guards decline once suspended,
  consumed, or leaf-delivered. The raise also fires inside tool bodies
  (taxonomy case b): it rides the same in-tool interrupt path as an
  input() inside a tool, so on approve the tool continues where it
  paused and its result reaches the thread — never a dangling
  tool_use.
- **`TimeGuard.check()` reads the clock**, not just the timer latch: a
  tight Agency loop is an unbroken microtask chain that starves the
  setTimeout macrotask, so busy loops used to escape time guards
  entirely. The step-boundary probe covers root budgets (`--max-time`) too:
  `raiseGuardTripsUntilClear` throws for one before it asks any handler, so
  the run ends with exit code 3. The timer stays as the eager notifier that cancels
  in-flight leaf ops.
- **Mid-request cancellation is resumable:** when a non-root time trip
  aborts an in-flight LLM request, `_runPrompt` recognizes the
  `guardTrip` cause and throws `GuardTripRetry`;
  `requestStepWithTripRetry` catches it, runs a gate
  (`<key>.retryGate.N`), and re-issues the request from the same thread
  state. The prompt push is its own idempotent `pushPrompt` step so
  re-issue never duplicates the user message.
- **Holding the guards on both sides of the block:** only
  `_runGuarded` turns a trip into guard()'s Result, and the stdlib
  `_guard` has a runner step on each side of it: one between
  `_pushGuard` and the block, and one between the block and `_popGuard`.
  A trip noticed at either step would be raised in `_guard`'s own frame,
  outside that boundary, and the guard() call would come back as an
  abort that nothing converts. So `_pushGuard` ends with
  `stack.holdGuards(ids)`, `_runGuarded` starts with
  `stack.releaseGuards(ids)`, and it holds them again when the block
  exits. A hold suspends the guards: the clock is paused and no trip is
  raised. The release restarts the clock itself and does not wait for
  the block's first runner step, because a block that is one TypeScript
  call has none. Two things follow. Time that passes before the block starts is
  not charged to the guard. And after the block, a clock crossing its
  limit cannot raise a question about work that is already done, and a
  late timer cannot turn a computed success into a failure.

### A guard's trip during a resume

A resume runs the node again from its first step and skips what is done. A
restored guard may already be over its limit, and every step looks for a
trip. So on a resume, no step looks for a guard's trip until the resume has
claimed the last saved frame, which is the frame that paused
(`StateStack.tripWaitsForPausedFrame`). This is not the hold described
above. The guard is not suspended and its clock keeps running. Here is why
the trip waits:

```
node main() {
  const title = "Q3"
  handle {
    const report = guard(time: 5m, label: "report") {
      return writeReport(title)     // the run paused in here
    }
  } with (e) {
    return reject()
  }
}
```

If the first step looked for the trip, it would be found at `const title`:

- The `handle` block has not been entered again, so its handler is not
  registered. The person, or a root policy, would answer in its place.
- The step is outside the guard's block. A rejection would leave the node as
  an abort, and `report` would never get its failure.

Because the trip waits, it is found at the first step of `writeReport`. By
then every handler that may answer for the guard is registered: such a
handler was registered outside the guard, so its `handle` block was entered
before the guard's own frame. The answer is applied at the first step of the
paused frame, which may be earlier than the step that asked. That is safe
because drafts are saved on frames and a guard's block has a frame of its
own, so any step of the paused frame is inside the block. Do not rely on the
exact step.

A rewind restores the saved frames the same way (`restoreState`), so the
same rule covers it. A pause in a loop needs no rule of its own: the loop
goes back into the round it paused in, so the paused call's frame is claimed
like any other.

**A root budget's trip does not wait.** It asks nobody and needs no
boundary, so it ends the run at the resume's first step.

Two limits:

- **A person can be asked a question twice.** The trip is found before the
  paused statement runs again. Here `publish()` paused at its `interrupt`,
  and the guard went over its limit while the run waited:

  ```
  const report = guard(time: 60s, label: "report") {
    return publish()
  }
  ```

  The person approves the publish question. The resume finds the trip at
  the first step of `publish`, and no handler answers it, so the run pauses
  again and asks about the guard. An answer is kept for one resume only
  (`setInterruptResponses`), and the new checkpoint does not carry it. If
  the person grants more time, `publish()` reaches its `interrupt` with no
  answer and asks again. Nothing runs that was not approved. An answer that
  carried a value has to be given again too.
- **A TypeScript helper that skips its call leaves a frame nobody claims.**
  A helper runs again on a resume, and it has to make the same calls it
  made before the pause (the determinism rules in
  `docs/site/guide/ts-helpers.md`). If a helper called an Agency function
  that paused, and does not call it on the resume, that function's saved
  frame stays unclaimed, and no guard on that stack trips while it does.
  That does not last: the resume fails with an error when the helper's step
  ends, because the paused call was not made again
  (`StateStack.refuseSkippedCall`).

## Time limits and stops

A time guard counts working time, and its clock pauses in only three places:

1. `input()` pauses it while it waits for the user to type (`inputImpl` in
   `lib/stdlib/builtins.ts`).
2. While an interrupt handler runs, every guard installed after that handler
   was registered is suspended (`StateStack.beginSuspension`).
3. A fork pauses the parent's clock and gives each branch a clone
   (`runBatch`).

`Runner.beforeStep` restarts the clock at every step entry.

`Runner.halt` never pauses the clock. Every `return` compiles to
`runner.halt(value)`, so a halt is ordinary control flow, not a stop. Here
is why that matters:

```
def isLoud(): boolean {
  return loud
}

callback("onLLMCallStart") as data {
  if (isLoud()) {
    print("starting")
  }
}
```

The runtime calls the callback from TypeScript just before it sends a model
request. `isLoud()` returns, and if its halt paused the clock, nothing would
restart it: no Agency step runs while the runtime waits on the model. Every
model call after such a callback would go uncounted. The trace callbacks in
`agency agent` have this shape.

An interrupt that goes to a person does not need a pause either, because
the run stops:

- The checkpoint is captured at the raise, and `TimeGuard.toJSON` saves
  `currentElapsed()`, which includes the running window.
- The run's leg then ends, and `RuntimeContext.cleanup` pops every guard.
- The resume is a new leg. It restores the guards from the checkpoint, so
  the time the person took is never added.

A debugger stop and a `spawn` question held for `agency attach` end the leg
the same way.

## The feedback channel (resumable guards, PR 4)

`approve({message})` delivers reviewer feedback to the model. Two
halves:

- **Queueing:** `applyVerdict` (guardTripInterrupt.ts) pushes the
  merged message (effectMerge newline-joins multiple handlers') onto
  the raising branch's `stack.other.__guardFeedback` via
  `StateStack.queueGuardFeedback` — branch-local (each fork branch has
  its own stack) and serialized (an approve applied just before a
  checkpoint keeps its message). The entry carries its label,
  `guard:<label>` (the guard's `label:`, falling back to the
  dimension). Queued after `scope.extend` so a defective answer
  (GuardApproveError) never leaves a message behind. Feedback queued in
  a fork branch that makes no further request dies with the branch at
  the join — same lifetime as the branch's reply-attachment queue.
- **Draining:** the turn-boundary machinery (`lib/runtime/turnBoundary.ts`,
  `guardFeedbackProducer`) drains the queue in an idempotent step of
  its own right before each request step — `guardFeedback.initial`,
  `round.N.guardFeedback`, `validation.N.guardFeedback`, and
  `<key>.retryFeedback.N` inside the trip-retry wrapper (a mid-request
  approve's message belongs in the re-issued request). `prompt.ts`
  reaches those steps through `runInitialBoundary`,
  `runRoundBoundary`, and `runGateAndFeedback`. Everything
  queued drains as ONE user-role thread message, entries
  newline-joined oldest first — providers like Anthropic want
  user/assistant alternation, so a drain must not emit a run of
  consecutive user messages. The label lists each contributing guard
  once (`guard:a,guard:b`), pushed via
  `MessageThread.push(message, label)` (#557) — labels are
  observability-only and never reach the provider. A message queued
  outside any LLM loop (a step-boundary approve in plain code) waits
  and lands at the branch's next `llm()` call's initial drain.

Cross-process: the approve payload rides the interrupt IPC verbatim, so
a PARENT's `approve({message})` for a CHILD's forwarded trip queues and
injects inside the child
(tests/agency/subprocess/trip-forward-approve-message).

A note for the future: `message` is a payload key the runtime
INTERPRETS — it has channel semantics the way `maxCost` has grant
semantics — but nothing declares that. Today a key of an approve
payload either does something magical (guardTripInterrupt.ts applies
it) or silently nothing. When approve payloads become typed per effect
(#555), how each key gets USED should be declared alongside its shape,
so a payload's behavior is inspectable instead of buried in the
runtime.

- **The join rule (decision 15, "the grant follows the budget"):**
  `TimeGuard.extendBudget` records its clamped grant in a serialized
  `grantedMs`; `cloneForBranch` deliberately does NOT copy it (it means
  "granted during this branch"). At a batch join,
  `chargeAndResumeParentTimeGuards` extends the parent by the grant of
  the SAME branches whose time it charges — the charged branch in "max"
  mode, every branch in "sum" mode — before `addElapsed`, so an
  approved branch cannot trip the parent at the join. The extension
  goes through `extendBudget`, so it records into the parent's own
  `grantedMs` and propagates up nested joins one at a time. Grants
  never cross budgets (decision 16): only clones sharing the parent's
  guardId are read.

## A raise that does not wait for a person

`interruptWithHandlers` takes `unanswered`, the text to reject with when no
handler settles the interrupt. Every handler is asked first, in the usual
order, and an approval or a rejection stands. Only an outcome that would
surface, `propagated` or `noResponse`, becomes a rejection with that text,
in `renderVerdict`, and the run does not pause.

The text travels on the interrupt (`InterruptInfo.unanswered`), in IPC too,
so a handler can read it. `cliPolicyHandler` does, because it asks the
person from inside the chain. Where no rule matches it passes, so another
handler may still approve, and for an Ask rule it propagates, which
outranks an approval. Either way the runtime rejects with the text when
nobody approves. Any handler that asks a person itself should do the same.

Agency code has no syntax for it. The stdlib raises this way through
`_raiseOrRefuse` (`lib/stdlib/raiseOrRefuse.ts`), which returns a plain
failure when nobody answered and one marked `rejected` when a handler said
no. The raise never pauses, so it stores no interrupt id and needs no
resume path. Searches use it: see "A grep never waits for a person" in
`docs/dev/stdlib/safe-bash.md`.

## No pause inside handlers (issue #616)

A handler function never pauses. An interrupt-pause checkpoint must never
capture a moment when a handler is mid-flight, because there would be no
way to answer it: the raise that the handler was deciding is still
unanswered, and resuming would have to re-enter the decision. The rule is
enforced by the runtime, not by the shape of the compiled code. It has two
carriers. `StateStack.executingHandlerEntries` is the loss-proof one: the
dispatcher mirrors each executing handler entry onto the raising branch's
stack, branch stacks inherit a snapshot of it through `runBatch`, and the
guard-trip machinery refuses to surface (it throws the original trip error
instead) while the list is non-empty. It refuses in the same way in any other
code that cannot pause (`isInCodeThatCannotPause`). Every interrupt-pause checkpoint site
calls `stack.assertNoExecutingHandlers()`, which walks the branch subtree
and fails loudly if the impossible happens. The `executingHandlers.ts`
frame list remains, but only for what the stack cannot express: per-lineage
precision, so self-exclusion and the `renderVerdict` refusal can tell a
handler's OWN raises apart from concurrent sibling dispatches on the same
branch.

## A handler function is a block

An inline handler function, the `with (intr) { ... }` part of a `handle`
statement, compiles as a block argument: the same shape as the `{ ... }`
of `map(xs) as x { ... }`. A block gets its own `Runner` and its own frame
on every call, so every statement in the handler function runs on every
run, each run has its own variables, and a `return` anywhere in it
returns from the handler function. A named function used as a handler
(`handle { } with check`) already worked this way, because a function has
its own Runner and frame; an inline one now does too, with the one thing a
block adds: it reads and writes the enclosing function's variables.

**The pass.** `desugarHandlerFunctionsInProgram`
(`lib/preprocessors/handlerDesugar.ts`) leaves the handler as `kind:
"inline"` with its `param` and replaces its `body` with one `blockArgument`
whose params are the handler's parameter and whose body is the original
statements. `handlerFunctionBlock` in the same file is the one function that
knows this shape; the builder reads it in `processHandleBlockWithSteps`,
compiles the block with `processBlockAsExpression`, and registers it with
the same `__call` arrow a named function handler gets
(`handlerArrowCalling`). Every tree walker already descends into
`handler.body`, and the scope resolver already treats a `blockArgument`
ancestor as a block scope, so no walker changed.

**Where it runs, and why there.** In `TypescriptPreprocessor.preprocess`,
after `hoistCallsInProgram` and before `resolveVariableScopes`. After the
hoist pass, so a handler function stays unhoisted as it always was (a
handler never pauses, so no replay can re-run a call there; the diagnostics
that rely on that, AG1020 for casts, AG1023 for `?`, and AG1028 for
`async`, stay correct as written). Before scope resolution, so the block
gets block scope: the parameter resolves as `blockArgs`, a `let` or `const`
in the handler as `block`, and an assignment to an outer name as the
enclosing function's `local`. Every other consumer of a handler's body (the
type checker, the formatter, `bodyFacts`, `interruptAnalysis`, the symbol
table, the LSP) runs before `preprocess()` or on a fresh parse, so they see
the tree the user wrote.

**Edges worth knowing.**

- A `handle` statement at the top level of a file is refused before
  codegen (`isLegalAtTopLevel` in `lib/utils/topLevel.ts`, reported as
  AG3017 by the type checker and checked again by the builder so the
  refusal holds with the checker off). A block value written at the top level,
  `const xs = map([1]) as x { handle { } with (intr) { } }`, gets no block
  scopes, because `resolveBlockScopes` runs only per function or node body
  and per docstring.
- A call in the handler that returns an unanswered interrupt halts the
  block's runner, and the block returns the interrupt array as the
  handler's verdict, which `runHandlerChain` rejects as an invalid verdict.
  The path should be unreachable: `renderVerdict` rejects any raise under
  a handler, and the pause sites above throw first.
- An abort inside the handler (a guard trip, a cancel) returns from the
  block as an `AbortedResult`, which `runHandlerChain` rethrows with
  `result.toError()`, as it does for a compiled def used as a handler. The
  `handler-guard-trip*.agency` tests pin that the error arrives unchanged.
- A function called from a handler can create a pinned checkpoint at its
  entry for `Result` error handling, and that checkpoint holds the handler
  block's frame. A rewind to it re-enters the handler with its saved
  counters and skips to the call. No test covers this.
- Two runs of one handler can be in flight on one stack at once, when a
  subprocess forwards several interrupts together. Each run releases its own
  frame by identity at exit (`StateStack.release`), so the first to finish
  never takes the other's frame. So does every scope inside the run,
  including an `llm()` call. See `docs/misc/stateStack.md`, "A scope
  releases its own frame". `tests/agency/subprocess/concurrent-handled-slow.agency`
  checks that each run's frame is still on the stack after the earlier runs
  finish, and `concurrent-handled-llm.agency` covers an `llm()` call in one
  run while another run is inside a def.
- A `goto` in a handler function is refused (AG1036), like a `goto` in any
  other block.

## Replay and helper calls: the hoistCalls pass

Resume replay re-runs the statement that was in progress at the pause.
Before 2026-07, that replay also re-executed helper calls inside that
statement which had already completed — `llm(msg, llmOptions(...))`
re-ran `llmOptions()`. The
`hoistCalls` preprocessor pass (docs/dev/compiler/hoist-calls.md) rewrites every
such helper into its own `const __hoist_N = ...` statement, so on
resume the helper's completed step is skipped and its value read back
from the frame instead of recomputed.

The pass does not reach every shape, and it does not see TypeScript
helpers, so a step can still make two calls. When the first has finished
and the second raises an interrupt no handler settles, the raise is
rejected and nobody is asked. See "Refusing a pause that could not be
resumed" in `docs/misc/stateStack.md`.

## Code fingerprints on resume

Before restoring state, `respondToInterrupts` refuses a checkpoint whose
referenced modules have changed since it was created. See
`docs/dev/runtime/checkpoint-code-fingerprints.md`.
