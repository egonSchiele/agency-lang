# Architecture review: a stopped child takes its shell commands with it

Reviewed: `2026-12-22-kill-child-commands.md`, with the architecture-review checklist.

## What the plan touches

How a parent stops a `run()` child, in `lib/runtime/ipc.ts` and `lib/runtime/subprocess-bootstrap.ts`. It does not touch the TypeScript builder, `lib/runtime/prompt.ts`, interrupt code or the checkpoint format. What the caller of `run()` sees does not change: the same failure, the same reason, at the same moment.

## The design is the right size

One new message on a channel that exists, handled by an exit path that exists, with today's `SIGKILL` as the bound. It reuses the child's own exit hook to kill its command groups, so the parent never kills a process group by a number it was told. A responsive child answered in 24 to 36 ms in the prototype.

## Decisions on the open questions

1. **The eval runner's own `SIGKILL`** (`lib/eval/run/subprocess.ts:211`): include it. It is the same bug one file away, and it is the case that matters most in practice: an eval test that times out while its agent is running `pytest` leaves `pytest` running. Use the same stop function, and add or extend one test there.
2. **The unresponsive child** (code holding the event loop for over two seconds while a command runs): leave it unfixed. Both designs that close it let the parent kill a group it did not start, which is a worse property than the gap. No follow-up issue.
3. **Uploading pending logs on shutdown:** no. A child must not outlive its limit to upload.
4. **`TERM_GRACE_MS`:** reuse the constant only if `lib/runtime` already imports from `lib/host/node` somewhere. If it does not, do not add the first such import; give the stop function its own named constant with a comment that it matches the grace a stopped command gets.
5. **The exit hook:** `defaultHost().system.onExit`, as the coding standard says.

## Findings

### 1. The wait should not hold the parent open

The plan measures a parent that ends two seconds later when a child cannot answer, because the fallback timer keeps the event loop alive. The plan also adds an exit hook that kills any child still in the wait. With that hook in place the timer can be unref'd, so a parent with nothing else to do exits at once and the hook does the kill. Do that, and test it with the fake child.

### 2. The red test leaves a two-hour sleep behind if it fails

The end-to-end test starts `sleep 7341.5` and kills it at the end only when the check finds it alive. Make sure the cleanup also runs when the test fails or throws part-way, and that it can only ever signal a pid whose command line is exactly that sleep. Use a shorter sleep if nothing depends on the length: a few minutes is long enough to outlive the test and short enough to clean itself up.

### 3. One more check on what the caller sees

The child now exits with code 1 through `exitProcessNow` where before it died by signal. Show that no parent code path reads the child's exit code or signal after it has settled the run, for example to report "child crashed" or to count a crash, and that the telemetry and cost already received are unchanged.

## Tests and size

Two test files and three changed assertions, about 355 lines outside the plan. That is in proportion. No assertion depends on a tight timing window; the end-to-end check polls for up to ten seconds.

## Process note

The plan was prototyped and its claims were run, and the change is small and outside the files that need the most care. So there is no separate plan review by a second agent this time. The second agent reviews the pull request by running it.
