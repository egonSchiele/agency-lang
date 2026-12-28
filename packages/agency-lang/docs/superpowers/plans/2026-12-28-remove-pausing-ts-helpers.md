# Remove the TypeScript helpers that can pause

Remove the ways a TypeScript helper can pause a run, so that code which can pause is written in Agency. This closes #1759, and it lets us delete the checks that exist because a helper can lose or catch an interrupt.

## The part that needs your yes

You named three methods: `run.call`, `run.interrupt`, and `agency.interrupt`. Three more parts of `agency.*` belong with them. I recommend removing all six in one PR, as two commits. Commit 2 can be dropped without changing commit 1.

| Commit | Removed | Why |
| --- | --- | --- |
| 1 | `run.call`, `run.callWith`, `run.interrupt`, `agency.interrupt`, type `InterruptOpts` | Your decision. `run.callWith` is `run.call` with named arguments. |
| 2 | `agency.llm`, `agency.withResumableScope`, `agency.withHandler`, types `LlmOpts`, `ResumableScope`, `ResumableScopeOpts` | `llm` and the scope can pause too, and a helper loses their interrupts the same way. `withHandler` then has nothing left to handle. |

This program shows why commit 2 is needed. It uses none of the three methods you named.

```ts
export async function ask() {
  const reply = await agency.llm("Say hello");
  return `helper got: ${JSON.stringify(reply)}`;
}
```

```agency
node main() {
  const result = guard(cost: $0.01) {
    return ask()
  }
  return result
}
```

The model call costs $0.05, so the guard should ask whether to approve more budget. Nobody is asked. The guard reports success, and its value is `helper got: [{"type":"interrupt","effect":"std::guard", …`. This happens on main and on the branch of PR #1767. `agency.withResumableScope` under a time guard does the same.

If you drop commit 2, the guide has to say "code which can pause is written in Agency, except for `agency.llm` and `agency.withResumableScope`", and the bug above stays.

## What a user writes now

Before, a helper asked and then acted:

```ts
export async function deleteOldFiles() {
  const run = agency.current();
  const removed = [];
  for (const path of await findOldFiles()) {
    const answer = await run.interrupt({
      effect: "files::delete",
      message: `Delete ${path}?`,
      data: { path },
    });
    if (answer.type === "approve") {
      await removeFile(path);
      removed.push(path);
    }
  }
  return removed;
}
```

After, Agency asks, and TypeScript does the work between the questions:

```agency
import { findOldFiles, removeFile } from "./files.js"

effect files::delete { path: string }

def deleteOldFiles(): string[] {
  let removed: string[] = []
  for (path in findOldFiles()) {
    interrupt files::delete("Delete ${path}?", { path: path })
    removeFile(path)
    removed.push(path)
  }
  return removed
}
```

I ran the second version. It asks once for each file and removes each file once.

A rejected `interrupt` ends the Agency function with a failure. To skip a rejected file and go on, put the interrupt and the removal in a function of their own and call it with `try`.

A helper that took an Agency function and retried it also moves to Agency:

```agency
def withRetry(work: () => string): string {
  for (attempt in [1, 2, 3, 4, 5]) {
    const result = try work()
    if (result is success(value)) {
      return value
    }
  }
  return "gave up"
}
```

I ran this too. It asks again on each attempt and returns the value of the first attempt that works.

## The rule after this change

**No method on `agency.*` can pause.** A helper can read the run, add to a thread, charge costs, install a guard, and take a lock.

The runtime still has functions that call an Agency function and carry its interrupts: `__call` and `withResumableScope`. Compiled Agency code is made of `__call`, and `withResumableScope` gives TypeScript the same numbered steps that the compiler writes for Agency code. They stay in the runtime and leave the documented API.

A file in `lib/` that uses them follows one of three patterns:

| Pattern | Files |
| --- | --- |
| It makes one call and returns the result unchanged. | `concurrency.ts` (`_withLock`), `learnedFunction.ts`, `thread.ts` (`_runGuarded`) |
| It gives each call its own `s.step`. | `cli.ts`, `agentReplSession.ts`, `markdown.ts`, `store.ts` |
| It runs where nothing can pause, and treats an unanswered interrupt as a refusal. | `mcpCallInterrupt.ts`, `raiseOrRefuse.ts` |

One file follows none of them. `lib/stdlib/threads.ts` summarizes a thread when it ends, by calling `agency.llm` from a hook. It checks for a failure and does not check for an interrupt. Commit 2 moves it to the third pattern: an interrupt counts as a failed summary and is logged like the other failures.

I considered moving the other files to Agency and advise against it. `_withLock` and `_updateStore` release a lock in a `finally`, `_runGuarded` tracks which guard ids it owns, and the REPL drives the terminal. Agency has no equivalent for these. `markdown.ts` could move, but it is correct and tested today.

## What replaces `run.call(() => agency.x())`

The guide also uses `run.call` to make `agency.*` work after an `await`:

```ts
const run = agency.current();
const text = await loadText();
await run.call(() => agency.thread.user(text));
```

No new method replaces it. There are three ways to write this. I ran all three, the second one with `run.threads`.

1. **Take what you need before the `await`.**

   ```ts
   const thread = agency.thread.current();
   const text = await loadText();
   thread.push(smoltalk.userMessage(text));
   ```

2. **Use what the handle holds.** `agency.current()` keeps `addCost`, `addTokens`, `ctx`, `stack`, and `threads`. They belong to the handle, so they work after an `await`.
3. **Split the helper in two.** Agency calls `loadText()` and then `addText(text)`. Each function starts with the run current.

A model call that comes after an `await` is written in Agency with `llm()`.

The alternative was a `run.with(fn)` that only makes the run current. I rejected it because `fn` could then call anything that pauses, which is `run.call` under another name.

## When TypeScript calls an Agency function

It can't, through the documented API. An Agency function that reaches TypeScript is an object. These are the results on main, and none of them changes:

| What the helper does | What happens |
| --- | --- |
| `await fn("x")` | The node fails with `fn is not a function`. |
| `items.map(fn)` | It fails with `object is not a function`. |
| Imports a `def` from the compiled file and calls it | `TypeError: plain is not a function` |

`agency-lang/runtime` also exports `__call`, `currentRun`, and `AgencyFunction`, because compiled files import them. A helper can still import those names. I ran both routes:

| What the helper does | On main | After #1767 |
| --- | --- | --- |
| `__call(currentRun(), fn, …)` | The interrupt comes back as a value. | The person is asked. |
| `fn.invoke(currentRun(), …)` | The interrupt comes back as a value. | The interrupt comes back as a value. |

The guide will say that these names belong to compiled code. I don't propose a runtime check on `invoke`, because the runtime itself calls it in about ten places and handles the interrupts there.

I also don't propose an error when an Agency function is passed to TypeScript. Standard library functions take Agency functions as arguments, so the check would need an exception for them.

## Does `agency.interrupt` always have an Agency equivalent?

Every use in our tests has one. No product code uses it, and neither do perry, claude-code-agent, camera-agent, pixel-pool, or bmo.

| What the helper did | In Agency |
| --- | --- |
| Asked after an `await` | TypeScript returns, Agency asks, and Agency calls TypeScript again. |
| Asked for a value (`expectsValue`) | `const answer = interrupt files::name("Which name?")` |
| Asked in a loop | A `for` loop with an `interrupt` in it. |
| Chose the effect while running | A `match` with one `interrupt` per effect. `interrupt name(...)` with a variable does not work, because Agency reads `name` as the effect. |

**One case has no equivalent.** A TypeScript library may call back in the middle of its own work, for example `importRows(rows, onDuplicate)`, and the callback may want to ask a person. The library can't be paused half way. The way around it is to find the duplicates first, ask about them in Agency, and then call the library with the answers. A library that can't be split this way can't ask.

## Order with PR #1767

This lands after #1767, as one PR based on main. `HaltSignal` is the reason for the order. On main, only `agencyInterrupt.ts` throws it. After #1767, `__call` throws it too, so it stays.

These parts of #1767 exist only for helpers and go away here:

- `throwIfStopped` in `call.ts`, which refuses calls after a helper caught the stop.
- The check at the end of `Runner.stoppable` for a helper that returned a value of its own.
- The nodes `retries`, `conditionIgnoresTheStop`, and `helperIgnoresTheStop`, with `withRetry` and `ignoreErrors` in `helpers.mjs`.
- One unit test in `call.test.ts` and one in `runner.test.ts`.
- Its edits to `ts-helpers.md`, and the lines about helpers in `docs/dev/runtime/interrupts.md`.

`stopOnInterrupts`, `haltOnInterrupts`, the rest of `stoppable`, and `callForOutcome` stay. Agency code and the REPL need them.

`throwIfPauseTaken` and `ctx.pauseTaken`, from #1762, also go. They throw a host's pause a second time when a helper caught it. A pause never lands inside a fork arm or a tool call, so nothing else depends on them. Issue #1046 would let a pause land in a branch, and that work would have to decide how to stop the other branches.

## Issues

- **#1759** closes.
- **#1761** and **#1763** are closed by #1767.
- **#567** stays open. It asks for a way to approve more budget when `agency.addCost` goes over a limit. Its proposed fix raises an interrupt from TypeScript, which this change rules out. I suggest a comment saying that the question has to come from the Agency code that called the helper.

No other open issue mentions these methods.

## Steps

### Commit 1: the three methods

- **Delete `agencyInterrupt.ts` and take `call`, `callWith`, and `interrupt` off the handle.** Small effort, high impact. This closes #1759.
- **Move the handler tests out of `agencyInterrupt.test.ts` before deleting it.** Small effort, high impact. Five tests under "raising inside a handler" check that a handler never hears its own raise and that nested handlers don't recurse. That is safety behavior. They move to a new `interruptWithHandlers.test.ts` and call `interruptWithHandlers(run, …)` directly.
- **Delete the checks that only helpers need.** Small effort, medium impact. These are `throwIfStopped`, the check in `stoppable`, `throwIfPauseTaken`, `ctx.pauseTaken`, `CallCounter.raised`, `earlierCallThenRaiseMessage`, the `stepRunsAgain` option, and the branch in `prompt.ts` for a raw rejection returned by a TypeScript tool.
- **Reword two error messages in `calledFrom.ts`.** Small effort, low impact. They tell the reader to use `s.step(...)` in `agency.withResumableScope`. The checks themselves stay, because Agency callbacks and handlers can still trigger them.
- **Delete and rewrite the tests listed below.** Medium effort, medium impact.
- **Rewrite the guide.** Medium effort, high impact.

### Commit 2: the other three

- **Take `llm`, `withResumableScope`, and `withHandler` off `agency`, with their types.** Small effort, high impact. This fixes the guard program at the top.
- **Import `llm` directly in `threads.ts`, and treat an interrupt as a failed summary.** Small effort, low impact. It is the only file in `lib/`, apart from tests, that uses any of the three through `agency.*`.
- **Point the unit tests at the functions themselves.** Small effort, low impact.

## Tests

### Test programs

| Program | What to do | Why |
| --- | --- | --- |
| `ts-helpers/agency-handle-approves-ts-interrupt` | Delete | `tests/agency/handlers/` covers an approving handler. |
| `ts-helpers/agency-handle-rejects-ts-interrupt` | Delete | The same folder covers a rejecting handler. |
| `ts-helpers/interrupt-handler-approve` | Delete | Same. |
| `ts-helpers/interrupt-handler-reject` | Delete | Same. |
| `ts-helpers/interrupt-resume-idempotency` | Delete | It tests how a raise from TypeScript stores its answer. |
| `ts-helpers/handle-interrupt-after-await` | Delete | It tests `run.interrupt`. |
| `ts-helpers/handle-second-interrupt-refused` | Delete | It tests a limit on `run.interrupt`. |
| `ts-helpers/handle-two-calls-at-once` | Delete | It tests `run.call`. |
| `ts-helpers/interrupt-every-round-in-loop` | Delete | `substeps/interrupt-every-round-in-nested-loop` has the same loops in Agency. |
| `ts-helpers/handle-call-plain-after-await` | Rewrite | Keep the half that shows `agency.*` throws after an `await`. Add the three replacements above. |
| `fork/handlers/ts-raise-in-arm-rejected` | Rewrite | Raise from an Agency function that sleeps first. It checks that one arm's `reject` stays in that arm. |
| `agency-js/serve-helper-interrupt-after-await` | Delete | `serve-policy` covers a policy on a served function. |
| `agency-js/host-pause` | Delete 7 nodes | `twoCalls`, `fallback`, `throwsItsOwn`, `retriesFiveTimes`, `cancelledInCatch`, `raiseInCatch`, and `listOfALoop` test helpers that catch a pause. |
| `agency-js/leftover-frame` | Delete 9 nodes | `helperLoops`, `helperSteps`, `helperCallsThenAsks`, `helperAsksHandler`, `onePauses`, `helperSkips`, `helperAsksInstead`, `handlerCalls`, and `handlerChangesItsMind` go through a helper. The other nodes stay. |
| `interrupts/call-positions/from-typescript` (from #1767) | Delete, after moving 3 nodes | `personAnswersBoth`, `handlerHearsBoth`, and `plainCallFirst` move to `conditions.agency`, with `confirm` as an Agency function. `whileCondition` and `whileMethod` cover the two loop nodes. |
| `ts-helpers/resumable-scope-resume` | Delete in commit 2 | It uses `run.interrupt`, so if commit 2 is dropped it needs a rewrite instead. |
| `ts-helpers/halt-trycatch-cleanup` | Delete in commit 2 | `resumableScope.test.ts` covers the scope. |
| `agency-js/resumable-scope/` (3 programs) | Delete in commit 2 | Same. |

`ts-helpers/cost-guard-trips` and `ts-helpers/fork-branch-isolation` stay as they are.

### New tests

- A `Runner` test for a resume that skips the paused call. The deleted `helperSkips` node was the main program that reached that error. Only `StateStack` has a unit test for it.
- A test that lists the keys of `agency` and of `agency.current()`. A method that can pause can't come back unnoticed.
- Commit 2: a test that a guard trip during a thread summary leaves the thread without a summary and logs the reason.

## Key decisions

- **Remove `llm` and the scope as well.** The benefit is a rule with no exceptions and a fix for the guard bug. The cost is that a helper which wants a model reply has to get it from Agency. None of your projects calls either one.
- **Add no replacement for `run.call`.** The benefit is that no public method makes a pause possible again. The cost is that some helpers become two functions.
- **Leave `__call` and the other compiled-code exports alone.** Compiled files import them from the same entry point. Moving them to a separate entry point changes every generated file, and a determined helper could import from there too.
- **Delete `throwIfPauseTaken`.** The alternative is to keep it in case #1046 needs it. Nothing can reach it after this change, so no program could test it.

## Risks and unknowns

- **`fn.invoke(...)` still loses an interrupt.** It is undocumented, but a helper that finds it gets the #1759 bug.
- **`withCostGuard` stays, and its trips throw.** A helper that goes over the limit with `addCost` gets an error it can catch. It does not ask anyone. This is #567.
- **Helpers I couldn't search for.** I checked this repo, its sibling packages, and your five projects. Someone else's helper would fail with `run.call is not a function`.
- **I built commit 1's code but not its tests.** I also did not try the rewritten handler tests.

## Files touched, largest diff first

1. `lib/runtime/agencyInterrupt.test.ts`: deleted, 591 lines. About 220 of them move to `interruptWithHandlers.test.ts`.
2. `docs/site/guide/ts-helpers.md`: 780 lines today, and more than half of it goes. Remove the sections on `run.call`, `agency.llm`, `withHandler`, catching errors from an Agency function, and resumable scopes. Add "Code that can pause is written in Agency" near the top with the before and after example. Remove the advice to import an Agency `def` and call it, which has never worked.
3. The deleted programs in `tests/agency/ts-helpers/` and `tests/agency-js/`.
4. `lib/runtime/agencyInterrupt.ts`: deleted, about 250 lines.
5. `tests/agency-js/leftover-frame/` and `tests/agency-js/host-pause/`: nodes, helpers, and fixtures.
6. `docs/site/guide/unused.md`: the `agency.llm`, `withHandler`, and `withResumableScope` examples.
7. `docs/dev/runtime/pause.md`: the section "A helper that catches a pause".
8. `lib/runtime/agency.ts`, `call.ts`, `runner.ts`, `pause.ts`, `state/calledFrom.ts`, `interrupts.ts`, `state/context.ts`, `resumeSetup.ts`, `prompt.ts`, `portable.ts`: small deletions.
9. `lib/stdlib/threads.ts`: the direct import and the interrupt check.
10. `lib/runtime/agencyLlm.test.ts`, `agencyLlm.checkpointInfo.test.ts`, `resumableScope.test.ts`, `agency.test.ts`, and `lib/stdlib/mcp.test.ts`, `mcpCallInterrupt.test.ts`: direct imports.
11. `docs/dev/runtime/async-context.md`, `docs/dev/runtime/interrupts.md`, `docs/dev/runtime/running-without-node.md`, `docs/dev/agents/tool-loop-guards.md`, `docs/dev/compiler/hoist-calls.md`, `docs/misc/stateStack.md`: single mentions.
12. Comments in `asyncContext.ts`, `resumableScope.ts`, `guardTripInterrupt.ts`, `haltSignal.ts`, and `scripts/lint-run-reads.mjs`, plus the fixture `tests/lint-run-reads/project/lib/reported.ts`.
13. `CHANGELOG.md`: a breaking change with the before and after example.

## What I ran and what I only read

I ran these on main at `c27674d73`:

- The #1759 program, and the same bug through `agency.llm`, `agency.withResumableScope`, `__call`, and `fn.invoke`.
- Every row of the table of ways to call an Agency function from TypeScript.
- The Agency replacements: the delete loop, the retry, the three ways to work after an `await`, and the `match` over effects.
- A pause requested inside a fork arm. It landed after the fork.

I ran these on #1767 at `51e7e41c5`:

- The same bug programs. `run.call` and `__call` now ask. `agency.llm`, the scope under a time guard, and `fn.invoke` still lose the interrupt.
- Commit 1's code, as a throwaway edit: `agencyInterrupt.ts`, `throwIfStopped`, and the check in `stoppable` deleted. The typecheck passed.
- The unit tests in `lib/runtime`, `lib/stdlib`, and `lib/backends` on that edit: 8,314 passed and 3 failed. Two failures are the two unit tests listed above. The third, in `platform.test.ts`, came from an environment variable I had set, and the file passes without it.
- `tests/agency/interrupts`, `handlers`, `fork/handlers`, and `ts-helpers` on that edit. The only failures were programs that use the removed methods.
- `throwIfPauseTaken` deleted as well. `host-pause` passed without its 7 helper nodes, and so did every `agency-js` folder with "pause" or "resume" in its name. The four unit tests under "a pause that has been taken" fail and would be deleted.

I ran one thing for commit 2. With the three methods taken off `agency` on main, the typecheck of the product code reports one file, `lib/stdlib/threads.ts`. It stops there and never reaches the test files, so the list of unit tests comes from a search.

I only read these:

- The list of internal files and the pattern each one follows.
- That the raw rejection branch in `prompt.ts` has no other caller.
- What the thread summary receives when a guard trips. I ran such a program. It finished normally and I did not see the value.
- That the existing Agency tests cover the deleted programs. I compared the programs and did not measure coverage.
- The searches of your five projects, at each one's current commit.
