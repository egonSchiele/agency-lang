# A stopped `run()` child stops its shell commands

Issue: #1450.

## The problem and the fix

`run` from `std::agency` runs a program in a child process. When the parent stops that child, it sends `SIGKILL`. A process cannot catch `SIGKILL`, so the child runs no cleanup, and a shell command the child had running stays alive with nothing left to stop it.

The fix: the parent first sends the child a `shutdown` message on the channel the two already share. The child exits through `process.exit`, and its existing exit hook kills the process group of every command it has running. If the child is still alive 2 seconds later, the parent sends `SIGKILL`, as it does today.

## Background

Read these before the code. This plan does not repeat them.

- `docs/dev/runtime/subprocess-ipc.md`: how a parent and a `run()` child talk, and the message protocol.
- "Stopping a command" in `docs/dev/runtime/host.md`: process groups, `trackChild`, and the exit hook.

Three facts from the code that the design rests on:

1. **One function stops a child.** `killChildSafely` (`lib/runtime/ipc.ts:690`) calls `s.child.kill("SIGKILL")`. Every stop goes through it.
2. **The child already kills its commands when it exits by its own code.** The Node host starts each command in its own process group and records it (`trackChild`, `lib/host/node/nodeSubprocess.ts:431`). The first recorded command installs `process.on("exit", killTrackedChildren)` (`lib/host/node/processGroups.ts:118`).
3. **A child whose parent dies already exits that way.** The bootstrap listens for `disconnect` and calls `exitProcessNow(1)` (`lib/runtime/subprocess-bootstrap.ts:44-48`). A grandchild therefore exits when the middle process dies, however the middle process died.

### What I measured

All runs were in this worktree on macOS, on the unchanged build unless marked. The logs are in `/private/tmp/claude-501/s/625452844567/scratchpad/logs/kill-child/`.

The reproduction: a parent calls `run` with `wallClock: 2s` on a child that calls `bash("sleep 7341.5")`.

```
[ipc:parent] 01:54:18.278 send limit_violation limit=wall_clock value=2001 threshold=2000
run failed: reason=limit_exceeded limit=wall_clock
exit=0
--- pgrep after run:
55183 sleep 7341.5
```

`ps` showed the sleep with parent pid 1 and its own process group. I killed that one pid afterwards.

| Case | Unchanged build | Throwaway prototype of this plan |
| --- | --- | --- |
| Child runs the command | sleep left alive | sleep gone, child exited 24 ms after the request with code 1 |
| Grandchild runs the command, parent stops the middle program | sleep gone | sleep gone, middle exited after 36 ms |
| Child runs the command in one `fork` arm and spins in `while (true) {}` in the other | sleep left alive | sleep left alive in one run, child killed with `SIGKILL` 2005 ms after the request |

The prototype is reverted. The third row is the case this plan does not fix. See "The child that cannot answer" below.

## Every place the parent stops a child

All in `lib/runtime/ipc.ts`. Each caller settles the session in the same synchronous step, right after the stop, and reads nothing from the child afterwards. So none of them needs the child dead before it continues.

| Line | Caller | Why |
| --- | --- | --- |
| 734 | `settleWithLimitFailure` | A limit. Its callers: `wall_clock` (1342), `stdout` (808), `ipc_payload` (1280), and `memory` (1313), where the child has already died of the limit. |
| 777 | `childSessionOf(...).abort` | A cost guard tripped on the child's spend (1046), a parent callback threw an abort (1169), or a parent `onAgentStart` callback called `cancel()` (1129). |
| 1403 | `onAbort` in `runSubprocessSession` | The run's abort signal fired: a cancel or a lost `race`. A time guard around `run` does not reach it today. See "After the pull request review". |

There is no other kill of a `run()` child. The eval runner has its own, covered under "The eval runner" below.

## Outline

- **Tests first, red on the unchanged build.** Small effort, high impact. See "Tests".
- **`stopChild` in a new file `lib/runtime/stopChild.ts`.** Small effort, high impact. `killChildSafely` is deleted and its three callers call `stopChild(s.child)`.
- **A `shutdown` listener in `subprocess-bootstrap.ts`.** Tiny effort, high impact.
- **The eval runner's cost cap calls `stopChild`.** One line.
- **Dev docs.** Small effort.

### `stopChild`

```ts
export function stopChild(child: StoppableChild): void
export function killStoppingChildren(): void
```

- **A connected child** is sent `{ type: "shutdown" }` and put on a list of children that are stopping. A timer kills it with `SIGKILL` after `TERM_GRACE_MS` if it is still on the list. Its `exit` event clears the timer and takes it off the list.
- **A child with no channel**, or one the message cannot be sent to, is killed at once.
- **The exit hook.** The first stop registers `killStoppingChildren` through `defaultHost().system.onExit`. It kills every child still on the list. So a parent that exits inside the wait leaves no child running without a limit.
- **The timer is unref'd**, so the timer never holds the parent open. See "What the unref does and does not do".
- **`StoppableChild`** is the four members of a forked child the function uses: `connected`, `send`, `kill`, and `once`. The file imports no Node module, and a test passes a plain object.
- **The list** is a module-level array, as the `running` list in `processGroups.ts` is, because its reader is the process's exit.

### The child's listener

In `subprocess-bootstrap.ts`, registered before `bootstrapHandler`:

```ts
process.on("message", (message: { type?: unknown } | null) => {
  if (message?.type === "shutdown") {
    exitProcessNow(1);
  }
});
```

It is registered first because `bootstrapHandler` answers an unknown first message with an error. `process.exit` is synchronous, so no later listener sees the message. It uploads no pending logs: a child must not outlive its limit to upload.

### The eval runner

`lib/eval/run/subprocess.ts` forks the same bootstrap with the same channel for a file-target test (`:166`). What I found there differs from what the review expected, so here is each stop of an eval child:

| Child | Stop | After this change |
| --- | --- | --- |
| File target, cost cap (`:211`) | `child.kill("SIGKILL")` | `stopChild(child)`. See the first finding below. |
| File target, a signal the harness received (`:184`) | The supervisor forwards the signal with `child.kill(signal)` | Unchanged. A child with a command running already handles `SIGINT`, `SIGTERM` and `SIGHUP` by killing its groups (`processGroups.ts:106-113`). |
| File target, second signal or harness exit | The supervisor sends `SIGKILL` (`childSupervisor.ts:81,100`) | Unchanged. It runs as the harness exits, when there is no time to wait for an answer. |
| Command target (`--agent-cmd`) | `spawnRunner.ts` signals the command's process group: `SIGTERM`, then `SIGKILL` | Unchanged. It is not an Agency child and has no channel. |

Two findings, neither fixed here:

1. **The cost cap for a file target listens for a message no child sends.** The handler tests `msg?.type === "telemetry"` (`:209`). A child sends `invocationUsage` (`lib/runtime/costTelemetry.ts:117`), and I found no sender of `telemetry` in `lib/runtime`. So as far as I can read, this stop never runs today. The line is changed anyway, so it is right on the day the feed is fixed. No test is added for it: the function is not exported, it forks a real process, and its trigger does not fire.
2. **A file-target eval child has no wall-clock timer.** `limits.wallClock` reaches `runCompiledAgentInSubprocess` and is used only for the fork options and the instruction. The timer is in `spawnRunner.ts:156`, for command targets. So "an eval test that times out while its agent runs pytest" is a command target today, where the group kill already reaches pytest.

## Key decisions

### A message on the channel, and not a signal

- **A signal depends on two things the message does not.** The listener in `processGroups.ts` exists only while a command runs (`:121-126`), and it does nothing when the program has its own handler for the signal (`:107-109`). With no listener, `SIGTERM` ends a Node process without the `exit` event.
- **On Windows, `child.kill("SIGTERM")` ends the process at once**, so the signal would fix nothing there. I read this in Node's documentation and did not run it.
- **The message has a home already.** The channel exists, the bootstrap listens on it, and the message protocol has a table to add one row to.

I also considered sending nothing new and calling `child.disconnect()`, since the child already exits on `disconnect`. That listener prints `[bootstrap] parent disconnected — exiting` to the child's stderr, which the parent forwards to its own. Every limit trip would print a new line, and the line would say something false. The `shutdown` message prints nothing.

### The child that cannot answer

A child reads the message only when its event loop turns. A child inside a long synchronous stretch reads nothing, the 2 seconds pass, the parent sends `SIGKILL`, and a command that child started earlier is left alive. That is today's behaviour for that child.

For this to happen the child needs a command running and, at the same time, code that holds the event loop for over 2 seconds. A child waiting on `bash(...)` is waiting in the event loop, so it answers. The case needs a second branch of a `fork` that spins, as in the third row of the table above. I recommend leaving it. Two designs would close it, and I recommend against both:

1. **The child reports the process group of each command over the channel, and the parent kills those groups after the `SIGKILL`.** The parent would kill process groups by a number a child sent it. A child is trusted less than its parent (`sourceOfChildInterrupt`), and a program in the child could name any group the user owns. A child that cannot answer also cannot report that a command has ended, so the parent's list goes stale and a number on it can come to name an unrelated process. Guarding that needs the start-time check jobs use, which runs `ps`.
2. **The parent asks the operating system for the child's own children, with `ps`, and kills the ones that lead a group.** The facts then come from the system. It is about 40 more lines, and it fails silently where there is no usable `ps`. `jobs.md` already has to handle that case.

Both add a way for the parent to kill a process group it did not start. Today no code in the parent does that for a `run()` child, and this plan keeps it so.

### Two seconds, and what it does to a limit

The wait is `TERM_GRACE_MS` from `processGroups.ts`: the 2 seconds a stopped command already gets between `SIGTERM` and `SIGKILL`. `lib/runtime` already imports from `lib/host/node` (`index.ts:8`, `jobs/runnerMain.ts:5`), so this is not the first such import. A child that answers needs one turn of its event loop, and the prototype measured 24 and 36 ms.

- **`run()` returns exactly when it does today.** Each caller settles in the same step as the stop. A `wallClock` of 2 seconds still fails at 2 seconds.
- **The child process may live up to 2 seconds past the limit**, where today it dies at once. A child that answers is gone in milliseconds.

### What the unref does and does not do

The timer is unref'd, and a unit test pins that. It does not make a parent exit at once while a child that cannot answer is still alive. The forked child's own handle keeps the parent's event loop running until the child is gone, and an unref'd timer still fires while the loop runs. Measured on the built change: a parent whose only work was a spinning child under `wallClock: 2s` took 6.95 seconds, against 5.18 for a child that answered.

Making the parent exit at once would take unref'ing the child as well. Then the exit hook would kill the child the moment the parent's work ends, and a child that answers needs about 24 ms to kill its commands. A program whose last statement is the stopped `run` would leave the command running again. So the child is not unref'd.

### The parent never signals a number

`stopChild` calls `child.kill` on the `ChildProcess` object that `fork` returned. It never calls `process.kill` with a pid, so pid 0, 1, -1 and the parent's own group cannot be reached from the new code, and Node's `child.kill` does nothing once the child has exited. The group kills happen in the child, through the unchanged `killTrackedChildren`, which signals only the `ChildProcess` objects that host started.

### Nested children

Nothing is passed down by hand. The middle process exits on `shutdown`. Its exit closes its channel to its own child. That child's `disconnect` listener exits it, and its exit hook kills its commands. The same happens at every level below. The middle process's own commands die through its own exit hook.

A workflow step is the same picture. `runWorkflow` calls `run` on the compiled workflow (`stdlib/workflow.agency:438`), so a step's command is a command of a `run()` child.

### What else a stopped child leaves behind

Only what the exit path gives for free is in scope.

| Thing | After this change |
| --- | --- |
| Shell commands (`bash`, `exec`, `safeBash`) | Killed by the exit hook. This is the fix. |
| Hooks registered with `host.system.onExit` | They now run. Today that is the coverage collector's write (`lib/runtime/state/context.ts:95`). |
| Background jobs and spawned programs | Not affected. Neither can start in a `run()` child (`jobs.md`, "A job cannot start inside a `run()` subprocess"). |
| A grandchild's compiled program folder under `<agency home>/tmp/` | Left behind, as today. The middle process deletes it at settle, and it does not settle. Out of scope. |
| Log uploads not yet sent | Lost, as today. `exitProcessNow` does not wait for them. Waiting would let a child outlive its limit to upload. |
| MCP servers, local model servers | Out of scope. No exit hook covers them, and I did not test them. |

## What the caller of `run()` sees

Nothing changes except that the commands are gone.

- **The result and its reason.** The same value at the same moment: `settle` runs right after the stop, as now.
- **Cost and telemetry.** Both stop paths already mark the usage a lower bound (`ipc.ts:708`, `:738`). The child sends nothing more after `shutdown`. A message it had already written still arrives after the settle, as it can today.
- **Output.** No new line on stdout or stderr. With `AGENCY_IPC_DEBUG=1`, the log gains a `send shutdown` line.
- **An interrupt in flight.** A child waiting for a decision exits when `shutdown` arrives. If the parent's handlers finish afterwards, `trySendDecision` finds the channel closed and sends nothing. If a decision is written while the child is still alive, it sits behind `shutdown` on the channel, and the child exits before reading it. So no decision is acted on after the stop, and nothing reads as approved. No handler is skipped or unregistered: the parent's chain is untouched, and the child's process ends as it does under `SIGKILL`.

The change does not touch `typescriptBuilder.ts`, `prompt.ts`, `interrupts.ts`, `runner.ts`, or a checkpoint schema.

## The child now exits with code 1

Before, a stopped child died by signal. Now it exits with code 1. No parent code reads either after the stop:

- `ipc.ts` reads the child's code and signal in one place, the `close` listener (`:1335`), which calls `handleChildClose`. Its first line returns when the session is settled, and every stop settles in the same step.
- The eval runner's `close` listener calls its `settle`, which returns when already settled (`subprocess.ts:187`).
- No statelog event or span records a child's exit code: a search of `ipc.ts` for `exitCode` and `signalCode` finds nothing.

Cost and telemetry already received are untouched: they were recorded when their messages arrived, and both stop paths mark the usage a lower bound as before.

## Tests

### 1. An Agency test that is red today

`tests/agency/subprocess/limit-stops-child-command.agency`, two nodes. On the unchanged build `stoppedChild` returned `"limit_exceeded/stdout, command alive"` and `stoppedGrandchild` passed.

The stop is triggered by an event, so the test does not depend on how fast a child starts. One arm of the child starts `sleep 173.5` and writes its pid to a file. The other arm waits for the pid file and then prints past `stdout: 1000`. After `run` returns, `commandState` polls for up to 10 seconds for that pid to end.

Both nodes expect `"limit_exceeded/stdout, command gone"`.

- **`stoppedChild` fails** when the command outlives the stop by 10 seconds, or when the failure's reason or limit changes. So it also pins that the caller sees the same result.
- **`stoppedGrandchild`** runs a middle program that takes the child's source as an argument, compiles it, and runs it. The parent's stdout limit stops the middle program. It is green today, through the `disconnect` listener. It fails if a later change to the shutdown path stops reaching the level below.
- **Cleanup on every path.** `commandState` runs after `run` however the run ended, and kills the sleep if it is still alive. The comparison that can fail happens after the node returns. If the check itself never runs, the sleep ends by itself in under three minutes.
- **Safety.** `kill -0` sends no signal. The pid must be all digits. The one real `kill` runs only when `ps` reports that exact pid's command as `sleep 173.5`.

### 2. Unit tests with a fake child and fake timers

New `lib/runtime/stopChild.test.ts`. No real process, no real time.

| Case | It fails when |
| --- | --- |
| A connected child is sent `{ type: "shutdown" }` and is not killed | the stop goes back to an immediate `SIGKILL` |
| No `exit` after `TERM_GRACE_MS`: `kill("SIGKILL")` is called once | a child that ignores the request is never killed. This is the bound. |
| `exit` inside the wait: no kill, even after the timers run out | a late kill is sent to a child that already left |
| A child that is not connected is killed at once | a child with a broken channel waits 2 seconds for a message it cannot get |
| `send` throws, or calls back with an error: killed at once | the same |
| The exit hook kills each waiting child once, and none that exited | a parent that exits early leaves a spinning child, or a kill is sent twice |
| The timer is unref'd | the wait holds a process open by its timer |
| A second stop of the same child sends one request | a child is put on the list twice |

In `lib/runtime/ipc.test.ts`, three existing tests assert `kills` equals `["SIGKILL"]` for a connected fake child (`:681`, `:848`, `:894`). They change to assert that the fake was sent `shutdown`, through one shared fake child. The assertions on the settled outcome in those tests stay as they are, which pins "the caller sees the same result" for a guard trip, a cancel, and a callback abort. "a running segment that exceeds its own budget fails with the wall_clock limit" (`:429`) stays unchanged for the limit.

### What I will run

The new Agency test with `--check-capabilities`, `limit-wall-clock`, `cost-guard-trips-on-child-spend`, `run-abnormal-exit`, the two vitest files, `pnpm run typecheck`, `pnpm run lint:structure`, and prettier on the changed files. Output goes to the log folder. CI runs the rest.

## Docs

- `docs/dev/runtime/subprocess-ipc.md`: a short "Stopping a child" section with the mechanism, the 2 second bound, the nested case, and the child that cannot answer. One row in "Parent → Subprocess" for `{ type: "shutdown" }`. One row in the tests table.
- `docs/dev/runtime/host.md`: rewrite the bullet at line 180, which says `run` kills its child with `SIGKILL` and its commands are not stopped.
- `docs/dev/evals/eval-command-agents.md`: one sentence on how the fork runner stops its child.

## Risks

- **The parent stays alive up to 2 seconds longer** after stopping a child that cannot answer. See "What the unref does and does not do".
- **A second copy of the runtime in one process** would have a second `stopping` list. Each copy registers its own exit hook for its own list, so no child is missed.
- **Windows.** The child's exit hook runs `taskkill` from an `exit` handler (`processGroups.ts:72-76`), which is existing code I did not run. I have no Windows machine here.
- **Linux.** I ran everything on macOS. CI runs the new test on Linux.

## After the pull request review

The reviewer ran the branch and asked for these changes. All are in the same pull request.

1. **A process that exits on purpose waits for the children it is stopping.** A middle program that stopped its own child and returned called `exitProcess` 2 ms after the request. The exit hook then killed a child that was about to answer, and its command lived on. `stoppingChildrenGone` in `stopChild.ts` resolves when the stopping list is empty: at once when it already is, and within `TERM_GRACE_MS` otherwise. The bootstrap's four exits after a node has run go through `exitAfterStops`, which awaits it. Its exits on `shutdown` and on a lost parent cannot wait and rely on the hook. The test node `middleStopsBusyChildAndReturns` failed before this with `command alive`.
2. **A child that reports its own `ipc_payload` overflow is stopped.** A child that refuses its own oversized interrupt sends a `limit_exceeded` error and goes on running (`sendInterruptOn` in `ipcChild.ts`). `handleErrorMessage` settled the call and left the child alive with no timer. It now calls `stopChild` in that branch. The other sender of that error, the bootstrap's check on a result, exits by itself.
3. **A time guard does not stop a `run()` child today**, on main or here. `guard(time: 2s) { return run(..., wallClock: 10s) }` returned after 10 seconds. This plan and the dev doc no longer claim it. It is not changed here.
4. **Smaller items.** `IpcShutdownMessage` is in the `ParentToSubprocess` union in `ipcChild.ts`. `stopChild.ts` is on the `NODE_ONLY` list, because it stops a forked process and imports `processGroups.ts`. The three changed tests in `ipc.test.ts` also assert that nothing was killed.

Not changed: a child whose interrupt cannot be serialized sends a plain error (`ipcChild.ts`, in `sendInterruptOn`) and also goes on running after its call has failed. Stopping every child that sends an error would cut short the log upload of a child that crashed, so that needs its own decision.

## Decisions from the review

1. **The eval runner** is included, to the extent "The eval runner" above describes.
2. **The child that cannot answer** stays unfixed, with no follow-up.
3. **No log upload on shutdown.**
4. **`TERM_GRACE_MS` is reused**, because `lib/runtime` already imports from `lib/host/node`.
5. **The exit hook** uses `defaultHost().system.onExit`.

## Anti-pattern check

Checked against `docs/dev/contributing/anti-patterns.md` and `coding-standards.md`.

- **Duplicating existing code.** "Ask, wait, then kill" exists for commands in `nodeSubprocess.ts`, with signals and groups. A forked child is not a group leader, so `killGroup` cannot be reused for it. The plan reuses the wait (`TERM_GRACE_MS`) and the child's exit hook, and adds no second kill of a group.
- **A catch that logs nothing.** Both catches in `stopChild` log through `ipcLog`.
- **Order-dependent mutable state.** The `stopping` list has one writer, `stopChild`, and each entry removes itself on `exit`. It follows the `running` list in `processGroups.ts`.
- **Tests where failures are catastrophic.** See "Safety" under the Agency test.
- **Magic numbers.** The wait is a named constant. The test's 100 polls of 0.1 seconds are explained in the comment above `commandState`.

## Files, largest diff first

1. `lib/runtime/stopChild.test.ts` (new)
2. `tests/agency/subprocess/limit-stops-child-command.agency` and `.test.json` (new)
3. `lib/runtime/stopChild.ts` (new)
4. `lib/runtime/ipc.test.ts`
5. `docs/dev/runtime/subprocess-ipc.md`, `docs/dev/runtime/host.md`, `docs/dev/evals/eval-command-agents.md`
6. `lib/runtime/ipc.ts`
7. `lib/runtime/subprocess-bootstrap.ts`
8. `lib/eval/run/subprocess.ts`
