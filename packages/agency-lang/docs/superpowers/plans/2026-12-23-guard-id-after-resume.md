# A guard opened after a resume gets an id no restored guard has

Issue #1698. Found by the plan review for #1691.

## The problem

After a run is resumed in a new process, a guard the program opens can get the same id as a guard restored from the checkpoint. A trip of one is then shown to handlers as the other, and the answer goes to the wrong guard.

```
const warm = guard(time: 60s, label: "warm-up") { return "done" }   // takes g1, then closes
handle {
  const outer = guard(time: 2s, label: "outer") {                   // g2
    const ok = ask()                                                // pauses; a new process resumes
    const inner = guard(time: 60s, label: "inner") {                // also g2 in the new process
      busy(3000)
      return "inner finished"
    }
    ...
```

On main the resumed leg printed `handler saw std::guard label=inner limit=60000 scopeIds=g2,g2`. The 2-second guard had tripped. The rejection went to the inner guard, and the outer block ran past its limit and returned a success. The full program and output are in #1698.

## The cause

`nextGuardId` in `lib/runtime/guard.ts` counts from `g1` in every process. `CostGuard.fromJSON` and `TimeGuard.fromJSON` build a new guard, which takes one id from the counter, and then overwrite that id with the saved one. So restoring a guard moves the counter by one, wherever the saved id is. When the saved guard is `g2` the counter stands at 1, and the next new guard is `g2`.

## The fix

One function in `lib/runtime/guard.ts`, `reserveGuardId(id)`, which both `fromJSON` methods call with the saved id. It moves the counter up to the id's number when the counter is below it. About 12 lines.

- **Cost guards.** `CostGuard.fromJSON` calls it too.
- **A branch's copies.** A copy has its parent's id, and a saved copy is restored through `TimeGuard.fromJSON`, so the call is made once more with the same number and changes nothing.
- **A checkpoint restored twice in one process.** The counter only moves up, so the second restore changes nothing.
- **An id the counter did not make.** A checkpoint comes back from the caller, so the id is untrusted text. An id that is not `g` followed by digits, or whose number is above `MAX_RESERVED_ID` (2^52), is kept on the guard and does not move the counter. The limit is well below the largest safe integer: past that, adding 1 can give the same number back, and every later guard in the process would share one id.

Nothing is serialized, and the checkpoint format does not change. `lib/backends/typescriptBuilder.ts`, `lib/runtime/prompt.ts` and `lib/runtime/interrupts.ts` are not touched.

## Tests

- **`lib/runtime/guard.test.ts`.** Restore a time guard saved with an id five past the counter, make ten new guards, and expect none has the saved id. The same for a cost guard, and for one checkpoint restored twice. Two more tests pass on main and guard the fix. One restores an earlier id and expects the counter not to move back. The other restores ids the counter did not make, or that are above the limit, and expects the counter to move by one per guard, as before.
- **`tests/agency-js/guard-id-after-resume/`.** The program above with a 300 ms outer guard and an inner block that would spin for 20 seconds. The first leg pauses at `ask()`. A new Node process resumes it. The handler records the label it is shown and rejects. Expected: `"outer failed, and the handler saw outer"`. On main: `"the outer block went on after its guard tripped"`. The rejection ends the spin, so the test does not depend on how fast anything runs.

## What I ruled out

- **Saving the counter in the checkpoint.** It changes the checkpoint format, and the restored guards already carry the numbers.
- **Ids that are unique across processes, such as random ones.** Guard ids appear in trip data and in the keys that make a trip's interrupt id stable across a replay. A new id shape is a larger change than this bug needs.
- **Resetting or seeding the counter in the resume path.** There are three resume paths, and a guard is restored in each through `fromJSON`. One call there covers all three.
