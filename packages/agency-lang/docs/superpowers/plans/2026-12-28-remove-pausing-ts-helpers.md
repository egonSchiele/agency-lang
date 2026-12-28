# Remove the TypeScript helpers that can pause

Remove the ways a TypeScript helper can pause a run, so that code which can pause is written in Agency. This closes #1759 for the documented API.

Revised after the review in `2026-12-28-remove-pausing-ts-helpers-review.md`. The first version deleted several runtime checks as "only helpers need them". The review ran programs with no TypeScript helper that reach two of them, so this version keeps every check that anything else can reach. See "Checks that stay".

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

With the test model a call costs $0.000002, so the guard should ask whether to approve more budget. Nobody is asked. The guard reports success, and its value is `helper got: [{"type":"interrupt","effect":"std::guard", …`. This happens on main and on the branch of PR #1767. `agency.withResumableScope` does the same when the helper uses the scope's result, as in `helper got: ${reply}`. It is correct when the helper returns the scope's result unchanged.

### If you say no to commit 2

There is a smaller fix for the program above: `agency.llm` passes its result through `stopOnInterrupts`, the check PR #1767 adds for every call, and the public scope does the same. It is about ten lines. The reviewer ran it for `llm`: the person is asked, and approve and reject both give the right result.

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

**No method on `agency.*` raises an interrupt.** A helper can read the run, add to a thread, charge costs, install a guard, and take a lock.

The runtime still has functions that call an Agency function and carry its interrupts: `__call`, `callForOutcome` and `withResumableScope`. Compiled Agency code is made of `__call`, and `withResumableScope` gives TypeScript the same numbered steps that the compiler writes for Agency code. They stay in the runtime and leave the documented API.

A file in `lib/stdlib`, or `learnedFunction.ts`, that uses them follows one of three patterns:

| Pattern | Files |
| --- | --- |
| It makes one call and returns the result unchanged. | `concurrency.ts` (`_withLock`), `learnedFunction.ts`, `thread.ts` (`_runGuarded`) |
| It gives each call its own `s.step`. | `cli.ts`, `agentReplSession.ts`, `markdown.ts`, `store.ts` |
| It runs where nothing can pause, and treats an unanswered interrupt as a refusal. | `mcpCallInterrupt.ts`, `raiseOrRefuse.ts` |

Other runtime files call Agency functions as part of the runtime's own handling of interrupts (`branchCall.ts`, `prompt.ts`, `node.ts`, `guardTripInterrupt.ts`), return the result unchanged (`createdTool.ts`, `functionRefReviver.ts`), or turn an interrupt into an error or a failure (`hiddenTools.ts`, `validateChain.ts`).

Two places fit no pattern, and both are the same problem:

- `lib/stdlib/threads.ts` summarizes a thread when it ends, by calling `agency.llm` from a hook. It checks for a failure and does not check for an interrupt.
- `runtime/hooks.ts` runs an Agency `callback(...)` and ignores an interrupt it returns. It relies on the type checker refusing interrupts in callbacks, but a guard can trip inside any `llm()` call.

A callback cannot pause, the same as a handler. The guard already knows what to do when a handler is running: it refuses the trip, and the trip stands as a rejection. It does not know about callbacks. The review reports a bug on main that follows from this, with a handler left unasked. That bug is a separate small PR that lands first (see "A fix that lands first"). After it, a trip inside a callback reaches `threads.ts` as an error, and commit 2 only has to import `llm` directly.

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

These parts of #1767 test helpers and go away here:

- The nodes `retries`, `conditionIgnoresTheStop`, and `helperIgnoresTheStop`, with `withRetry` and `ignoreErrors` in `helpers.mjs`.
- Its edits to `ts-helpers.md`, and the lines about helpers in `docs/dev/runtime/interrupts.md`.

## Checks that stay

The first version of this plan deleted these. Each is reached by something other than a documented helper, so each stays, with its tests.

| Check | What reaches it without a helper |
| --- | --- |
| `throwIfPauseTaken`, `ctx.pauseTaken` | A host pause that lands in a `thread { }` block. `Runner.thread` fires `onThreadEnd` in a `finally`, so an Agency `callback("onThreadEnd")` starts while the pause unwinds. With the check off, the reviewer's callback ran twice. |
| The raw-rejection branch in `prompt.ts` | An Agency tool that does `return reject("the file is protected")`. Without the branch the model read raw JSON and called the tool five times. |
| `throwIfStopped` in `call.ts` | `__call` stays importable. A TypeScript function that catches the stop and calls again sent mail before the person answered. The check applies to every caller of `__call`. |
| The check at the end of `Runner.stoppable` | The same route: a caller that swallows the stop and returns a value of its own. |
| The `catch` in `Runner.runInChild` that calls `refuseSkippedCall` | After #1767, `__call` throws the same signal it catches. Its comment names helpers and is reworded. |

Two of these get a new test, because no test has the shape today: a host pause inside a `thread` block with an `onThreadEnd` callback (added to `agency-js/host-pause`), and the Agency tool that returns `reject()`.

Rule for any later deletion of a check that protects a handler, a pause or a rejection: show a program that reaches it today, and show that the program cannot be written after the change. "I found no other caller" is not enough.

## A fix that lands first

The review reports this on main, with a program: a guard trips inside the summary call of `thread(summarize: true)`, or inside an `onThreadEnd` callback that calls `llm()`. The interrupt is discarded, but the guard has recorded the question as open. The next time the guard trips, it raises the recorded question again and does not ask the handlers. A handler that would have rejected is never asked, and the person is asked instead.

I ran the reviewer's program on main and it fails as described. It is filed as #1771. Note that `thread(summarize: true)` does nothing unless the program imports `std::thread`, which is why my first attempt showed no bug. The likely fix is in `guardTripInterrupt.ts`: treat a running callback the way a running handler is treated, so the trip stands as a rejection and nothing is recorded as open. It is its own PR, held for the owner like every change to handlers.

## Issues

- **#1759** closes.
- **#1761** and **#1763** are closed by #1767.
- **#567** stays open. It asks for a way to approve more budget when `agency.addCost` goes over a limit. Its proposed fix raises an interrupt from TypeScript, which this change rules out. I suggest a comment saying that the question has to come from the Agency code that called the helper.

No other open issue mentions these methods.

## Steps

### Commit 1: the three methods

- **Delete `agencyInterrupt.ts` and take `call`, `callWith`, and `interrupt` off the handle.** Small effort, high impact. This closes #1759.
- **Move the handler tests out of `agencyInterrupt.test.ts` before deleting it.** Small effort, high impact. Five tests under "raising inside a handler" check that a handler never hears its own raise and that nested handlers don't recurse. That is safety behavior. They move to a new `interruptWithHandlers.test.ts` and call `interruptWithHandlers(run, …)` directly.
- **Delete what only `agencyInterrupt.ts` sets or triggers.** Small effort, low impact. These are `CallCounter.raised`, `earlierCallThenRaiseMessage`, the `stepRunsAgain` option, and the line in `runner.ts` that clears saved values named `__interrupt_<path>`. Everything in "Checks that stay" stays.
- **Reword two error messages in `calledFrom.ts`.** Small effort, low impact. They tell the reader to use `s.step(...)` in `agency.withResumableScope`. The checks themselves stay, because Agency callbacks and handlers can still trigger them.
- **Delete and rewrite the tests listed below.** Medium effort, medium impact.
- **Rewrite the guide.** Medium effort, high impact.

### Commit 2: the other three

- **Take `llm`, `withResumableScope`, and `withHandler` off `agency`, with their types.** Small effort, high impact. This fixes the guard program at the top.
- **Import `llm` directly in `threads.ts`.** Small effort, low impact. It is the only file in `lib/`, apart from tests, that uses any of the three through `agency.*`.
- **Point the unit tests at the functions themselves.** Small effort, low impact.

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
| `agency-js/host-pause` | Keep | Its helper nodes are the tests of `throwIfPauseTaken`, which stays. A node that uses a removed method is rewritten to use `__call`. |
| `agency-js/leftover-frame` | Delete 9 nodes | `helperLoops`, `helperSteps`, `helperCallsThenAsks`, `helperAsksHandler`, `onePauses`, `helperSkips`, `helperAsksInstead`, `handlerCalls`, and `handlerChangesItsMind` go through a helper. The other nodes stay, with new fixtures. Before `handlerCalls` goes, its case (a handler that calls Agency functions on a resume while an earlier call is waiting) gets a test written in Agency, or a unit test if Agency cannot reach it. |
| `interrupts/call-positions/from-typescript` (from #1767) | Delete, after moving 3 nodes | `personAnswersBoth`, `handlerHearsBoth`, and `plainCallFirst` move to `conditions.agency`, with `confirm` as an Agency function. `whileCondition` and `whileMethod` cover the two loop nodes. |
| `ts-helpers/resumable-scope-resume` | Delete in commit 2 | It uses `run.interrupt`, so if commit 2 is dropped it needs a rewrite instead. |
| `ts-helpers/halt-trycatch-cleanup` | Delete in commit 2 | `resumableScope.test.ts` covers the scope. |
| `agency-js/resumable-scope/` (3 programs) | Delete in commit 2 | Same. One end-to-end test of a scope that pauses and resumes through a real checkpoint is kept or added, in `walkMarkdown` or `updateData`, because the REPL and both of those depend on scopes. |

`ts-helpers/cost-guard-trips` and `ts-helpers/fork-branch-isolation` stay as they are.

### New tests

- A `Runner` test for a resume that skips the paused call, and for the `catch` in `runInChild`. The deleted `helperSkips`, `helperAsksInstead` and `handlerChangesItsMind` nodes were the programs that reached them.
- The two programs named in "Checks that stay".
- A test that lists the keys of `agency` and of `agency.current()`. A new method can't appear unnoticed. It does not catch an existing method that starts to raise.

## Key decisions

- **Remove `llm` and the scope as well.** The benefit is a rule with no exceptions and a fix for the guard bug. The cost is that a helper which wants a model reply has to get it from Agency. None of your projects calls either one.
- **Add no replacement for `run.call`.** The benefit is that no public method makes a pause possible again. The cost is that some helpers become two functions.
- **Leave `__call` and the other compiled-code exports alone.** Compiled files import them from the same entry point. Moving them to a separate entry point changes every generated file, and a determined helper could import from there too.
- **Keep every check that something else can reach.** The cost is a few lines that a documented helper can no longer trigger. The benefit is that a callback, an Agency tool, or TypeScript that imports `__call` behaves as it does today.
- **Keep `agency.withCostGuard`.** After commit 2 only `addCost` and `addTokens` charge it inside a helper, so it does less. It is harmless, and removing it is a separate question. The guide's example for it is rewritten without `agency.llm`.

## Risks and unknowns

- **`fn.invoke(...)` still loses an interrupt.** It is undocumented, but a helper that finds it gets the #1759 bug. The comment that closes #1759 will say this route remains.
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
7. `docs/dev/runtime/pause.md`: the section "A helper that catches a pause" is rewritten to give the `thread` block and callback as the reason.
8. `lib/runtime/agency.ts`, `runner.ts`, `state/calledFrom.ts`, `interrupts.ts`, `portable.ts`: small deletions.
9. `lib/stdlib/threads.ts`: the direct import and the interrupt check.
10. `lib/runtime/agencyLlm.test.ts`, `agencyLlm.checkpointInfo.test.ts`, `resumableScope.test.ts`, `agency.test.ts`, and `lib/stdlib/mcp.test.ts`, `mcpCallInterrupt.test.ts`: direct imports.
11. `docs/dev/runtime/async-context.md`, `docs/dev/runtime/interrupts.md`, `docs/dev/runtime/running-without-node.md`, `docs/dev/agents/tool-loop-guards.md`, `docs/dev/compiler/hoist-calls.md`, `docs/misc/stateStack.md`, `docs/dev/runtime/config.md`, `docs/dev/runtime/checkpoint-code-fingerprints.md`, `docs/dev/llm/decision-models.md`: single mentions.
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
- `throwIfPauseTaken` deleted as well, which this version of the plan no longer does. `host-pause` passed without its 7 helper nodes, and so did every `agency-js` folder with "pause" or "resume" in its name. The four unit tests under "a pause that has been taken" fail and would be deleted.

I ran one thing for commit 2. With the three methods taken off `agency` on main, the typecheck of the product code reports one file, `lib/stdlib/threads.ts`. It stops there and never reaches the test files, so the list of unit tests comes from a search.

I only read these:

- The list of internal files and the pattern each one follows.
- That the raw rejection branch in `prompt.ts` has no other caller.
- What the thread summary receives when a guard trips. I ran such a program. It finished normally and I did not see the value.
- That the existing Agency tests cover the deleted programs. I compared the programs and did not measure coverage.
- The searches of your five projects, at each one's current commit.
