# Fix the flaky `subprocess-cancel` test

The test added by #1779 fails on a slow machine. The fix it tests is not the
cause. One of its five cases depends on the parent launching the child process
within 100ms.

## What fails

`tests/agency-js/subprocess-cancel` failed both times it ran after merging, in
the post-merge "Real-LLM tests" runs on `955878ead` and `4d12728f5`. The third
run, on `05c610ec6`, never ran it: an earlier step of the same shard failed,
so the step that holds this test was skipped. Both times the error was the
same, and both times it came from the fifth case, `underSpentGuard`:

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
running**, and then cancels. A spent time guard asks its question only when
the parent takes another Agency step. So what has to fit inside the guard's
time is the parent's own steps between the start of the guard and the launch
of the child. Once the parent is waiting inside `run()`, it takes no steps
until the child finishes, and the time can run out harmlessly.

On a busy runner those steps took more than 100ms. The guard then tripped
inside `run()` before the launch, the command never ran, and `test.js` waited
30 seconds for a `ready` file that would never be written.

How long the child takes to start does not matter. The owner's review checked
this by making the child wait 7 seconds before its first line: the case passed
with the old 100ms guard and with the new 5s one. The same review measured the
parent's steps at about 15ms on an idle machine and up to 124ms under load,
which is enough to trip a 100ms guard.

**Confirmed by running:** I changed `100ms` to `1ms` on my machine and got the
same error from the same case (`Promise.all (index 4)`). I put the file back.

What I have not confirmed: what the node call returns when the guard trips
early. The test never looks, because it throws first.

## The fix

Two changes, both in the test. Nothing in `lib/` changes.

**1. Give the parent time to launch the child.** The guard's time goes from 100ms to 5
seconds, and this case's command works for 9 seconds instead of 3. `test.js`
cancels 5.5 seconds after the command starts, so the guard's time is spent,
and the child is still working.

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

It does not make the case independent of the clock. If the parent takes more
than 5 seconds to get from the start of the guard to the launch of the child,
the case still fails, now with a clear message. The largest time measured for
those steps is 124ms, so 5 seconds leaves a wide margin. A child that is slow
to start does not fail the case.

A version with no clock at all would need the guard's time to start counting
when the child is launched, and nothing in the language does that.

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
  after merge, so I will read its first three runs and report them. "No
  failure listed for `subprocess-cancel`" is not a pass, because the step can
  be skipped. A pass is the line `Running JS test: subprocess-cancel` followed
  by `Fixture match passed`.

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
