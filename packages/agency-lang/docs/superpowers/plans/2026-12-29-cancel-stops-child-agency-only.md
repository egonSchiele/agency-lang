# Stop a child when its parent run is cancelled

A child started by `run`, `runFile` or `runFunction` can outlive cancellation. Give the existing child session the run cancellation signal as well as the signal it gets from its branch.

## Steps

- Small, high impact: add two cases to one agency-js test. Cancel once on initial execution and once after an actual interrupt, answer and resume. Wait for a child-ready notification on the leg under test before cancelling. Check cancellation and independently observe child exit or a disposable file marker that a surviving child would write. Include a normal completion control. A closed IPC channel, missing stdout or a quick parent return proves nothing about child exit. Bound waits, clean up safely and demonstrate failure on main first.
- Small, high impact: in lib/runtime/ipc.ts at the _runFor call to invokeSubprocess, pass `AbortSignal.any([abortSignal, ctx.getAbortSignal()])`. Keep stopOnAbort, teardown and rootBudgetWatches unchanged.
- Small, high impact: rerun tests/agency/subprocess/guard-around-run.agency, lost-race and root budget coverage, plus session settlement tests. Check cancellation before and after normal exit without timing a tie. Reuse existing tests when they prove those behaviors. Save all test output. Document signal ownership in docs/dev/runtime/subprocess-ipc.md and note user-visible cancellation in CHANGELOG.md.

## Decisions and risks

At a7816f2c5, context.ts:getAbortSignal() without a stack returns the run controller alone. runBatch.ts captures the callback signal before arming inherited guard clones. Keep that exact signal for branch cancellation; do not use the armed child stack. An ordinary guard may grant more time, so killing the child on that guard would be irreversible. Root budget overruns must keep their own diagnostic. Check inherited parent signals in the guard test. No new listeners, global signal changes, Perry migration, API removal or release.

## Files, largest first

New focused tests/agency-js case, docs/dev/runtime/subprocess-ipc.md, lib/runtime/ipc.ts and CHANGELOG.md.

## Added after the architecture and anti-pattern checks

- `ctx.getAbortSignal(stack)` is the usual way to join the run's signal with a branch's. It is not used here on purpose: the stack's signal includes ordinary time guards, which must not stop a child. Say so in a comment at the call site, so the next reader does not "fix" it.
- Keep the child's sleep in the new test short (a few seconds at most) and name the wait limits as constants. The test adds one fixture folder and should add well under ten seconds to CI.
- The marker file goes in a temp folder the test makes and removes. Nothing is written outside it.

## Changes from the plan review (2026-12-29-cancel-stops-child-agency-only-review.md)

The review confirms the one-line fix and its place. These change the test and the doc step.

- The child's whole wait is one shell command, approved before the cancel: `bash("echo $PPID > ready; sleep 3; echo done > marker")`, with the files in the test's temp folder. A separate `write()` after the sleep would be refused once the run is cancelled, so its marker would be missing on main too and the test would prove nothing. Confirm `$PPID` is the child's process id before relying on it; `tests/agency/subprocess/limit-stops-child-command.agency` uses a pid file the same way.
- After the cancel the test waits for the pid to be gone (with a limit), then waits until the sleep would have ended, then checks the marker is missing. The test process must outlive the sleep: its own exit also kills the child. Also assert the node call rejects as cancelled.
- The resume case passes a new `abortSignal` to `respondToInterrupts` and aborts that one. The shell command comes after the child's interrupt, so only the resumed child can write `ready`.
- Two more cases in the same fixture: an arm that wins a race at once against an arm running the child (passes on main and with the fix), and a cancel inside `guard(time: 100ms)` around `run()`, cancelled after `ready`, which must end as a cancel with no `std::guard` question. If the guard case does not end as a cancel, stop and report.
- Root budget coverage to rerun is `lib/cli/budgetRun.spawn.test.ts`.
- `subprocess-ipc.md` lines near 319 and 327 already claim `stopOnAbort` listens to the run's own signal. Correct those lines to name the two signals that are joined; do not add a new section.
- Out of scope, left as is: a cancel's cause and reason are lost in `stopOnAbort`, which settles with a bare `AgencyCancelledError`. Nothing reads the difference today.
