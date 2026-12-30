# Fix the flaky `subprocess-cancel` test

The test added by #1779 fails on a slow machine. The fix it tests is not the
cause. One of its five cases depends on the child process starting within
100ms.

## What fails

`tests/agency-js/subprocess-cancel` failed in two of the three post-merge
"Real-LLM tests" runs after it landed (runs on `955878ead` and `4d12728f5`).
Both times the error was the same, and both times it came from the fifth
case, `underSpentGuard`:

```
Error: the child's command never started in /tmp/subprocess-cancel-oNqBMq
    at observe (tests/agency-js/subprocess-cancel/test.js:71:13)
    at async Promise.all (index 4)
```

It passed in the PR's own CI and passes on my machine.

## Why

```
node workUnderSpentGuard(command: string, dir: string): string {
  const compiled = compile(WORKER)
  ...
  const guarded = guard(time: 100ms, label: "around-child") {
    const worked = runChild(compiled.value, command, dir) with approve
    return worked
  }
  ...
}
```

The case wants the guard's time to run out **while the child's command is
running**, and then cancels. That needs the child to start in under 100ms.
`run()` is Agency code that starts a Node process, so on a busy runner the
100ms is gone before the command starts. The guard then trips inside `run()`,
the command never runs, and `test.js` waits 30 seconds for a `ready` file that
will never be written.

**Confirmed by running:** I changed `100ms` to `1ms` on my machine and got the
same error from the same case (`Promise.all (index 4)`). I put the file back.

What I have not confirmed: what the node call returns when the guard trips
early. The test never looks, because it throws first.

## The fix

Two changes, both in the test. Nothing in `lib/` changes.

**1. Give the child time to start.** The guard's time goes from 100ms to 5
seconds, and this case's command works for 9 seconds instead of 3. `test.js`
cancels once 5.5 seconds have passed since the call began, so the guard's time
is spent, and the child is still working.

- `agent.agency`: `guard(time: 5s, label: "around-child")`
- `test.js`: `observe` takes the case's work time and the earliest moment to
  cancel, instead of the two constants every case shares today. The other four
  cases keep 3 seconds and a 200ms delay.

The cost is time. The five cases run together, so the test goes from about 4
seconds to about 10.

**2. Fail at once, and say why, when the call ends before the command
starts.** Today that is a 30 second wait and a message that says only that
the command never started. `observe` will race the `ready` file against the
call's own outcome:

```
Error: underSpentGuard ended before the child's command started: {"asked":["std::guard"]}
```

That message would have named the cause on the first failed run.

## What this does not do

It does not make the case independent of the clock. A child that takes more
than 5 seconds to start still fails it, now with a clear message. I do not
know how long a child takes to start on the post-merge runner. The log shows
only that 100ms was not enough.

A version with no clock at all would need the guard's time to start counting
when the command starts, and nothing in the language does that.

## Alternative: drop the case

`underSpentGuard` exists because of one line in `ipc.ts`: the child's abort
signal is built from the run's own signal and not from
`ctx.getAbortSignal(childStack)`, which a spent guard would already have
aborted. The case is the only test of that choice. I would keep it. If 10
seconds is too long for one test, the alternative is a unit test of `_runFor`
with a stubbed child, which is faster and does not start a process, but no
longer shows a real child being stopped.

## Checking the fix

- Run the test 20 times on my machine and report how many pass.
- Set the guard back to `1ms` once: the test must fail in under a second with
  the new message, not after 30 seconds.
- CI on the PR. The post-merge workflow is the real check, and it only runs
  after merge, so I will read its first three runs and report them.

## Not part of this

- The post-merge "Real-LLM tests" workflow has failed on every commit since at
  least 28 December (`try-argument-llm`, model-judged scores). That is why
  this failure went unnoticed.
- The two null-context errors the `lostRace` case logs are #1785.

## Files

- `tests/agency-js/subprocess-cancel/test.js`
- `tests/agency-js/subprocess-cancel/agent.agency`
- `tests/agency-js/subprocess-cancel/fixture.json`, only if the recorded
  result changes. It should not.

## What changed while building

- **The cancel is timed from the moment the command starts, not from the start
  of the call.** The guard starts after `compile(WORKER)`, so "5.5 seconds
  since the call began" could come before the guard's time was spent. The
  guard always starts before the command does, so 5.5 seconds after the
  command starts is always past it.
- **A second flaky case turned up, and is fixed here.** The plan's 20 runs gave
  18 passes. Both failures were `lostRace` recording `wasRunning: false`. The
  winning arm of that race won as soon as the `ready` file appeared, so the
  race could end, and stop the child, before `test.js` had checked that the
  child was running. `test.js` now writes a `seen` file once it has checked,
  and the winning arm waits for that file. This one has no clock in it.
- **Results after both changes:** 20 of 20 runs pass, and 10 of 10 pass with
  every core kept busy (60 `yes` processes on a 30-core machine). With the
  guard set to `1ms`, the test fails in 2 seconds with
  `underSpentGuard: the child's command never started. The call ended first: {"asked":["std::guard"]}`.
