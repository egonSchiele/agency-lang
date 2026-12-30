# Review: remove the TypeScript helpers that can pause

Plan: `2026-12-28-remove-pausing-ts-helpers.md`.

## Verdict

**Change the plan before building.** Removing the public methods is right, and commit 2 belongs with commit 1. But the list called "the checks that only helpers need" is wrong in two places. Programs with no TypeScript helper in them reach both:

- `throwIfPauseTaken` stops an Agency `onThreadEnd` callback from running while a host's pause is on its way out. Without it the callback runs twice.
- The raw-rejection branch in `prompt.ts` handles an Agency tool that returns `reject("...")`. Without it the model isn't told about the rejection, and the tool runs again.

The plan's change to `threads.ts` also leaves a bug in which **a handler is skipped**. That bug is on main today.

The rest of the plan held up. The table at the end lists what I confirmed.

Each finding is marked "ran" or "read". "Main" is `c27674d73`. "#1767" is `51e7e41c5`, which I built in a throwaway worktree.

## High

### 1. `throwIfPauseTaken` has to stay (ran, on #1767)

The plan says "nothing else depends on them" and "Nothing can reach it after this change, so no program could test it." This program reaches it:

```agency
callback("onThreadEnd") as data {
  record("thread ended")
}

node pauseInThread() {
  thread {
    slowWork()
  }
  return "end"
}
```

The host asks for a pause while `slowWork()` runs. Then it resumes the run.

| | Recorded when the run pauses | Recorded at the end |
| --- | --- | --- |
| #1767 as it is | nothing | `thread ended` once |
| `throwIfPauseTaken` made to do nothing | `thread ended` | `thread ended` twice |

`Runner.thread` fires `onThreadEnd` in a `finally`, so the callback runs while the pause is being thrown. The check in `beforeStep` is what stops the callback's first step. Real callbacks save a transcript or call a model, so running twice matters.

The plan's evidence is true but doesn't cover this. A pause doesn't land inside a fork arm or a tool call, but this pause lands in a plain `thread` block. No existing test has this shape, which is why the plan's test run passed.

**Change to the plan:**

- Keep `throwIfPauseTaken` and `ctx.pauseTaken`, and keep the four unit tests under "a pause that has been taken".
- Remove the key decision "Delete `throwIfPauseTaken`".
- Add `pauseInThread` to `agency-js/host-pause`.
- Rewrite the section in `pause.md` to give this reason instead of deleting it.

### 2. The raw-rejection branch in `prompt.ts` has to stay (ran, on #1767)

The plan calls it "the branch for a raw rejection returned by a TypeScript tool" and lists "has no other caller" as only read. An Agency tool reaches it, because `reject()` can be called anywhere:

```agency
def deleteFile(): any {
  """
  Deletes the file.
  """
  return reject("the file is protected")
}

node main() {
  return llm("delete it", tools: [deleteFile])
}
```

I used a model client that repeats the same tool call six times.

| | What the model reads | Times the tool ran |
| --- | --- | --- |
| With the branch | "Tool call rejected: the file is protected. Do not call this tool with the same arguments again…" | 1 |
| Without it | `{"type":"reject","value":"the file is protected"}` | 5 |

A tool that returns `reject()` from a plain TypeScript function, with no removed method involved, gives the same two results.

**Change to the plan:** keep the branch, and correct its comment if it names only TypeScript tools. Add the program above as a test. The `agency-js/tool-rejection` programs I read reject an interrupt, which takes the branch above this one.

### 3. The change to `threads.ts` leaves a handler skipped (ran, on main and on #1767)

Commit 2 makes `threads.ts` "treat an interrupt as a failed summary". That discards the interrupt but not the record that the question is open. `raiseOneTrip` in `guardTripInterrupt.ts` stores the interrupt's id on the stack. The next time the run checks the guard, it finds the id, raises the same interrupt again, and **doesn't ask the handlers**.

I ran a program with a `thread(summarize: true)` block and a second `llm()` call after it. Each call costs $0.01 and the limit is $0.015, so the summary goes over. The handler passes during the first phase and rejects during the second:

```agency
handle {
  result = guard(cost: $0.015) {
    return work()
  }
} with (request) {
  if (phase == "publishing") {
    return reject()
  }
  return pass()
}
```

| | What happens on main |
| --- | --- |
| `summarize: false` | The handler is asked while publishing and rejects. The guard fails. |
| `summarize: true` | The handler is asked once, while writing. While publishing it is never asked. The person is asked instead, approves, and the run succeeds. |

An Agency `callback("onThreadEnd")` that calls `llm()` does the same, so `threads.ts` isn't the only way in. Checking for an interrupt in `threads.ts` fixes neither case.

`raiseOneTrip` already has the right behaviour for code that can't pause. When a handler is running, it refuses the trip and deletes the stored id. A callback can't pause either, but the check doesn't include callbacks. I tried this one-line change:

```ts
const inHandler = stack.executingHandlerEntries.length > 0 || run.activeCallbacks.length > 0;
```

With it, both programs ask the handler again while publishing, and the guard fails as it should. I ran only these two programs on it, not the test suites.

**Change to the plan:** fix this in `guardTripInterrupt.ts`, and rename `inHandler` to say what it now means, such as `cannotPause`. The trip then reaches `threads.ts` as an error, not as an interrupt, so check that its existing failure path logs it. Test both programs. This is a bug on main, so it could also be its own small PR that lands first. I'd do that, because it doesn't depend on anything here.

## Medium

### 4. Commit 2 can't be dropped "without changing commit 1" (part ran, part read)

If `agency.llm` and `agency.withResumableScope` stay, a helper can still lose or catch an interrupt or a pause. Commit 1 would then have deleted `throwIfStopped` and the check in `stoppable` while helpers still need them.

**Is commit 2 justified?** Yes. There is a smaller fix for the bug in the headline program, so the plan should name it and say why it isn't enough.

| | Remove the three (commit 2) | Make `agency.llm` stop the helper |
| --- | --- | --- |
| Change | As planned | `agencyLlm.ts` passes the result of `runPrompt` to `stopOnInterrupts`, which #1767 adds to `call.ts`. The public scope needs the same. |
| Effort | Small in code, medium in tests and guide | Small: about five lines for `llm`, and a few more for the scope |
| Impact | High. No public helper can pause. | Medium. The headline bug is gone. |
| What remains | Nothing for helpers to get wrong through `agency.*` | A resume runs the helper again from its first line. `throwIfStopped` and the `stoppable` check must stay. |

I ran the smaller fix for `agency.llm` on #1767. The person is asked, approving returns `helper got: "hi0"`, and rejecting gives the guard's failure. I didn't try it for the scope.

The smaller fix still breaks the rule "code which can pause is written in Agency", so I recommend commit 2.

**Change to the plan:** say that the two commits go together. If the owner drops commit 2, the fallback is the smaller fix with the two checks kept, not "the bug above stays".

### 5. Removing `throwIfStopped` makes a kept route worse (ran, on #1767)

The plan keeps `__call` importable and says that after #1767 "The person is asked". Commit 1 then deletes the check that makes this safe when the helper catches errors:

```ts
try {
  await __call(run, askPermission, { type: "positional", args: [] });
} catch {}
return __call(run, sendMail, { type: "positional", args: [] });
```

| | Before the person answers | At the end |
| --- | --- | --- |
| #1767 as it is | nothing sent | mail sent once |
| Without `throwIfStopped` | **mail already sent** | mail sent twice |

I found no way for the standard library or compiled Agency code to reach this check, because their `catch` blocks rethrow the stop. So deleting it is consistent with "these names belong to compiled code". But the cost is mail sent before permission is given, and the check is one `if`.

**Change to the plan:** either keep `throwIfStopped`, or list this result under "Risks" and in the `__call` table so the owner chooses it. I'd keep it. It applies to every caller of `__call`, so it is not a special case for helpers.

### 6. The headline program doesn't reproduce as written (ran, on main)

The bug is real. With a model client that charges $0.05, nobody was asked, and the guard reported success with the interrupt inside its value.

But with `AGENCY_USE_TEST_LLM_PROVIDER=1` a call costs $0.000002, so a $0.01 guard never trips and the program prints `helper got: "hi0"`. Lowering the limit to `$0.000001` reproduces the bug with the test provider. The plan doesn't say how its call came to cost $0.05.

Also, `agency.withResumableScope` is **correct** when the helper returns the scope's result unchanged, as the guide shows. It loses the interrupt when the helper uses the result, for example `helper got: ${reply}`. This happens under a cost guard as well as a time guard.

**Change to the plan:** use the `$0.000001` limit, or say which client was used. Describe the scope's bug as "when the helper uses the scope's result".

### 7. The three-pattern table is missing files (read)

The files in the table are in the right rows. These also call Agency functions or raise interrupts, and aren't listed:

| File | What it does with an interrupt |
| --- | --- |
| `runtime/createdTool.ts`, `runtime/revivers/functionRefReviver.ts` | Returns it unchanged. First pattern. |
| `runtime/hiddenTools.ts` | Throws an error. |
| `runtime/validateChain.ts` | Turns it into a failure. |
| `runtime/hooks.ts` (`invokeCallback`) | **Ignores it.** It relies on the type checker refusing interrupts in callbacks. |
| `runtime/branchCall.ts`, `runtime/prompt.ts`, `runtime/node.ts`, `runtime/guardTripInterrupt.ts` | The runtime's own handling. |

`hooks.ts` matters most, because it fits none of the three patterns and finding 3 comes through it. `cli.ts` and `agentReplSession.ts` also use `callForOutcome`, which the rule above the table doesn't mention.

**Change to the plan:** say that the table covers `lib/stdlib` and `learnedFunction.ts`, or add the rows. Name `callForOutcome` in the rule.

### 8. One check for a skipped call loses all its tests (read)

`Runner.runInChild` has a `catch` that calls `refuseSkippedCall` when a step stops on an interrupt. Its comment says it is for "A helper that raises an interrupt of its own". The programs that reach it are `helperAsksInstead` and `handlerChangesItsMind`, and both are deleted. The plan doesn't mention this block. After #1767 `__call` throws the same signal, so I would not assume it is dead.

`handlerCalls` is also deleted. It is the only program I found in which a **handler** calls Agency functions on a resume while an earlier call is still waiting. `callbackCalls` stays and covers callbacks, not handlers.

**Change to the plan:** keep the `catch` and reword its comment. Extend the planned `Runner` test to cover it. Add a test for the handler case, written in Agency if that shape can be reached and as a unit test if not.

## Low

### 9. The rule "No method on `agency.*` can pause" is worded too strongly (read)

`agency.withLock`, `withCostGuard`, `withTimeGuard`, and `thread.with` each run a function that the helper passes in, and that function could use `__call`. `agency.restore()` also ends the run's current path by throwing. "No method on `agency.*` raises an interrupt" is accurate.

The planned test that lists the keys of `agency` catches a new name. It doesn't catch an existing method that starts to pause, so the plan should claim only the first.

### 10. `withCostGuard` loses most of its purpose (read)

The guide says its guards "are charged automatically by every `agency.llm`". After commit 2, only `addCost` and `addTokens` charge a cost guard inside a helper. The section's example uses `agency.llm` and a scope, so it needs a new one, and so does the `agency.thread.with` example. The plan lists neither under the guide's changes.

Ask the owner whether `agency.withCostGuard` should stay. I found no use of it in the five projects.

### 11. `fn.invoke` is an exemption, and the plan should call it one (read)

The plan leaves `fn.invoke(currentRun(), …)` returning the interrupt as a value. This is the #1759 bug by another route, so "This closes #1759" is true only for the documented API. I agree with adding no runtime check, because the runtime calls `invoke` itself. Say in the #1759 closing comment that this route remains.

### 12. Leftovers the plan doesn't list (read)

- `runner.ts` line 1120 clears saved values named `__interrupt_<path>`. Only `agency.interrupt` wrote those, so the line and its comment go.
- Comments in `runner.ts` (lines 243 and 647) describe `agency.interrupt`.
- `docs/dev/runtime/config.md` line 249 mentions `agency.llm()`. `docs/dev/runtime/checkpoint-code-fingerprints.md` and `docs/dev/llm/decision-models.md` mention `withResumableScope`.
- The nodes that stay in `leftover-frame` need new fixtures, because `inArgument` contains the error text that the plan rewords.

### 13. Keep one end-to-end test of a scope that resumes (read)

Commit 2 deletes all four scope programs and `resumable-scope-resume`. `resumableScope.test.ts` covers steps, halting, and nesting, but it copies the saved state by hand and never goes through a real checkpoint. The REPL, `updateStore`, and `walkMarkdown` still depend on scopes. Name the program that pauses inside one of them and resumes, or add one.

## The test table

I opened the program and its replacement for these rows.

| Row | Is it covered? |
| --- | --- |
| The four approve and reject programs | Yes, by `handle-approve`, `handle-approve-value`, and `handle-reject`. |
| `interrupt-resume-idempotency` | Yes, but the plan's reason is too weak. It checks that a handler isn't asked again after a resume. `handleBlock` in #1767's `loops-and-blocks` covers that: its handler passes the question on and is heard once. Name it in the plan. |
| `handle-interrupt-after-await` | Yes. One of its nodes checks that a handler doesn't hear its own raise, which "It tests `run.interrupt`" hides. `handler-raises-outer-approves` checks the same and counts the handler's runs. |
| `interrupt-every-round-in-loop` | Yes. |
| `serve-helper-interrupt-after-await` | Yes. `serve-policy` covers approve, reject, passing on, and the resume. |
| `ts-raise-in-arm-rejected` | Rewriting it is right. Keep the 300 ms and 100 ms delays, because the test only works while both arms are live. |
| `leftover-frame` | Not fully. See finding 8. |
| Scope programs | Not fully. See finding 13. |

Moving the five "raising inside a handler" tests is right. They include the two on many raises at once, which protect the limit on handler recursion.

## What I confirmed

| Claim | Result |
| --- | --- |
| A host's pause never lands inside a fork arm or a tool call | True in what I ran on main: `fork` with one and two arms, `race`, `parallel`, a tool call, and a `handoff` tool. Each paused after the whole construct. The conclusion drawn from it is wrong (finding 1). |
| The last check in `Runner.stoppable` can go | I found nothing that needs it. With it removed, an `interrupt` in an `if`, `while`, `for`, and `match` gave the same results. |
| `CallCounter.raised`, `earlierCallThenRaiseMessage`, and `stepRunsAgain` can go | True (read). Only `agencyInterrupt.ts` sets or triggers them. |
| The three ways to work after an `await` | All three work (ran, #1767). Taking the thread first also works inside a fork. |
| No other project uses the removed methods | True for perry, bmo, claude-code-agent, camera-agent, and pixel-pool (search). They use `agency.current()`, and claude-code-agent also uses `addCost`, `ctx`, and `stack`, which stay. The sibling packages don't use the methods either. |

## Architecture and anti-patterns

The direction is good. It deletes a second way to do what Agency code already does, and it leaves one rule that is easy to state. Finding 3 is the main design point: the knowledge that code can't pause belongs where the guard asks its question, not in each file that calls a model from a hook.

The main process problem is that three deletions rested on "I found no other caller". For a check that protects handlers, pauses, or rejections, the plan should show a program that reaches it today, and then show that the program can't be written after the change.

## What I did not check

- The full test suites. I ran small programs only.
- The one-line fix in finding 3 against the existing guard and callback tests.
- `throwIfPauseTaken` with other work that runs in a `finally`. One program was enough to keep it.
- An `expected def` whose host function returns `reject()`.
- Interrupts from MCP tools and subprocesses. I read the MCP code and ran neither.
- An `interrupt` in a pipe or in a `thread` block's options, with the `stoppable` check removed.
- The remaining rows of the test table, and the five `host-pause` helper nodes one by one.
- The before and after example and `withRetry`. The plan says it ran them.
