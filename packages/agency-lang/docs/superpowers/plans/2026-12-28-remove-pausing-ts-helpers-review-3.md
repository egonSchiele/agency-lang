# Third review: remove the TypeScript helpers that can pause

Plan: `2026-12-28-remove-pausing-ts-helpers.md`, with the section added on 2026-12-29. Checked against `origin/main` at `4d12728f5`. The main checkout is three commits behind that, so I read the files with git. Line numbers are from `4d12728f5`, relative to `packages/agency-lang`.

## Verdict
**Ready to build after two changes.** The plan drops the only tests of one safety check, and one test program is in the wrong commit. No product code on main uses the removed methods in a way the plan misses.

"Ran" means I ran a small program on the v0.63.0 build. Since that build, main has changed only `ipc.ts` in `lib/` and `policy.agency` in `stdlib/`. I ran no test suite.

## Must fix
### 1. The check that makes a pause wait loses its only tests (ran)
`Runner.pauseIfRequested` leaves a host's pause for a later statement when a resume would repeat an earlier call (`lib/runtime/runner.ts:490`, `whyPauseCannotResume`). The plan's "Checks that stay" table doesn't list it. Its two end-to-end tests are `twoCalls` and `pauseInHelperLoop` in `host-pause`, and the plan deletes both. No test in `runner.test.ts` covers it. `calledFrom.test.ts:184-223` tests the function that answers the question, not the pause.

Agency code reaches this check without a helper, because the right side of `??=` keeps two calls in one step. Add this node to `host-pause`. It uses the `saveThenPause` and `rejectSecret` that stay:

```agency
def draftAfterSecret(): string {
  const tried = try saveThenPause("secret", "draft")
  return "draft"
}

node pauseInSharedStep(): string {
  let saved: string | null = null
  handle {
    saved ??= saveThenPause(draftAfterSecret(), "draft")
    record("after the save")
  } with rejectSecret
  return "done"
}
```

Today it records `asked secret`, `asked draft`, `wrote draft`, `resumed`, `after the save`. With the check at line 490 removed, the pause lands inside "draft", the resume fails, and the approved draft is never written.

**Change to the plan:** add the check to the table, and add this node.

### 2. `resumable-scope-resume` has to go in commit 1 (read)
The plan deletes it in commit 2. Its helper calls `agency.interrupt` (`tests/agency/ts-helpers/resumable-scope-resume/helper.js:25`), which commit 1 removes, so the program would fail between the commits. The typecheck won't show it, because it doesn't cover `tests/`.

## Should fix
### 3. What replaces `pauseInHelperSteps` (ran)
The plan's last section is right about which nodes go and which stay. `pauseInLastRound`, `lastRoundNoPause` and `whileInTool` use no helper. `whileInTool` covers a second interrupt in a tool, not a host's pause.

`pauseInLastRound` still covers the main property: a draft's approval is not used for "secret", which comes after it. The opposite order, where "secret" is rejected before the pause, loses its cover. This node restores it:

```agency
node pauseAfterRejection(): string {
  handle {
    for (what in ["secret", "draft"]) { const saved = try saveThenPause(what, "draft") }
    record("after the loop")
  } with rejectSecret
  return "done"
}
```

It records `asked secret`, `asked draft`, `resumed`, `wrote draft`, `after the loop`.

### 4. The moved `confirm` nodes need `catch false` for a stronger reason (ran)
The plan gives the coming compile rule as the reason. The nodes would also be wrong today. When `confirm` is an Agency function, a rejection comes back as a failure, and a failure counts as true. `if (ready && confirm("delete?"))` ran its body after the handler rejected it (#1764, still open).

`if (ready && (confirm("delete?") catch false))` gave the right result: both questions heard, only "read" logged. I would not use `== true` here. Also, two of the three nodes use `confirm`. `plainCallFirst` uses `ask() == "yes"` and can move unchanged.

### 5. `handlerCalls` can be written in Agency, so drop "or a unit test" (ran)
Copy `extendedAfterAnswer` in `host-pause`, with two changes: the guard's block calls `ask(...)`, and the handler calls a function before it approves more time. On the resume the handler ran, its call worked, and the waiting `ask` still got its answer.

### 6. Fold the last section into the plan (read)
The body and the last section disagree, and an implementer may follow the body. The `host-pause` row says seven nodes use a removed method, and there are nine. "Risks" and the Perry paragraph still treat the child process fix as pending, but it is in the changelog under "Unreleased".

## Notes
- **Commit 2: the facts have not changed.** I ran the guard program from the top of the plan. The interrupt is still lost: the guard reports success, and its value is `helper got: [{"type":"interrupt","effect":"std::guard"…`. `agency.llm` returns what `runPrompt` gives it, with no check (`lib/runtime/agencyLlm.ts:124`). I did not run the resumable scope case. `threads.ts:224` is still the only product file that uses any of the three through `agency.*`.
- **The three `host-pause` rewrites work (ran).** With `__call(currentRun(), fn, …)`, `fallback` and `listOfALoop` pause, resume and get the real value, and `cancelledInCatch` ends as cancelled.
- **Comments the plan doesn't list:** `lib/runtime/prompt.ts:146`, `163`, `324` and `790`; `lib/runtime/agencyLlm.ts:2`, `44`, `52` and `79`; `lib/runtime/runner.test.ts:1946`; and `docs/dev/runtime/interrupts.md:380`. `TODO.md:39` suggests `agency.llm` for the memory layer. The `evals/` files that name `agencyInterrupt.ts` are fixed samples, so leave them.
- **Three doc edits are unnecessary.** `hoist-calls.md:210`, `decision-models.md:346` and `checkpoint-code-fingerprints.md:51` name the internal `withResumableScope`, which stays.
- **The option types.** `agencyLlm.ts` and `resumableScope.ts` still use `LlmOpts`, `ResumableScope` and `ResumableScopeOpts`. Remove only their exports from `agency.ts` and `portable.ts`.

## The checks that stay
Every check in the table is still on main, and each reason still holds.

| Check | Where | Test that stays |
| --- | --- | --- |
| `throwIfPauseTaken` | `pause.ts:80`, called from `runner.ts` | `runner.test.ts:1586`, and the three rewritten nodes |
| Raw rejection branch | `prompt.ts:1011` | None today. The plan adds one. |
| `throwIfStopped` | `call.ts:22` | `call.test.ts:255` |
| End of `stoppable` | `runner.ts:207` | `runner.test.ts:1931` |
| `catch` in `runInChild` | `runner.ts:245` | None after the deletions. The plan adds one. |
| A pause waits for a later statement | `runner.ts:490`, **not in the plan** | None. See finding 1. |

**Handler safety.** With findings 1, 3, 4 and 5 done, I found no lost coverage of handler safety. The five tests in `agencyInterrupt.test.ts:295-519` must move before that file is deleted, as the plan says. The four approve and reject programs, `handle-interrupt-after-await` and `serve-helper-interrupt-after-await` were checked in the first review, and nothing on main has changed that.

## Size and order
One PR with two commits works. I estimate about 110 files, with 3,000 lines deleted and 600 to 700 added. About half the files are whole test programs being deleted. The code change in `lib/` is small. The guide takes the most care.

Cheapest order:

1. Merge main and build once.
2. Add the new and rewritten tests: `interruptWithHandlers.test.ts` with direct imports, the Agency nodes above, and the `reject()` tool. They all pass before anything is removed, which shows that they test today's behavior.
3. Commit 1: delete the old test programs, then remove `agencyInterrupt.ts` with its uses in `agency.ts`, `portable.ts`, `interrupts.ts`, `calledFrom.ts` and `runner.ts` in one edit. Typecheck once.
4. Commit 2: change the imports in `threads.ts` and the six unit test files first, then take the three methods off `agency`. The typecheck passes at both points. Run `mcp.test.ts` and `mcpCallInterrupt.test.ts` by hand.
5. Write the guide, docs and comments last, and rebuild once before running the listed test programs.
