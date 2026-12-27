# A resumed call must get its own saved frame (issue #1726)

**Problem.** After a resume, a call can take the saved frame of a different call. It skips its own `raise` and runs on an approval given to something else, so a handler is never asked. No checkpoint is edited, so signing a checkpoint does not help.

**Fix.** Three rules, all in the runtime. A loop goes back into the round it paused in. A saved frame is given only to the call that made it. A call that takes a saved frame must pass the arguments the frame was saved with. Anything else is an error. No caller is exempt from any of the three.

This is the third version. The first two are in git history with the review that broke the first one (`2026-12-27-leftover-frame-review.md`). This version is smaller: it drops every rule that existed only to patch another rule.

## What goes wrong today

```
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
  } with (writeRequest) {
    if (writeRequest.effect != "demo::write") {
      return propagate()
    }
    if (writeRequest.data.what == "secret") {
      return reject()
    }
    return approve()
  }
}
```

The run pauses at `interrupt("sure?")` inside `save("draft 2")`. A person approves. Main then prints `WROTE secret`, and the handler is never asked about `secret`.

Two facts in the runtime cause it:

1. **A `while` checks its condition again on a resume.** `Runner.whileLoop` saves only the number of finished rounds (`__iteration_<step>`). It saves nothing that says a round is in progress. `round` is already 2, so `round < 2` is false and the loop is not entered. An `if` does not have this problem: `Runner.ifElse` saves the branch it took in `__condbranch_<step>` and never asks the condition again.
2. **Saved frames are handed out in order.** `StateStack.getNewState` gives the next saved frame to whichever call asks first. `claimFrameForScope` checks only the function's name and module. `save("secret")` asks first, and its name matches.

## The three rules

### 1. A loop goes back into the round it paused in

Small effort, high impact.

- `whileLoop` saves a tracking local when a round starts, and clears it when the round ends, the way `__condbranch_` works for `if`. On a resume, a round that had started is entered without asking the condition.
- `loop` (a `for`) does the same and also saves that round's item. Today the item is `iterable[i]` read again from the list, and it is not in the frame at all. I confirmed this in generated code: `item` is a parameter of the round's callback.
- The condition is no longer run once for every skipped round. Today a condition with a side effect runs again on each resume.

With this rule alone the example is correct: `save("draft 2")` gets its own frame back, and `save("secret")` is a fresh call that the handler rejects.

### 2. A saved frame is given only to the call that made it

Medium effort, high impact.

Every call is already made under the `Run` of one step, and that `Run` already carries a `callsite` (module, function, step path). Two additions:

- The step's `Run` counts the calls made under it: 0, 1, 2. Runs made from it (`run.call`, `agency.withCallsite`, `Promise.all`) share the count.
- A frame records the callsite it was called from and that call number. This is one field on a frame, `calledFrom`, built from a concept that exists.

On a resume, the saved frames of one stack are a chain: each frame's caller is the frame before it. So when the caller makes a call and a saved frame is waiting below it, `getNewState` gives that frame only if the step path and call number are the ones recorded. If they differ, the resume ends with an error that names the function and says the statement makes more than one call that can pause.

Calls made while a handler or a callback runs never take a saved frame. A handler never pauses, so no saved frame can belong to one.

What this turns into an error, all of which are wrong-frame bugs on main today:

| Shape | Example |
| --- | --- |
| A TypeScript helper that calls an Agency function more than once | a helper looping over `run.call(save, item)` |
| A call in a position that may not run | `save(a) catch save(b)`, `ready && save(b)` |
| The runtime calling one function per element | `walkMarkdown`'s block |

`docs/dev/compiler/hoist-calls.md` already lists the second row as shapes that "can still desync". The name check was meant to catch them, and it cannot tell two calls to one function apart.

### 3. A call that takes a saved frame must pass the saved arguments

Small effort, high impact. One rule for every call, written in Agency or made by a helper.

When a call takes a saved frame, the arguments it passes are compared with the ones in the frame, in the form a checkpoint stores. A difference is an error.

For a call written in Agency this never fires. I checked the generated code: a step's arguments are built only from the frame's locals, from globals, and from `__hoist_` locals that hold the results of calls already made. All three are restored from the checkpoint, so the values are the same. The one exception was the `for` item, which rule 1 now saves.

For a helper it can fire, because a helper can read state the checkpoint does not hold:

```ts
const item = queue.shift();
await run.call(save, item);   // a different item on the resume
```

**`restore(cp, { args })` keeps working.** Generated code stores the passed arguments, and only then applies the override (`__takeArgOverrides`). The comparison runs on the passed arguments, before the override. A person who restores with a changed argument after an approval has changed the program, and that risk is theirs. The plan adds nothing for it.

**One limit, to document.** A value a checkpoint cannot hold, such as a plain JavaScript function, is not in the frame, so it cannot be compared. `ts-helpers.md` will say to pass plain data to a function that asks for approval.

## Callers that must change

Neither gets an exemption. Each depends today on the behaviour being removed, and each changes to follow the rules with tools any user has.

- **The REPL** (`lib/stdlib/cli.ts`). Its comment says: "The pick-up depends on `onSubmit` being the first Agency function the REPL calls after it starts. The saved frames are handed to the next frames pushed." It is a TypeScript loop that calls `onSubmit` once per line, which is the helper shape in rule 2. Change: the loop runs inside `agency.withResumableScope`, and each line is one `s.step`. The line's call then has the same step path and call number after a resume. The resubmit slot stays, because the line still has to be submitted again without being read.
- **`updateData`** (`lib/stdlib/store.ts`). Today it reads the file again after a pause and gives the paused block the new object, which rule 3 refuses. Change: the read is a step in a resumable scope, so the block resumes with the object it paused with. Before the write, the helper reads the file once more. If it differs from what the block was given, the update fails with "this key changed while the update waited for an answer". The docstring's promise that the block sees the latest object after a pause is removed. That promise was unsound: the first half of the block had already run on the old object.
- **Validators.** A `@validate` function may no longer raise an interrupt. The type checker already knows which effects each function raises (`interruptEffectsByFunction`), and `finalizeChecks.ts` is an existing check of the same kind. `x as T!` with a validator that pauses is removed from `validation-annotations.md`, and `casts/castValidatorOnce.agency` and `cast-validator-resume` are deleted or rewritten.

## Decisions

- **Old checkpoints are refused.** A frame with no `calledFrom` cannot be matched. The error says to run the program again. The owner has agreed.
- **A mismatch is an error, never a second question.** Asking the handler again was tried: when the repeated call paused too, the next resume crashed.
- **No rule about "keeping" saved arguments.** The earlier versions kept the saved value when it differed from the passed one. That broke `restore(cp, { args })`, and the patch for that needed a way to mark changes, a rule to restart the function, and a rule to refuse some edits. Rule 3 as a comparison needs none of them.
- **A helper that makes calls at once is documented, not prevented.** With `Promise.all`, an approved call can finish its write before another call raises the error. No unapproved write happens. `ts-helpers.md` gets a note.
- **Frame addresses for checkpoint edits are left alone.** `checkpointPatch/addresses.ts` finds a frame by branch path and position. It could later use `calledFrom`. This plan does not change it.

## What this does not fix

- **Issue #1749.** `agency.interrupt()` in a loop through `run.call` reuses a saved interrupt id. It saves no frame, so it needs its own fix, and it should be next.
- **A JavaScript value that a checkpoint cannot hold** is not compared (rule 3's limit).
- #1746 and #1748 are separate.

## Tests

One new agency-js test, `tests/agency-js/leftover-frame`, records what each handler was asked and what was written. Every case fails on main.

- The example above in a node, in a tool, and in a `fork` branch.
- A `while` that takes from a queue and pauses on the last item.
- `for (item in items) { items = ["secret"]; save(item) }`, and a `for` whose list got shorter.
- A helper that calls `confirm(item)` and writes when it returns `true`: one at a time, with `Promise.all`, and with `withCallsite`. This is the case that broke the first design.
- A helper that passes a different item on the resume.
- `save(a) catch save(b)`.
- `restore(cp, { args })` still uses the new value (`bangParamOverride` keeps passing).
- An old checkpoint is refused.
- `updateData` when the key changed during the pause, and when it did not.
- The REPL: `agent-repl` keeps passing.

A type checker test covers the validator rule. Unit tests cover the checkpoint schema, which drops fields it does not name.

Docs: `interrupts.md` (its section on asking a loop's condition again is replaced), `stateStack.md`, `hoist-calls.md`, `ts-helpers.md` (`fakeRepl` becomes a resumable scope; notes on `Promise.all` and plain data), `validation-annotations.md`, and the `std::store` docstring.

## Risks

- **The REPL change is the largest unknown.** `withResumableScope` has not been used around a loop that reads the terminal. If a step per line does not fit, the fallback is to move the loop into Agency and keep only "read one line" in TypeScript.
- **Open PR #1735** edits the same runner code, and its `lastRound` test expects the loop to skip its last round. Whichever merges second updates that test.
- **Not yet built.** The first two rules ran as a prototype for the earlier versions. Rule 3 as a comparison, the REPL change, the `updateData` change and the validator check have not been built.

## Files, largest diff first

- `tests/agency-js/leftover-frame/` (new)
- `lib/stdlib/cli.ts`, `lib/stdlib/agentReplSession.ts`
- `lib/runtime/runner.ts` and its tests
- `lib/runtime/state/stateStack.ts`, `schemas.ts` and their tests
- `lib/stdlib/store.ts`, `stdlib/store.agency`
- `lib/typeChecker/` (the validator check), `lib/runtime/validateChain.ts`
- `lib/runtime/asyncContext.ts`, `call.ts`
- The docs listed above
