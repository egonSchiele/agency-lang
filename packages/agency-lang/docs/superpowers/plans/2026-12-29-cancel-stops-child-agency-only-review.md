# Review: Stop a child when its parent run is cancelled

The one-line fix is correct and in the right place. It covers first runs and resumes. The test needs one design change first, because one natural way to write it passes on main without the fix.

I read the code at a7816f2c5 and ran no tests. Paths are relative to `packages/agency-lang`.

## Findings

### 1. Must fix: a marker written after the child's sleep can be missing on main too

The plan has a surviving child write a marker file. If the child sleeps and then calls `write()` or `bash()`, that call raises an interrupt, and the child asks the parent for an answer. The parent's run is cancelled by then. The parent's handler chain checks for a cancel before each handler and throws (`lib/runtime/interrupts.ts:417`). `handleChildInterrupt` turns the throw into a rejection (`lib/runtime/ipc.ts:934-938`). So the child survives, the write is refused, and the marker is missing on main as well.

Get the approval before the cancel. Put the whole wait in one shell command:

```
bash("echo $PPID > ready; sleep 3; echo done > marker")
```

- `ready` tells the test that the child is running, on the leg under test.
- `$PPID` should be the child's process id. Confirm that before relying on it. `process.kill(pid, 0)` then checks the child's exit directly.
- `marker` appears on main, because nothing is asked after the cancel.

`tests/agency/subprocess/limit-stops-child-command.agency` already uses a pid file this way.

### 2. Must fix: the test process has to outlive the child's sleep

A child exits when its parent process goes away (`lib/runtime/subprocess-bootstrap.ts:46`). If `test.js` ends soon after the cancel, its own exit kills the child and the marker is missing for the wrong reason. After the cancel, wait until the pid is gone, up to a limit. Then wait until the sleep would have ended, and check that the marker is missing.

Also assert that the node call rejects. The background plan's experiment shows that on main it returns the child's result, so this is a second check that fails there.

### 3. Should fix: the resume case must pass a new signal

A resume builds a new run context with its own controller (`lib/runtime/interrupts.ts:1216`, `lib/runtime/state/context.ts:721`). It does not remember the first call's signal. The test must call `respondToInterrupts(interrupts, responses, { abortSignal })` and abort that controller. Aborting the first leg's controller does nothing, and the test would then fail even with the fix. Put the shell command after the child's interrupt, so only the resumed child can write `ready`.

### 4. Should fix: the lost-race test the plan wants to rerun may not exist

I searched `tests/` and the runtime unit tests for a `race` with a `run()` child in an arm and found none. `runBatch.test.ts:573` checks only that a loser's signal fires. Name the existing test if there is one. Otherwise add a third case to the new test: an arm that wins at once against an arm running the same child. It should pass on main and with the fix.

Root budgets are covered: `lib/cli/budgetRun.spawn.test.ts:322` and `:335`. Name that file in the plan.

### 5. Should fix: test a cancel inside an ordinary guard whose time is already spent

When the child is stopped, the guard is charged the child's time and its clock restarts (`lib/runtime/runBatch.ts:722`). `subprocess-ipc.md:323` says that for a root budget this can raise the guard's trip before the run ends. The cancel now takes the same path. From reading `outermostAbort` (`lib/runtime/state/stateStack.ts:1056`), I expect the cancel to win, but I have not run it. Add a case with `guard(time: 100ms)` around `run()`, cancelled after `ready`. It should end as a cancel, with no `std::guard` question.

### 6. Note: a cancel loses its cause, and this does not affect Esc

`stopOnAbort` rejects with a bare `new AgencyCancelledError()` (`lib/runtime/ipc.ts:1380`), whose cause is `userKill`. Esc sends `userInterrupt` (`lib/stdlib/cli.ts:1585`), so that is lost. Nothing today treats the two differently:

- The REPL prints "cancelled" for any abort error, and resets the controller itself (`cli.ts:1599`, `:1621`).
- Thread repair treats both the same (`lib/runtime/threadRepair.ts:24`).
- The other places that read the cause look for `guardTrip`.

The visible loss is text. `cancel("my reason")` from `onAgentStart` during a child ends as "Execution aborted (userKill)", without the reason. Leave this alone here. Copying every cause would also copy a `guardTrip`, which the comment on `stopOnAbort` and its unit test (`ipc.test.ts:414`) rule out.

### 7. Note: two small side effects to know about

- The run's controller also aborts when a run is cleaned up (`context.ts:928`). A child still running then will now be stopped. Normal code waits for its children, so this only affects a TypeScript helper that starts `_run` and does not wait for it.
- If a cancel and a root budget have both fired before the child starts, the budget is reported (`ipc.ts:1378`). The window is only the setup before the fork. The plan is right not to test a tie.

### 8. Note: the doc already claims this works

`subprocess-ipc.md:319` and `:327` say `stopOnAbort` listens to "the run's own signal". Correct those lines instead of adding a new section, and say which two signals are joined.

## Answers to the five questions

1. **First run and resume: yes.** `_runFor` is the only caller of `invokeSubprocess`, and `lib/runtime/ipc.ts:1410` is the only place `run()` forks. On a resume, the parent replays to the same `run()` call. The paused branch has no stored result, so `runBatch` calls `invoke` again (`runBatch.ts:675`, `:384-400`). `invokeSubprocess` finds the saved payload and forks a new child (`ipc.ts:1507`). `ctx` there is the resumed run's context, so `ctx.getAbortSignal()` is the right signal. A cancel before the fork finishes is caught by the `signal.aborted` check (`ipc.ts:1382`).
2. **Guards, budgets and races: unchanged.** The run's controller is aborted only by `cancel` and `cleanup`. An ordinary guard aborts its own controller. The parent's guards are paused during the batch (`runBatch.ts:653`), and the signal passed to `invoke` is captured before the branch's copies are armed (`runBatch.ts:375-384`). Budgets keep their separate list and their overrun. The first signal to fire settles the session, and later ones are ignored (`ipc.ts:698`). Finding 5 is the one case to confirm.
3. **Cause:** lost, with no effect on Esc. See finding 6.
4. **A better place: no.** Adding the run's signal in `composeBranchAbortSignal` would change every fork, race and tool call. `Runner.shouldSkip` halts silently when a branch's signal aborts (`runner.ts:407`), so cancelled branches could stop without an error. `ctx.getAbortSignal(childStack)`, which `remoteRun.ts:359` uses, would let ordinary guards stop the child. The planned comment at the call site is worth keeping.
5. **The test:** it can fail for the right reason and observe the exit independently, once findings 1 to 3 are applied.
