# Remove the TypeScript helpers that can pause

Remove the ways a TypeScript helper can pause a run, so that code which can pause is written in Agency. This closes #1759 for the documented API.

Revised after the review in `2026-12-28-remove-pausing-ts-helpers-review.md`. The first version deleted several runtime checks as "only helpers need them". The review ran programs with no TypeScript helper that reach two of them, so this version keeps every check that anything else can reach. See "Checks that stay".

Revised again after the second review in `2026-12-28-remove-pausing-ts-helpers-review-2.md`, which checked the plan against main at `a7816f2c5` (v0.63.0). #1767 and #1772 have merged. The main changes are the Perry entry, the `withRetry` example, and the reason for keeping `throwIfPauseTaken`.

## The part that needs your yes

You named three methods: `run.call`, `run.interrupt`, and `agency.interrupt`. Three more parts of `agency.*` belong with them. I recommend removing all six in one PR, as two commits. The two belong together: if commit 2 is dropped, see "If you say no to commit 2" below.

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
  const result = guard(cost: $0.000001) {
    return ask()
  }
  return result
}
```

With the test model a call costs $0.000002, so the guard should ask whether to approve more budget. Nobody is asked. The guard reports success, and its value is `helper got: [{"type":"interrupt","effect":"std::guard", …`. This still happens on main at v0.63.0. `agency.withResumableScope` does the same when the helper uses the scope's result, as in `helper got: ${reply}`. It is correct when the helper returns the scope's result unchanged.

### If you say no to commit 2

There is a smaller fix for the program above: `agency.llm` passes its result through `stopOnInterrupts`, the check `__call` makes since #1767, and the public scope does the same. It is about ten lines. The reviewer ran it for `llm`: the person is asked, and approve and reject both give the right result.

It is not enough for the rule. A helper could still pause, a resume would run the helper again from its first line, and the guide would have to say "code which can pause is written in Agency, except for `agency.llm` and `agency.withResumableScope`". I recommend commit 2.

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
def withRetry(work: () => string): any {
  for (attempt in [1, 2, 3, 4, 5]) {
    const result = try work()
    if (result is success(value)) {
      return value
    }
    if (result.rejected) {
      return result
    }
  }
  return "gave up"
}
```

`try` turns a rejection into a failure, the same as an error. Without the `rejected` check, a person who says no is asked four more times. The second review ran both versions: this one asks once, and the one without the check asks five times. The guide has to explain the check, because `rejected` is not in the guide today.

## The rule after this change

**No method on `agency.*` raises an interrupt.** A helper can read the run, add to a thread, charge costs, install a guard, and take a lock.

The runtime still has functions that call an Agency function and carry its interrupts: `__call`, `callForOutcome` and `withResumableScope`. Compiled Agency code is made of `__call`, and `withResumableScope` gives TypeScript the same numbered steps that the compiler writes for Agency code. They stay in the runtime and leave the documented API.

A file in `lib/stdlib`, or `learnedFunction.ts`, that uses them follows one of three patterns:

| Pattern | Files |
| --- | --- |
| It makes one call and returns the result unchanged. | `concurrency.ts` (`_withLock`), `learnedFunction.ts`, `thread.ts` (`_runGuarded`) |
| It gives each call its own `s.step`. | `cli.ts`, `agentReplSession.ts`, `markdown.ts`, `store.ts` |
| It runs where nothing can pause, and treats an unanswered interrupt as a refusal. | `mcpCallInterrupt.ts`, `raiseOrRefuse.ts` |

Other runtime files call Agency functions as part of the runtime's own handling of interrupts (`branchCall.ts`, `prompt.ts`, `node.ts`, `guardTripInterrupt.ts`), return the result unchanged (`createdTool.ts`, `functionRefReviver.ts`), or turn an interrupt into an error or a failure (`hiddenTools.ts`, `validateChain.ts`).

Two places used to fit no pattern: the thread summary in `lib/stdlib/threads.ts`, and Agency callbacks in `runtime/hooks.ts`. A guard could trip inside either one, and the interrupt was dropped. #1772 fixed both. A trip there is now thrown, and `threads.ts` passes it on. Commit 2 only has to import `llm` directly.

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

| What the helper does | On main |
| --- | --- |
| `__call(currentRun(), fn, …)` | The person is asked. |
| `fn.invoke(currentRun(), …)` | The interrupt comes back as a value. |

The guide will say that these names belong to compiled code. I don't propose a runtime check on `invoke`, because the runtime itself calls it in about ten places and handles the interrupts there.

I also don't propose an error when an Agency function is passed to TypeScript. Standard library functions take Agency functions as arguments, so the check would need an exception for them.

## Does `agency.interrupt` always have an Agency equivalent?

Every use in our tests has one. No product code in this repo uses it, and neither do claude-code-agent, camera-agent, pixel-pool, or bmo. Perry uses `run.call` once, and that use has no equivalent (the second case below).

| What the helper did | In Agency |
| --- | --- |
| Asked after an `await` | TypeScript returns, Agency asks, and Agency calls TypeScript again. |
| Asked for a value (`expectsValue`) | `const answer = interrupt files::name("Which name?")` |
| Asked in a loop | A `for` loop with an `interrupt` in it. |
| Chose the effect while running | A `match` with one `interrupt` per effect. `interrupt name(...)` with a variable does not work, because Agency reads `name` as the effect. |

**Two cases have no equivalent.**

**A library that calls back.** A TypeScript library may call back in the middle of its own work, for example `importRows(rows, onDuplicate)`, and the callback may want to ask a person. The library can't be paused half way. The way around it is to find the duplicates first, ask about them in Agency, and then call the library with the answers. A library that can't be split this way can't ask.

**Setup that must run again on each resume.** Perry's `src/agent/stopsWithRun.ts` sets a signal on the run and then calls an Agency function through `run.call`. When the run pauses and resumes, the helper runs again from its first line, so the signal is set again. Two Agency statements don't do that: the first one has finished, so a resume skips it.

Perry needs this only because of an Agency bug: cancelling a run doesn't stop a child process the run started. That bug has its own plan, "Stop a run's child process when the run is cancelled". Its fix ships in the same release as this change, or an earlier one. Perry pins 0.61.2, so nothing breaks until it upgrades, and it deletes `stopsWithRun` in the PR that upgrades.

## What has merged

#1767 merged as `9a8ccd59d` and #1772 as `99b4aafee`. #1761, #1763 and #1771 are closed. The first step is to bring this branch, which is still on v0.62.0, up to date with main.

`HaltSignal` stays, because `__call` throws it since #1767.

These parts of #1767 test helpers and go away here:

- The nodes `retries`, `conditionIgnoresTheStop`, and `helperIgnoresTheStop`, with `withRetry` and `ignoreErrors` in `helpers.mjs`.
- Its edits to `ts-helpers.md`, and the lines about helpers in `docs/dev/runtime/interrupts.md`.

## Checks that stay

The first version of this plan deleted these. Each is reached by something other than a documented helper, so each stays, with its tests.

| Check | What reaches it without a helper |
| --- | --- |
| `throwIfPauseTaken`, `ctx.pauseTaken` | `__call` stays importable. A TypeScript function that catches what `__call` throws, and returns `"fallback"`, hides the host's pause. With the check the run pauses, resumes, and returns the real value. Without it the run never pauses. The first review's `thread` block example no longer needs the check, since #1772. |
| The raw-rejection branch in `prompt.ts` | An Agency tool that does `return reject("the file is protected")`. Without the branch the model read raw JSON and called the tool five times. |
| `throwIfStopped` in `call.ts` | `__call` stays importable. A TypeScript function that catches the stop and calls again sent mail before the person answered. The check applies to every caller of `__call`. |
| The check at the end of `Runner.stoppable` | The same route: a caller that swallows the stop and returns a value of its own. |
| The `catch` in `Runner.runInChild` that calls `refuseSkippedCall` | `__call` throws the same signal it catches. Its comment names helpers and is reworded. |

One of these gets a new test, because no test has the shape today: the Agency tool that returns `reject()`. `throwIfPauseTaken` is covered by the three `host-pause` nodes that are rewritten below.

Rule for any later deletion of a check that protects a handler, a pause or a rejection: show a program that reaches it today, and show that the program cannot be written after the change. "I found no other caller" is not enough.

## Issues

- **#1759** closes.
- **#567** stays open. It asks for a way to approve more budget when `agency.addCost` goes over a limit. Its proposed fix raises an interrupt from TypeScript, which this change rules out. I suggest a comment saying that the question has to come from the Agency code that called the helper.

No other open issue mentions these methods.

## Steps

### Commit 1: the three methods

- **Merge main into the branch.** Small effort. Everything below assumes #1767 and #1772.
- **Delete `agencyInterrupt.ts` and take `call`, `callWith`, and `interrupt` off the handle.** Small effort, high impact. This closes #1759.
- **Move the handler tests out of `agencyInterrupt.test.ts` before deleting it.** Small effort, high impact. Five tests under "raising inside a handler" check that a handler never hears its own raise and that nested handlers don't recurse. That is safety behavior. They move to a new `interruptWithHandlers.test.ts` and call `interruptWithHandlers(run, …)` directly.
  - Each test handler takes its own run, from its argument or from `currentRun()` on its first line. The list of running handlers and the nesting depth are kept on that run. A handler that reuses the outer `run` is not nested, and "allows wide concurrency where each lineage also nests legitimately" would pass without testing nesting.
  - Import `withPushedHandler` and `withResumableScope` directly from the start, so commit 2 doesn't touch these tests again.
- **Delete what only `agencyInterrupt.ts` sets or triggers.** Small effort, low impact. These are `CallCounter.raised`, `earlierCallThenRaiseMessage`, the `stepRunsAgain` option, and the line in `runner.ts` that clears saved values named `__interrupt_<path>`. Everything in "Checks that stay" stays.
- **Reword two error messages in `calledFrom.ts`.** Small effort, low impact. They tell the reader to use `s.step(...)` in `agency.withResumableScope`. The checks themselves stay, because Agency callbacks and handlers can still trigger them.
- **Delete and rewrite the tests listed below.** Medium effort, medium impact.
- **Rewrite the guide.** Medium effort, high impact.

### Commit 2: the other three

- **Take `llm`, `withResumableScope`, and `withHandler` off `agency`, with their types.** Small effort, high impact. This fixes the guard program at the top.
- **Import `llm` directly in `threads.ts`.** Small effort, low impact. It is the only file in `lib/`, apart from tests, that uses any of the three through `agency.*`.
- **Point the unit tests at the functions themselves.** Small effort, low impact. Run `lib/stdlib/mcp.test.ts` and `mcpCallInterrupt.test.ts`. The typecheck can't report them, because `tsconfig.tests.json` leaves out the tests in `lib/stdlib`.

## Tests

### Test programs

| Program | What to do | Why |
| --- | --- | --- |
| `ts-helpers/agency-handle-approves-ts-interrupt` | Delete | `tests/agency/handlers/` covers an approving handler. |
| `ts-helpers/agency-handle-rejects-ts-interrupt` | Delete | The same folder covers a rejecting handler. |
| `ts-helpers/interrupt-handler-approve` | Delete | Same. |
| `ts-helpers/interrupt-handler-reject` | Delete | Same. |
| `ts-helpers/interrupt-resume-idempotency` | Delete | It checks that a handler is not asked again after a resume. `handleBlock` in #1767's `loops-and-blocks` covers that. |
| `ts-helpers/handle-interrupt-after-await` | Delete | One node checks that a handler does not hear its own raise. `handler-raises-outer-approves` checks the same and counts the handler's runs. |
| `ts-helpers/handle-second-interrupt-refused` | Delete | It tests a limit on `run.interrupt`. |
| `ts-helpers/handle-two-calls-at-once` | Delete | It tests `run.call`. |
| `ts-helpers/interrupt-every-round-in-loop` | Delete | `substeps/interrupt-every-round-in-nested-loop` has the same loops in Agency. |
| `ts-helpers/handle-call-plain-after-await` | Rewrite | Keep the half that shows `agency.*` throws after an `await`. Add the three replacements above. |
| `fork/handlers/ts-raise-in-arm-rejected` | Rewrite | Raise from an Agency function that sleeps first, with the same 300 ms and 100 ms delays, so both arms are live. It checks that one arm's `reject` stays in that arm. |
| `agency-js/serve-helper-interrupt-after-await` | Delete | `serve-policy` covers a policy on a served function. |
| `agency-js/host-pause` | Rewrite 3 nodes, delete 4 | Seven nodes use a removed method. `fallback`, `cancelledInCatch` and `listOfALoop` are rewritten with `__call`. They cover a swallowed pause, a cancel that wins over a pause, and a pause outside a step body. `twoCalls`, `throwsItsOwn`, `retriesFiveTimes` and `raiseInCatch` go. |
| `agency-js/leftover-frame` | Delete 9 nodes | `helperLoops`, `helperSteps`, `helperCallsThenAsks`, `helperAsksHandler`, `onePauses`, `helperSkips`, `helperAsksInstead`, `handlerCalls`, and `handlerChangesItsMind` go through a helper. The other nodes stay, with new fixtures. Before `handlerCalls` goes, its case (a handler that calls Agency functions on a resume while an earlier call is waiting) gets a test written in Agency, or a unit test if Agency cannot reach it. |
| `interrupts/call-positions/from-typescript` (from #1767) | Delete, after moving 3 nodes | `personAnswersBoth`, `handlerHearsBoth`, and `plainCallFirst` move to `conditions.agency`, with `confirm` as an Agency function. `whileCondition` and `whileMethod` cover the two loop nodes. |
| `ts-helpers/resumable-scope-resume` | Delete in commit 2 | It uses `run.interrupt`, so if commit 2 is dropped it needs a rewrite instead. |
| `ts-helpers/halt-trycatch-cleanup` | Delete in commit 2 | `resumableScope.test.ts` covers the scope. |
| `agency-js/resumable-scope/` (3 programs) | Delete in commit 2 | Same. One end-to-end test of a scope that pauses and resumes through a real checkpoint is kept or added, in `walkMarkdown` or `updateData`, because the REPL and both of those depend on scopes. |

`ts-helpers/cost-guard-trips` and `ts-helpers/fork-branch-isolation` stay as they are.

### New tests

- A `Runner` test for a resume that skips the paused call, and for the `catch` in `runInChild`. The deleted `helperSkips`, `helperAsksInstead` and `handlerChangesItsMind` nodes were the programs that reached them.
- The Agency tool that returns `reject()`, named in "Checks that stay".
- A test that lists the keys of `agency` and of `agency.current()`. A new method can't appear unnoticed. It does not catch an existing method that starts to raise.

## Key decisions

- **Remove `llm` and the scope as well.** The benefit is a rule with no exceptions and a fix for the guard bug. The cost is that a helper which wants a model reply has to get it from Agency. None of your projects calls either one.
- **Add no replacement for `run.call`.** The benefit is that no public method makes a pause possible again. The cost is that some helpers become two functions.
- **Leave `__call` and the other compiled-code exports alone.** Compiled files import them from the same entry point. Moving them to a separate entry point changes every generated file, and a determined helper could import from there too.
- **Keep every check that something else can reach.** The cost is a few lines that a documented helper can no longer trigger. The benefit is that a callback, an Agency tool, or TypeScript that imports `__call` behaves as it does today.
- **Keep `agency.withCostGuard`, `agency.withTimeGuard`, and `agency.thread.with`.** All three do less after commit 2. They are harmless, and removing them is a separate question.
  - Only `addCost` and `addTokens` charge a cost guard inside a helper.
  - A time guard's trip is seen by a step or a model call, and a helper will have neither. A 20 ms guard around an 80 ms wait did not trip. It helps only a helper that watches the abort signal.
  - `thread.with` only changes where `agency.thread.user` and similar calls add messages.

## Risks and unknowns

- **`fn.invoke(...)` still loses an interrupt.** It is undocumented, but a helper that finds it gets the #1759 bug. The comment that closes #1759 will say this route remains.
- **`withCostGuard` stays, and its trips throw.** A helper that goes over the limit with `addCost` gets an error it can catch. It does not ask anyone. This is #567.
- **Helpers I couldn't search for.** I checked this repo, its sibling packages, and your five projects. Perry is the only one with a use. Someone else's helper would fail with `run.call is not a function`.
- **The release has to include the fix for cancelled child processes.** Without it, Perry can't upgrade: it would lose `run.call` and still need it.
- **The rewritten tests are not written yet.** Both commits' removals have been built and tested on main, but not the moved handler tests or the rewritten `host-pause` nodes.

## Files touched, largest diff first

1. `lib/runtime/agencyInterrupt.test.ts`: deleted, 591 lines. About 220 of them move to `interruptWithHandlers.test.ts`.
2. `docs/site/guide/ts-helpers.md`: 780 lines today, and more than half of it goes. Remove the sections on `run.call`, `agency.llm`, `withHandler`, catching errors from an Agency function, and resumable scopes. Add "Code that can pause is written in Agency" near the top with the before and after example. Remove the advice to import an Agency `def` and call it, which has never worked. Rewrite the `thread.with` and `withCostGuard` examples, which use `agency.llm`. Correct the guards section, which says trips from TypeScript guards "are just as resumable" as Agency's.
3. The deleted programs in `tests/agency/ts-helpers/` and `tests/agency-js/`.
4. `lib/runtime/agencyInterrupt.ts`: deleted, about 250 lines.
5. `tests/agency-js/leftover-frame/` and `tests/agency-js/host-pause/`: nodes, helpers, and fixtures.
6. `docs/site/guide/unused.md`: the `agency.llm`, `withHandler`, and `withResumableScope` examples.
7. `docs/dev/runtime/pause.md`: the section "A helper that catches a pause" is rewritten to give `__call` as the reason. Item 3 of its list, about `run.interrupt`, goes.
8. `lib/runtime/agency.ts`, `runner.ts`, `state/calledFrom.ts`, `interrupts.ts`, `portable.ts`: small deletions.
9. `lib/stdlib/threads.ts`: the direct import.
10. `lib/runtime/agencyLlm.test.ts`, `agencyLlm.checkpointInfo.test.ts`, `resumableScope.test.ts`, `agency.test.ts`, and `lib/stdlib/mcp.test.ts`, `mcpCallInterrupt.test.ts`: direct imports.
11. `docs/dev/runtime/interrupts.md`: the count of cleared prefixes goes from ten to nine, the reason `stoppable` keeps the statement's id on the path changes (each saved frame records the step path it was called from), and the lines about helpers go.
12. `docs/dev/runtime/async-context.md`, `docs/dev/hosting/statelog.md`, `docs/dev/runtime/checkpointing.md`, `docs/dev/runtime/running-without-node.md`, `docs/dev/agents/tool-loop-guards.md`, `docs/dev/compiler/hoist-calls.md`, `docs/misc/stateStack.md`, `docs/dev/runtime/config.md`, `docs/dev/runtime/checkpoint-code-fingerprints.md`, `docs/dev/llm/decision-models.md`: single mentions.
13. Comments in `runner.ts` (on `stoppable`), `call.ts`, `pause.ts`, `state/context.ts`, `asyncContext.ts`, `resumableScope.ts`, `guardTripInterrupt.ts`, `haltSignal.ts`, and `scripts/lint-run-reads.mjs`, plus the fixture `tests/lint-run-reads/project/lib/reported.ts`.
14. `CHANGELOG.md`: a breaking change with the before and after example. v0.63.0 told helper authors to rethrow `RunControlSignal` around `run.call`, so the entry says that this advice goes with the method.

## What I ran and what I only read

The second review ran these on main at `a7816f2c5`, with both commits' removals applied where that matters:

- The program at the top still loses the interrupt.
- `deleteOldFiles` asks once per file. Skipping a rejected file with `try` works.
- The typecheck passes after commit 1. After commit 2, `lib/stdlib/threads.ts` is the only product file that fails.
- The unit tests in `lib/runtime` and `lib/stdlib` fail only in files this plan lists. One more file, `store.integration.test.ts`, timed out once and passed when run alone.
- `tests/agency` folders `interrupts`, `handlers`, `fork/handlers`, `guards` and `ts-helpers` fail only in programs this plan lists.
- `leftover-frame` fails in exactly the 9 nodes listed, and `host-pause` in the 7. `agent-repl`, `host-pause-in-repl` and `resumed-arguments` pass.

The results below are older, from before #1767 and #1772 merged.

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
- `throwIfPauseTaken` deleted as well, which this version of the plan no longer does. `host-pause` passed without its 7 helper nodes, and so did every `agency-js` folder with "pause" or "resume" in its name. The four unit tests under "a pause that has been taken" fail and would be deleted.

I ran one thing for commit 2. With the three methods taken off `agency` on main, the typecheck of the product code reports one file, `lib/stdlib/threads.ts`. It stops there and never reaches the test files, so the list of unit tests comes from a search.

I only read these:

- The list of internal files and the pattern each one follows.
- That the raw rejection branch in `prompt.ts` has no other caller.
- That the existing Agency tests cover the deleted programs. I compared the programs and did not measure coverage.
- The searches of your five projects. Perry's `stopsWithRun.ts` landed about four hours after the first search, and the second review found it.

## What changed on main after the second review (added 2026-12-29)

- **The fix for cancelled child processes has merged** (#1779). The risk "The release has to include the fix for cancelled child processes" is settled.
- **#1778 added tests that use the removed methods.** In `tests/agency-js/host-pause`: the nodes `pauseInHelperLoop` and `pauseInHelperSteps`, their two `NoPause` cases, and the helpers `saveEach` and `saveEachInSteps`. These go, with their fixtures. `pauseInLastRound` and `lastRoundNoPause` use no helper and stay. In `tests/agency-js/leftover-frame`, `whileInTool` uses no helper and stays.
- **#1777 changed `stdlib/policy.agency` only.** It does not touch this plan.
- **A compile rule is in progress that refuses a call which can hand back a rejection as a condition** (`if (confirm())`). The three nodes that move to `conditions.agency` use `confirm` as a condition. Write them so they compile under that rule: `confirm() catch false`, or `confirm() == true` where the test is about `==`.

## Changes from the third review (2026-12-28-remove-pausing-ts-helpers-review-3.md)

These, and the section above, replace earlier text wherever they disagree. The third review checked the plan against main at `4d12728f5`.

**One more check stays, and gets a test.** `Runner.pauseIfRequested` leaves a host's pause for a later statement when a resume would repeat an earlier call (`runner.ts:490`, `whyPauseCannotResume`). Add it to "Checks that stay". Its only end-to-end tests are `twoCalls` and `pauseInHelperLoop`, which this plan deletes. Agency code reaches the check with no helper, because the right side of `??=` keeps two calls in one step. Add the node `pauseInSharedStep` from the review's finding 1 to `host-pause`. It must record `asked secret`, `asked draft`, `wrote draft`, `resumed`, `after the save`.

**Replace `pauseInHelperSteps` with an Agency node.** Add `pauseAfterRejection` from the review's finding 3: "secret" is rejected first, then the pause lands inside "draft". It must record `asked secret`, `asked draft`, `resumed`, `wrote draft`, `after the loop`.

**`host-pause` has nine nodes that use a removed method, not seven.** The seven in the table, plus `pauseInHelperLoop` and `pauseInHelperSteps`.

**`ts-helpers/resumable-scope-resume` is deleted in commit 1,** not commit 2. Its helper calls `agency.interrupt`.

**The moved `confirm` nodes use `(confirm("delete?") catch false)`,** with the parentheses. This is needed today, not only for the coming compile rule: with `confirm` as an Agency function, a rejected `if (ready && confirm("delete?"))` runs its body (#1764). Two of the three nodes use `confirm`. `plainCallFirst` uses `ask() == "yes"` and moves unchanged.

**`handlerCalls` is rewritten in Agency,** with no unit-test fallback. Copy `extendedAfterAnswer` in `host-pause`: the guard's block calls `ask(...)`, and the handler calls a function before it approves more time.

**Types.** `agencyLlm.ts` and `resumableScope.ts` still use `LlmOpts`, `ResumableScope` and `ResumableScopeOpts`. Remove only their exports from `agency.ts` and `portable.ts`.

**Docs and comments.** Do not edit `hoist-calls.md:210`, `decision-models.md:346` or `checkpoint-code-fingerprints.md:51`: they name the internal `withResumableScope`, which stays. Do update the comments at `lib/runtime/prompt.ts:146`, `163`, `324`, `790`; `lib/runtime/agencyLlm.ts:2`, `44`, `52`, `79`; `lib/runtime/runner.test.ts:1946`; `docs/dev/runtime/interrupts.md:380`; and `TODO.md:39`. Leave the `evals/` files that name `agencyInterrupt.ts`; they are fixed samples.

**The untracked `scratch-repro3/` folder in this worktree is not part of the change.** Do not commit it.

**Order of work.**

1. Merge main and build once.
2. Add the new and rewritten tests first: `interruptWithHandlers.test.ts` with direct imports, the Agency nodes above, the `reject()` tool, and the three `host-pause` nodes rewritten with `__call`. They all pass before anything is removed, which shows they test today's behavior.
3. Commit 1: delete the old test programs, then remove `agencyInterrupt.ts` with its uses in `agency.ts`, `portable.ts`, `interrupts.ts`, `calledFrom.ts` and `runner.ts` in one edit. Typecheck once.
4. Commit 2: change the imports in `threads.ts` and the six unit test files first, then take the three methods off `agency`. Run `mcp.test.ts` and `mcpCallInterrupt.test.ts` by hand.
5. Guide, docs and comments last. Rebuild once before running the listed test programs.

Size, from the review: about 110 files, 3,000 lines deleted and 600 to 700 added.
