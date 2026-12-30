# Second review: remove the TypeScript helpers that can pause

Plan: `2026-12-28-remove-pausing-ts-helpers.md`, as revised after the first review.

## Verdict

**The design is right, and both commits should go ahead. Change three things in the plan first:**

1. Perry now uses `run.call`, and Agency code can't replace that use. A one-line bug fix in Agency removes the need for it.
2. The `withRetry` example for the guide asks a person again after they say no.
3. The reason given for keeping `throwIfPauseTaken` stopped being true when PR #1772 merged. The test planned for it would pass with the check deleted.

PRs #1767 and #1772 both merged after the plan was written, so I checked the plan against main at `a7816f2c5` (v0.63.0). I built main in a throwaway worktree, made both commits' removals there, and ran the tests. The removals work. The programs that broke are the ones the plan names.

Each finding is marked "ran" or "read".

## High

### 1. Perry uses `run.call`, and Agency has no equivalent (ran)

The plan says no product code uses the removed methods and names Perry. That was true when it was written. Perry's `src/agent/stopsWithRun.ts` landed about four hours later, in `9374414c`:

```ts
export function stopsWithRun(launch: unknown, ...args: unknown[]): Promise<unknown> {
  const run = agency.current();
  run.stack.abortSignal = run.ctx.getAbortSignal(run.stack);
  return run.call(launch, ...args);
}
```

`packHook.agency` and `providerProgram.agency` both call it. It works around a bug in Agency: cancelling a run does not stop a child process that the run started.

The obvious Agency version is two statements:

```agency
joinSignal()
return launch(code, file, name, cwd)
```

This is not equivalent. When `launch` pauses and the run resumes, `joinSignal()` has already finished, so it is skipped. The resumed run then has no signal. I ran both shapes across one resume:

| Shape | Times the setup ran |
| --- | --- |
| Two Agency statements | 1 |
| One helper that sets up and then calls | 2 |

The bug is still on main. I cancelled a run after 1.5 seconds while its child slept for 4 seconds:

| | Result |
| --- | --- |
| `runFile(...)` on main | The run ignored the cancel and returned the child's result after 4.6 seconds |
| With Perry's workaround | Stopped after 1.5 seconds |
| Main with the fix below | Stopped after 1.5 seconds |

The fix is where `lib/runtime/ipc.ts` passes `abortSignal` to `invokeSubprocess`. The branch's signal does not include the run's own signal:

```ts
abortSignal: AbortSignal.any([abortSignal, ctx.getAbortSignal(stateStack)]),
```

I ran only the program above on this fix, not the test suites.

**Change to the plan:**

- Land the `ipc.ts` fix as its own small PR, in the same release or an earlier one. I found no open issue for the bug.
- Tell Perry to delete `stopsWithRun` when it upgrades. Perry pins `0.61.2`, so nothing breaks before then.
- Name Perry under "Helpers I couldn't search for", which says the five projects were checked.
- Add a second entry to "One case has no equivalent": setup that has to run again each time a run resumes into a call.

### 2. The `withRetry` example asks again after a rejection (ran)

`try work()` turns a rejection into a failure, and the example retries every failure. I answered "no" to a function that asks "pay the bill?":

| Version | Times the person was asked |
| --- | --- |
| The plan's Agency `withRetry` | 5 |
| The guide's TypeScript `withRetry` today | 1 |

For the second row I called `__call`, which is what `run.call` wraps, and limited the loop to five attempts.

This example is going into the guide, and it would teach people to ignore a "no". Checking `rejected` fixes it. I ran this version, and it asks once:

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

**Change to the plan:** use this version, and add a sentence saying why the check is there. `rejected` isn't in the guide pages I searched, so the example has to explain it.

### 3. `throwIfPauseTaken` is kept for a reason that no longer holds (ran)

The first review gave a program with an `onThreadEnd` callback that ran twice without this check. PR #1772 changed `Runner.thread` so that `onThreadEnd` does not fire while a block is pausing. On main, that program gives the same result with the check on or off: `thread ended` is recorded once.

I also tried a pause inside a `try`, a `catch`, a function with a `finalize`, and a `handle` block. None of them needs the check either.

The check is still needed, because a helper can import `__call` and catch what it throws:

```js
try {
  return await __call(currentRun(), fn, { type: "positional", args: [] });
} catch {
  return "fallback";
}
```

| | What the host sees |
| --- | --- |
| With the check | The run pauses, resumes, and returns `"real"` |
| Without it | The run never pauses, and returns `"fallback"` |

**Change to the plan:**

- Keep the check, and give `__call` as the reason. The `throwIfStopped` row already gives the same reason.
- Drop the new `host-pause` test with a `thread` block and a callback. It passes with the check deleted.
- Rewrite the section in `pause.md` around `__call`, not around the `thread` block. Also remove item 3 of its list, which describes `run.interrupt`.

## Medium

### 4. Several sections describe work that has merged (read)

| Section | What to change |
| --- | --- |
| "Order with PR #1767" and "A fix that lands first" | Both PRs are merged, and #1771, #1761 and #1763 are closed. Rebase the branch, which is still on v0.62.0. |
| "Two places fit no pattern" | #1772 fixed both. A guard trip inside a callback is now thrown, and `threads.ts` passes it on. |
| Files touched, item 9: "the direct import and the interrupt check" | Only the import is needed. The text above it already says so. |
| "What I ran" | The results are from before the merges. |

### 5. The moved handler tests must use the handler's own run (read)

The plan moves five tests and has them call `interruptWithHandlers(run, …)`. The runtime keeps the list of running handlers, and the nesting depth, on the run that each handler receives. A test handler that reuses the outer `run` would not be nested.

"allows wide concurrency where each lineage also nests legitimately" would then pass without testing any nesting. The handler has to take its run from `currentRun()` on its first line, or from its argument.

These tests also use `agency.withHandler` and `agency.withResumableScope`, which commit 2 removes. Import `withPushedHandler` and `withResumableScope` directly in commit 1, so that the tests are written once.

### 6. `host-pause` needs more than "a node" rewritten (ran)

Seven nodes fail once the methods are gone: `twoCalls`, `fallback`, `throwsItsOwn`, `retriesFiveTimes`, `cancelledInCatch`, `raiseInCatch`, and `listOfALoop`. After finding 3, they are the only end-to-end tests of `throwIfPauseTaken`.

Three are enough: `fallback`, `cancelledInCatch`, and `listOfALoop`. They cover a swallowed pause, a cancel that wins over a pause, and a pause outside a step body. I would delete the other four, because this route is undocumented after the change. `raiseInCatch` tests `run.interrupt` itself, so it has nothing left to test.

### 7. Two more methods lose most of their use (part ran, part read)

The plan discusses this for `withCostGuard` only.

- **`agency.withTimeGuard`.** Its trip is seen by a step or a model call, and a helper will have neither. I ran a 20 ms guard around an 80 ms wait on main. The helper returned `finished` and nothing tripped. The guard now helps only a helper that watches the abort signal.
- **`agency.thread.with`.** The guide says to use it "to run an LLM call against an auxiliary thread". After commit 2 it only changes where `agency.thread.user` and similar calls add messages.

I agree with leaving all three in this PR. The guide still has to change, and the plan does not list these edits:

- The `thread.with` example uses `agency.llm`.
- The guards section says that trips from TypeScript guards "are just as resumable" as Agency's. After this change they are not.

## Low

### 8. References the plan doesn't list (read)

- `docs/dev/hosting/statelog.md` line 648 and `docs/dev/runtime/checkpointing.md` line 494 name `agencyInterrupt.ts`.
- `docs/dev/runtime/interrupts.md` has more than a single mention. It says `clearIterationLocals` clears ten prefixes, which becomes nine. It also gives `agency.interrupt` as the reason `stoppable` keeps the statement's id on the path. The id is still needed, because each saved frame records the step path it was called from.
- The same outdated reason is in the comment on `stoppable` in `runner.ts`. The comments in `call.ts`, `pause.ts`, and `state/context.ts` describe a helper that uses `run.call`.
- The v0.63.0 changelog, released today, tells helper authors to rethrow `RunControlSignal` around `run.call`. The new entry should say that this advice is gone along with the method.

### 9. The typecheck does not cover two of the test files (ran)

The plan's list of unit tests is correct. I added the direct import to `threads.ts` and ran the test typecheck, which reported four of the files. It cannot report `mcp.test.ts` or `mcpCallInterrupt.test.ts`, because `tsconfig.tests.json` excludes the tests in `lib/stdlib`. Run those two files. A clean typecheck says nothing about them.

## Effort, impact, and tests

| Task | Effort | Impact | Do it? |
| --- | --- | --- | --- |
| Commit 1 | Small code, medium tests | High: closes #1759 for the documented API | Yes |
| Commit 2 | Small | High: fixes the guard program, which still fails on main | Yes |
| `ipc.ts` fix | Small | High: a cancel reaches child processes, and Perry can upgrade | Yes, first |
| Guide rewrite | Medium | High: more than half of a long page goes | Yes |
| `thread` and callback pause test | Small | None | No |

The change adds no new concept, and CI should get slightly faster. It deletes 14 programs in `ts-helpers` and `resumable-scope`, plus others, and adds only a few tests.

## What I confirmed

| Claim | Result |
| --- | --- |
| The headline program loses the interrupt | Still true on main. `withResumableScope` loses it when the helper uses the result, and is correct when the helper returns it. |
| The `deleteOldFiles` example | Works. It asks once per file. |
| Skipping a rejected file with `try` | Works. Rejecting "b" removed "a" and "c". |
| `__call` asks and `fn.invoke` loses the interrupt | True on main. |
| Commit 1 typechecks | Yes, including the test files that the typecheck covers. |
| `threads.ts` is the only product file that commit 2 breaks | Yes. |
| Unit tests in `lib/runtime` and `lib/stdlib`, both commits applied | Every failure is in a file the plan lists, apart from one timeout in `store.integration.test.ts`. That file passed when I ran it alone. |
| `tests/agency` folders `interrupts`, `handlers`, `fork/handlers`, `ts-helpers`, `guards` | Only programs that the plan lists failed. |
| `agency-js` programs `agent-repl`, `host-pause-in-repl`, `resumed-arguments` | Pass. The REPL still works on the internal scope. |
| `leftover-frame` | Exactly the nine nodes in the plan fail. |
| claude-code-agent, camera-agent, pixel-pool, and bmo | Do not use the removed methods. |

## What I did not check

- The raw-rejection branch in `prompt.ts`. #1767 and #1772 did not change it, so I relied on the first review.
- `throwIfPauseTaken` in every kind of program. I tried five with no helper in them.
- The `ipc.ts` fix against the subprocess, guard, and `race` tests.
- The full Agency and `agency-js` suites, and `make -j siblings`.
- Whether each deleted program is covered elsewhere. The first review checked most of those rows.
