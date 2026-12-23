# A time guard around run(), and the eval cost cap

Two bugs, #1691 and #1692. This plan builds the fix for #1692. It stops on #1691: the one-line fix makes
an approved trip crash the run, and the coherent fix needs a change outside `lib/runtime/runBatch.ts` and a
decision about a new failure shape. The findings for #1691 are recorded here so the next pass starts from them.

## Outline

- **#1692, the eval cost cap.** Read the message a child really sends: about 10 lines in
  `lib/eval/run/subprocess.ts`, tests, and one doc paragraph. Small effort, high impact: today
  `eval.limits.maxCostUsd` does nothing for a file-target agent.
- **#1691, the time guard around `run()`.** Not built. "Bug 1" has what was measured and what the fix needs.

## Bug 2 (#1692): the eval cost cap never stops a file-target agent

### Reproduction on the unchanged build

The agent makes three mocked model calls that cost $0.000002 each, then calls `sleep(3000)`. The cap is
$0.000003. `makeSubprocessRunner(true, limits, 0.000003)` ran it and printed:

    RESULT {"ok":true} ms 3389

The run spent $0.000006, twice the cap, and ran to its end. With the fix the same command prints, after
389 ms, `{"ok":false,"errorMessage":"cost cap exceeded: ..."}`, and the parent's log shows one `shutdown`.

### Cause

`lib/eval/run/subprocess.ts:210` waits for a message whose `type` is `telemetry` and reads `msg.costUsd`.
No code sends that message. A child reports spend with `sendInvocationUsageToParent`
(`lib/runtime/costTelemetry.ts:117`), whose message has the type `invocationUsage`. The handler's parameter
is typed `any`, so the compiler could not see the mismatch.

### What the child reports, and when

I logged every message of the run above. Each model call produced one message, at 349 ms, 351 ms and 352 ms.
The result arrived at 3363 ms. One message looks like this, with the token fields left out:

    {"type":"invocationUsage","cost":{"inputCost":0.000001,"outputCost":0.000001,"totalCost":0.000002,"currency":"USD"},"entry":{...},"unpricedCallCount":0,"attributionLost":false}

- **`cost` is the spend of one call.** It is not a running total. It is an object, and the dollars are in
  `cost.totalCost`. The parent adds the messages up.
- **The child sends it right after each paid call.** `recordUsageDelta` in `lib/runtime/recordPaidUsage.ts`
  sends it in the same step that bills the call. So the cap can stop a run in the middle.
- **It includes the spend of a nested `run()` child.** A second agent ran one model call in a `run()` child
  and one of its own. The harness received two messages: the grandchild's, passed on by the child, and the
  child's own.
- **A call with no usable price reports a cost of 0** and adds one to `unpricedCallCount`. The cap cannot
  count money nobody priced. The spawn runner has the same limit.

### The change

In `runCompiledAgentInSubprocess`:

1. Type the handler's message as `SubprocessToParent`, the union of every message a child sends
   (`lib/runtime/ipcChild.ts:160`). A branch that names a type no child sends then fails to compile.
2. Replace the `telemetry` branch with an `invocationUsage` branch. It reads the dollars with
   `normalizeIpcUsageDelta(msg)?.cost.totalCost`, the function `run()`'s own parent uses to read the same
   message (`lib/runtime/ipc.ts:1046`). That function accepts a cost only when `totalCost` is a finite,
   non-negative number in USD.
3. The rest of the branch stays: `makeCostCapTracker` adds the spend, and past the cap the runner calls
   `stopChild(child)` and settles with `costCap.exceededMessage()`.

The change adds no message and leaves the IPC types as they are.

### How the run is recorded

`endedFrom` in `lib/eval/run/runSuite.ts:630` records a run as `cost-cap` when the runner's error message
matches `/cost cap/i`. Both runners settle a capped run with `costCap.exceededMessage()`, which starts
"cost cap exceeded", so a file-target run gets the ending a command agent's run gets.

### Tests

- **`lib/eval/run/subprocess.costCap.test.ts` (new).** It replaces `fork` with a function that returns a fake
  child: an event emitter that records what is sent to it. The spend messages are built by the real sender,
  `sendInvocationUsageToParent`, so the test and the runner cannot agree on a message no child sends.
  - *Over the cap:* two calls of $0.000002 under a cap of $0.000003. The runner returns
    `{ ok: false }` with the cost-cap message, and the fake child received exactly one `shutdown`.
    Red today: the runner ignores the messages and the promise never settles with an error.
  - *Under the cap:* one call, then a `result`. The runner returns `{ ok: true }` and sent no `shutdown`.
    This fails if the handler counts something that is not dollars, or trips at the cap instead of past it.
- **`lib/eval/run/runSuite.test.ts`, one row.** A runner that fails with the tracker's own message leaves a
  run row with `ended: "cost-cap"`. It passes today. It fails if someone rewords the message or the pattern
  so the two stop matching.

### Doc

`docs/dev/evals/eval-command-agents.md`, section "Cost": name the message the fork runner reads and say that
it carries one call's spend.

## Bug 1 (#1691): stopped, not built

### Reproduction on the unchanged build

The program in the issue returned after 11.9 seconds. The parent's IPC log shows one stop, at the child's
own limit:

    [ipc:parent] 03:19:34.750 send shutdown {"type":"shutdown"}
    [ipc:parent] 03:19:34.751 send limit_violation limit=wall_clock value=10002 threshold=10000

### Cause, confirmed

The issue's reading is right. `startInvoke` (`lib/runtime/runBatch.ts:374`) takes `signal` from
`composeBranchAbortSignal`. Line 383 then arms the branch's copy of the time guard. Arming calls
`rebuildAbortSignal` (`lib/runtime/state/stateStack.ts:674`), which puts a new signal on the branch stack.
Line 402 passes the old `signal` to `invoke`. A temporary log printed, for the issue's program:

    same=false guards=1
    stack signal aborted; invoke signal aborted=false

So at the trip the stack's signal aborted and the one the subprocess listens to did not. Commit a4c8e1fc0c
moved the arming after the compose because the compose overwrites `stack.abortSignal`. That order is right.
The mistake is only that `signal` is read before the arming.

### What the one-line fix does

Reading the signal after the arming (`const signal = t.branch.stack.abortSignal ?? composed`) stops the
child at 2 seconds. I ran the issue's program three ways with that change:

| The handler's answer | Unchanged build | With the one-line fix |
|---|---|---|
| reject | 11.9 s, the guard's failure | 2.0 s, the guard's failure |
| no handler | 11.9 s, `std::guard` goes to the person | 2.0 s, `std::guard` goes to the person |
| approve, with more time | 11.9 s, the block's value is `run()`'s wall-clock failure | 2.0 s, **the run crashes**: "Agent crashed: Execution aborted (userKill)" |

In every row the handler still sees the `std::guard` interrupt. The approve row is the problem. The
subprocess session answers an abort by stopping the child and rejecting with a bare `AgencyCancelledError`
(`lib/runtime/ipc.ts:1393`). A bare cancel means "the user stopped the run". The handler approves the trip,
but the cancel keeps travelling up and ends the node. An approved trip must not end the program, so this
change is worse than today for that row. It fails the easy rule.

### What a coherent fix needs

A stopped child cannot be continued, so approving can only hand the block a value that says so. I tried
this: when the abort's cause is a guard trip, the session settles the way a limit does
(`settleWithLimitFailure`), so `run()` returns a failure value. With that, reject and no handler behave as
above, and approve returns at 2 seconds with the block's value being `run()`'s failure. That matches
today's approve row, at the guard's time. It needs:

- about 6 lines in `lib/runtime/ipc.ts`, which is outside the file the easy rule names, and near the
  lint's line limit;
- a decision on the failure's shape. I used `limit: "guard_time"` under `reason: "limit_exceeded"`. That is
  a new value programs can match on;
- the same read-after-arming change at the second call site, the resumed race winner
  (`lib/runtime/runBatch.ts:966`);
- a check of the no-handler path across a real pause and resume, which I did not run;
- a look at `runRemote` (`lib/runtime/connections/remoteRun.ts`), which ignores the signal it is handed.

The other candidate is to reject the session with the signal's own reason, which carries the trip. I did
not run it. From the code (`__tryCall` in `lib/runtime/result.ts:408`), the guard would then turn the trip
into its failure with no `std::guard` interrupt raised, as a trip during `sleep()` does today (ADI-137).
That drops an interrupt handlers see today, so it is not acceptable without the owner's say.

## Decisions

- **Reuse `normalizeIpcUsageDelta`.** Reading `msg.cost.totalCost` by hand would repeat its checks.
- **A separate test file for the cost cap.** The test replaces `child_process.fork` for its whole file, and
  the other tests in `subprocess.test.ts` should keep the real module.

## Risks

- The cap still lags by one call, as every cost cap does. A call's cost is known when it returns.

## Files

1. `lib/eval/run/subprocess.costCap.test.ts` (new)
2. `lib/eval/run/runSuite.test.ts`
3. `lib/eval/run/subprocess.ts`
4. `docs/dev/evals/eval-command-agents.md`
