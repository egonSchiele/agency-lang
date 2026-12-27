# A resumed call must get its own saved frame (issue #1726)

**Goal.** After a resume, a call can take the saved frame of a different call. It then skips its own `raise` and runs with an approval given to something else. This plan makes a saved frame usable only by the call that made it, with the arguments it was saved with. Any other call gets an error.

I ran everything below on main (`ffb42de83`). I built the fix as a throwaway prototype, tested it, and removed it.

## The problem

```
effect demo::write { what: string }

def save(what: string) {
  raise demo::write("write?", { what: what })
  interrupt("sure?")
  print("WROTE ${what}")
}

node main() {
  let round = 0
  handle {
    while (round < 2) {
      round += 1
      save("draft ${round}")
    }
    save("secret")
  } with (intr) {
    if (intr.effect != "demo::write") {
      return propagate()
    }
    if (intr.data.what == "secret") {
      return reject()
    }
    return approve()
  }
}
```

A person approves both drafts. Main prints `WROTE draft 1`, then `WROTE secret`. The handler is never asked about `secret`, and draft 2 is never written. No host pause is needed.

1. The run stops inside `save("draft 2")`. The checkpoint holds that call's frame, with its `raise` marked done.
2. On the resume, `Runner.whileLoop` checks `round < 2` again. It is false now, so the loop ends without going back into the round. The frame is left behind.
3. `save("secret")` asks for a frame. `StateStack.getNewState` gives out saved frames in order, to whoever asks first. `claimFrameForScope` compares only the function's name and module, and both match.
4. The generated code overwrites the saved argument with `"secret"`. The `raise` is already done, so the write runs.

**The three shapes below share one cause.** The runtime assumes a resume makes the same calls, in the same order, with the same arguments. It checks only the function's name. The assumption fails in three ways:

| What differs on the resume | Smallest shape | On main |
| --- | --- | --- |
| A call is **not made** again | `while` whose condition is now false; `for` whose list got shorter | writes `secret` |
| A call is **made again** | A TypeScript helper that calls `save` once per item; `ready && (save(a) == "x" \|\| save(b) == "x")` | writes `secret`; can also repeat a finished write |
| The same call has **other arguments** | `for (item in items) { items = ["secret"]; save(item) }`; `save(target)` where `save` changes the global `target`; `fork(items)` where a branch changes `items` | writes `secret` |

The third row is why checking the call site, step, and round is not enough. All three match there, and `secret` is still written.

- **The `while` shape also writes `secret`** inside a tool, two tools at once, a `fork` branch, and a `race` branch.
- **The helper shape needs** a host pause, or a helper that returns the interrupts it gets. A helper that ignores them loses the interrupt and writes nothing. I ran the `&&` shape with a host pause only.
- **These are safe on main:** calls in sequence, `if`, a loop left by `break`, a `while` condition that calls a function, `map` from `std::array`, and a helper that uses `agency.withResumableScope`.

## Outline

All of this is one PR. The changes are in the runtime, so generated code and its fixtures stay the same.

- **1. A loop goes back into the round it paused in.** (Medium effort, high impact.) `Runner.loop` and `Runner.whileLoop` record on the frame that a round has started. A resume enters that round without checking the condition or the list's length. A `for` loop also saves the round's item. This makes the example finish correctly: draft 2 is written, then the handler is asked about `secret`.
- **2. A resumed call keeps its saved arguments.** (Small effort, high impact.) If the new argument and the saved one have the same JSON, use the new one, so an object shared with the caller stays shared. Otherwise use the saved one. The `Runner` constructor does this, because it runs right after the arguments are stored. It covers functions, blocks, and `fork` branches.
- **3. A saved frame is given only to the call that made it.** (Medium effort, high impact.) Each frame records `calledFrom: { stepPath, call }`: the caller's step, and how many calls that step had already made. On a resume, a call that does not match raises an error. Callbacks and handler functions are not counted, and never get a saved frame.
- **4. A statement may not finish while a saved frame inside it is unused.** (Small effort, medium impact.) `Runner.setCounter` raises an error. Without this, an approved call can disappear with no message, such as when a helper finds its work queue empty on the resume.
- **5. The REPL counts calls from zero for each line.** (One line, required.) `agency agent` resumes an approval by submitting the line again as the first call. Without this change, rule 3 broke the `agent-repl` test.
- **6. Tests and docs.** (Medium effort.) See below.

## Key decisions

**Use all four rules together.** Each candidate ran against every shape:

| Candidate | Unapproved writes | What is still wrong |
| --- | --- | --- |
| Main | yes | |
| 1. Loops only | yes | helpers, `&&`/`\|\|`, changed arguments |
| 3. Call identity only | yes | changed arguments; the example stops with an error |
| Discard leftover frames only | none in the example | draft 2 was approved and is silently not written; I ran it on this shape only |
| 2. Saved arguments only | none | `save("secret")` performs draft 2's write, and a stricter handler around a second `save("draft")` is never asked |
| 1 + 2 + 3 + 4 | none | helpers that repeat a call get an error |

Rules 2 and 3 make the class impossible for new checkpoints. Rule 1 keeps ordinary loops working. Rule 4 reports lost work.

**A mismatch is an error, not a second question.** I tried asking the handler again for a repeated call. It works once. If that repeated call pauses too, the checkpoint's frames are in the wrong order and the next resume crashes. The error should name the fix: `agency.withResumableScope`, or separate statements. On main these programs already write the wrong thing or repeat a write.

**The error can become a failure value.** Like today's "Resume desync" error, it turns into a `Result` failure when it passes through a function. The call that was refused has still not run.

**Old checkpoints resume, with most of the protection.** They have no `calledFrom`, so rule 3 falls back to the name check. Rules 1, 2, and 4 need nothing new in most cases, and no old checkpoint wrote `secret` in my runs. Two gaps:
- If the pause was in the first statement of a loop body, the old checkpoint does not show that the round started. If the loop then exits, rule 4 raises an error.
- An old `for` round has no saved item. If the list is now too short, the item came back undefined in the prototype. The build must raise an error there.

**The cost is small.** Medians of three runs, main against the prototype: a million empty `while` rounds 1228 to 1354 ms, 300,000 `for` rounds 375 to 393 ms, and 100,000 calls 1033 to 1072 ms. Each saved frame grows by about 45 bytes, and each running `for` loop saves one item.

## Tests

A new `tests/agency-js/leftover-frame` records what each handler was asked and what was written. Each case below fails on main:

- The rejecting handler is asked about `secret` and `secret` is not written: in a node, in a tool, and in `fork` and `race` branches.
- A TypeScript helper with a host pause, and one that returns interrupts: the resume gives the error, and nothing is written.
- `for` with a shorter list, a changed list, a record, and a nested loop.
- An argument read from a changed global, and a changed `fork` list.
- Equal arguments under two different handlers: the second handler is asked.
- A helper that makes no call on the resume gets the error from rule 4.
- An old checkpoint: the example with the new fields removed.

Unit tests cover the checkpoint schema (which drops fields it does not name), the edit validator treating `calledFrom` as control data, and shared objects staying shared.

With the prototype on, these existing tests passed: 4,363 unit tests, and 157 JS and Agency tests chosen for interrupts, loops, and resumes. In the 157, 1,090 saved frames were taken with no false error. Seven of the Agency files run no cases under the test model provider.

## Risks and unknowns

- **Helpers that call an Agency function in a loop will now fail on a resume.** The guide's `fakeRepl` and `twoPrompts` examples in `ts-helpers.md` have this shape. A third-party REPL that relies on "first call gets the saved frame" would break too.
- **A live JavaScript object passed as an argument** and changed during the pause would be replaced by its saved JSON copy.
- **Open PR #1735 edits `Runner.setCounter` too.** Its `lastRound` test expects the loop to skip its last round, so the second to merge needs an update. Its guard cases fail the same way on main and on the prototype.
- **#1746 and #1748 are separate and not fixed here.** Fixing #1746 allows pauses in more places, so this should land first.
- **Not tested:** the full Agency suite, the other packages, subprocess programs beyond the two existing tests, a helper that runs calls with `Promise.all`, and resuming a new checkpoint on an older version.

## Questions for the owner

1. Is an error right for a helper that repeats a call, given that it ends runs that main lets continue?
2. Should an old checkpoint resume with the name check, or be refused?

## Files, largest diff first

- `tests/agency-js/leftover-frame/` (new)
- `lib/runtime/state/stateStack.ts` and its tests
- `lib/runtime/runner.ts` and its tests
- `docs/dev/runtime/interrupts.md`, `docs/misc/stateStack.md`, `docs/site/guide/ts-helpers.md`
- `lib/runtime/state/schemas.ts`, `lib/runtime/state/checkpointPatch/fieldKinds.ts`
- `lib/runtime/node.ts` (`setupFunction`), `lib/runtime/argOverrides.ts`
- `lib/stdlib/agentReplSession.ts`, and the comment in `lib/stdlib/cli.ts`
