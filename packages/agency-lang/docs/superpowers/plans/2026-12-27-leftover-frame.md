# A resumed call must get its own saved frame (issue #1726)

**Problem.** After a resume, a call can take the saved frame of a different call. It skips its own `raise` and runs on an approval given to something else, so a handler is never asked. No checkpoint is edited, so signing a checkpoint does not help.

**Fix.** Three rules in the runtime, shipped as three PRs, each based on main: the loop rule (PR 1, #1751), then rule 3 with `updateData`, then rule 2 with the other callers. A loop goes back into the round it paused in. A saved frame is given only to the call that made it. A resumed function keeps the arguments it paused with. No caller is exempt from any of them.

This is the fourth version, with the corrections from its review (`2026-12-27-leftover-frame-review.md`) applied. The review of the third version is `2026-12-27-leftover-frame-review-v3.md`.

PR 1 does not close #1726. `save(a) catch save(b)` carries out a rejected call on main with no loop, and it waits for rule 2.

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

Two facts cause it:

1. **A `while` checks its condition again on a resume.** `round` is already 2, so the loop is not entered. An `if` does not have this problem, because it saves the branch it took.
2. **Saved frames are handed out in order.** `save("secret")` asks first, and only the function's name is checked.

## One idea used twice

A value that comes back from a checkpoint is a copy. Rules 1 and 3 both have a saved value and a live value for the same thing, and both use this:

> If the live value equals the saved one, in the form a checkpoint stores, use the live value. If it differs, use the saved one.

Using the live value keeps a link that a copy would break. Using the saved one keeps the state the program paused with. The examples are under each rule.

## PR 1: a loop goes back into the round it paused in

Small effort, high impact. This alone fixes the program above, and it depends on nothing else here.

- `whileLoop` saves a tracking local when a round starts and clears it when the round ends. On a resume, a round that had started is entered without asking the condition.
- `loop` (a `for`) does the same, and also saves the round's item and its second variable (the index, or the value at a record's key).
- On a resume the body gets `iterable[i]` when it equals the saved item, and the saved item when it differs or the list is now too short.

Why the comparison. The review ran this on main:

```
for (task in tasks) {
  if (task.name == "b") {
    interrupt("sure?")
  }
  task.log.push("done")
}
```

After the resume, `task.log.push` must reach the object in `tasks`. Handing the body the saved copy would lose the push with no error. The live item is equal here, so the body gets the live one. In `for (item in items) { items = ["secret"]; save(item) }` they differ, so the body gets the saved one.

The new tracking locals are named so `clearIterationLocals` clears them, as `interrupts.md` requires.

A rewind that changes the loop's list takes effect from the next round. The round in progress keeps its item. `rewind.md` will say so.

## PRs 2 and 3: arguments, then frames

Rule 3 ships first, with `updateData`. It fixes `exec` on main, it is small, and it does not depend on the REPL change. Rule 2 ships after it with the REPL, `walkMarkdown`, the validators and the guide.

### Rule 2. A saved frame is given only to the call that made it

Medium effort, high impact. The callers it forces to change are most of the work in this PR.

Every call is made under the `Run` of one step, and that `Run` carries a `callsite` (module, function, step path).

- The step's `Run` counts the frames its own code takes: 0, 1, 2. Runs made from it (`run.call`, `agency.withCallsite`) share the count. Calls made by a handler or a callback do not count, and never take a saved frame.
- A frame records the callsite it was called from and that number, in one field, `calledFrom`.
- `s.step` in a resumable scope runs its function under a `Run` whose step path is the step's id. Today every step of a scope shares one `Run` with an empty step path, so calls in different steps could not be told apart.

On a resume, a call takes a saved frame only when a frame is waiting whose `calledFrom` names this caller, this step path and this number. Two rules cover everything else:

- **A call that matches no waiting frame, while a frame called from the same step is waiting, is an error.** The error names both functions and says what to do: "`save` paused, and this step called `stamp` before it. Move the first call to its own line."
- **A frame that returns while a saved frame called from it is still waiting is the same error.** Without this, a helper that skips the paused call on the resume would end as a success with the approved work never done.

The first frame of a fork branch or a tool call has its caller on another stack. Those are matched by their branch key, as today.

What becomes an error. All of these take the wrong frame, or run finished work twice, on main:

| Shape | Example |
| --- | --- |
| A helper that calls Agency functions more than once in one step | a helper looping over `run.call(save, item)` |
| A step that makes another call before the one that paused | `save(a) catch save(b)`, `save("x ${cached ?? stamp()}")` |
| A pause the type checker cannot see, in a call that is not the first of its step | a guard trip or a debugger stop |

`ready && save(b)` is the only call of its step, so it resumes correctly today and still does. It is a test that must keep passing.

A resumable scope takes a frame, so it counts as a call. A handler's calls are told apart by `StateStack.executingHandlerEntries`, which exists.

**A pause that can never be resumed is refused at the raise.** The step's `Run` also counts the frames that have returned. When a call that is not the first of its step raises an interrupt no handler settles, and an earlier call of the step has already returned, the raise becomes a rejection with the message above. The handlers are still asked first. This saves a person an approval that cannot be used. When the earlier call is still running (`Promise.all`), the raise goes ahead, because the resume works if that call pauses too. A debugger stop or `pauseSignal` cannot be refused this way and gets the error on the resume.

### Rule 3. A resumed function keeps the arguments it paused with

Small effort, high impact. This replaces the third version's comparison that ended in an error.

Today, generated code writes the passed arguments over the saved ones every time a function is entered. The review found what that breaks, on main, with no loop and no helper:

```
export def exec(command: string, args: string[] = [], cwd: string = "", ...) {
  cwd = _absoluteCwd(cwd)
  return interrupt std::exec("Are you sure you want to run this command?", { command: command, cwd: cwd })
  return _exec(command, args, cwd)
}
```

A person is asked about `.../t1/sub`. On the resume the caller passes `""` again, which overwrites the saved folder. The two assignments are finished steps, so they are skipped, and the command runs in `.../t1`.

The new rule, per argument, when a call takes a saved frame: if the passed value equals the saved one, use the passed value. If it differs, keep the saved one.

| Case | Passed | Saved | Used |
| --- | --- | --- | --- |
| `exec` after `cwd = ...` | `""` | the absolute folder | saved |
| A resume that overrides an argument (`overrides.args`, `agency resume --arg`, `setArg`) | the old value | the new value | saved |
| `gather([])` after `found.push("seen")` | `[]` | `["seen"]` | saved |
| `addTo(tasks)`, where `addTo` pushes after the pause | the caller's list | an equal copy | passed, so the push reaches the caller |
| A JavaScript function, a class instance or a block, passed again unchanged | the value | nothing, a plain object with the same fields, or a stand-in | passed, because the two are equal in checkpoint form |
| A record that holds a class instance, after the function changed another field | the caller's record | the changed record, with a plain object for the instance | saved |

`restore(cp, { args })` is applied after this, as today.

The check moves out of generated code into `claimFrameForScope` in the runtime, which every function already calls on entry. Generated code passes it the arguments and uses what it returns. A block has a preamble of its own that writes its arguments the same way, and it changes too.

**Why a difference is not an error.** The third version made it one, to catch a helper that passes a different item on the resume. Two reasons to drop that:

- It refuses correct programs. `exec`, any resume that overrides an argument, and `gather([])` all pass a value that differs from the saved one. Telling those apart from a helper's mistake needs a copy of every argument at every call.
- It catches only one form of the helper's mistake. This helper passes no argument at all and writes the wrong item just the same:

  ```ts
  const item = queue.shift();
  const ok = await run.call(confirm);
  if (ok) write(item);
  ```

The real rule for a helper is the one `ts-helpers.md` already has: code before a call that can pause runs again on a resume, so it must give the same result, or go in an `s.step`. The guide gets this example.

## Callers that change in PR 2

Each depends on behaviour that is going away, and each changes with tools any user has.

- **The REPL** (`lib/stdlib/cli.ts`). I read the loop. It holds the readline interface, the spinner, the Esc key, the palette and the footer in TypeScript variables, so moving the loop into Agency means rebuilding all of that after a restore in a new process. It stays in TypeScript, inside a resumable scope, with **the whole round as one `s.step`, including the read of the line**. After a restore the REPL starts again. The rounds before the paused one are skipped without reading anything, and the paused round runs again and takes the resubmitted line. The step returns only whether to stop.
- **`s.step` no longer stores a result that is `undefined`.** Without this, a session's frame would grow by one entry per line.
- **`_sessionOnSubmit`** (`lib/stdlib/agentReplSession.ts`) calls `dispatch`, and then `whileWaiting` or `recordTurn`. Each becomes a step. The session's checkpoint is taken after the scope has returned. Taken inside it, every saved session would carry the scope's frame, and `agency agent --continue` would print the last reply twice.
- **The REPL round returns nothing unless it is stopping**, so nothing is stored for it. The comment above `replResubmit` goes.
- **`updateData`** (`lib/stdlib/store.ts`). The read, the block and `commit` are three steps. The block resumes with the object it paused with. Before the write, the helper reads the file again and fails with "this key changed while the update waited for an answer" when it differs.
- **`walkMarkdown`** (`lib/stdlib/markdown.ts`). One step per node, so a pause in the block for the third node resumes there and the first two are not run again.
- **Validators.** A parameter check already fails with a message when its validator raises an interrupt (`lib/runtime/paramChecks.ts`). A cast gets the same behaviour. This is one runtime rule for every validator, with no type checker change. `casts/castValidatorOnce.agency` and `cast-validator-resume` are rewritten.
- **The guide** (`docs/site/guide/ts-helpers.md`). `fakeRepl`, `twoPrompts`, and the two examples that run `Promise.all` over `agency.llm` in one step all change to one call per step. The determinism list gains: a step may make one call that can pause.

## Decisions

- **A validator that pauses in a cast is a removed feature.** It goes in the changelog with the note about saved sessions. The parameter check's message stops advising a cast.
- **Old checkpoints are refused by a format number on the checkpoint, checked at the restore.** A trace file written before this release still opens in `agency logs` and the debugger. A node's frame has no caller, so a missing `calledFrom` cannot be the test. `resumeSession`'s existing check (`_checkpointFitsThisCode`) treats an old format the way it treats changed code, so `agency agent --continue` prints its one line and starts fresh. Every saved session ends with this release.
- **A package compiled by an older compiler** gets rules 1 and 2 from the runtime and keeps today's argument behaviour until it is compiled again. The published packages in this repo are recompiled in the same release.
- **`Promise.all` in a helper is documented, not prevented**, as agreed.
- **Frame addresses for checkpoint edits are left alone.**

## What this does not fix

- **Issue #1749.** `agency.interrupt()` in a loop through `run.call` reuses a saved interrupt id. It saves no frame.
- **A `fork` whose list got shorter.** A paused branch disappears with no message.
- **Setting a field on a `for` item crashes** (`task.done = true`), with no interrupt involved. The review found it. It is a compiler bug of its own.
- #1746 and #1748.

## Tests

**PR 1**, in `tests/agency/substeps/`: the example above; a `while` that takes from a queue; `forAliasPush` from the review; the `for` whose list is replaced, and one whose list got shorter.

**PR 2**, one agency-js test, `tests/agency-js/leftover-frame`:

- The example in a tool and in a `fork` branch.
- A helper that loops over `run.call`, and `save(a) catch save(b)`: both end in the error.
- A helper that skips the paused call on the resume: the error, including when it raises an interrupt of its own first.
- A handler and a callback that call a function while a saved frame waits: they get a new frame.
- `exec` with a relative `cwd`, a reassigned parameter, `gather([])`, `addTo(tasks)`.
- `overrides.args` on `respondToInterrupts`, a `setArg` edit, and `restore(cp, { args })`.
- An old checkpoint is refused.
- `updateData` when the key changed during the pause and when it did not. `walkMarkdown` pausing on its third node.
- `agent-repl` keeps passing, with a new case that pauses on the third line.

## Risks

- **Nothing in this version is built.** The first two rules ran as a prototype for earlier versions. The equality rule, the REPL in a scope, and the other caller changes have not run.
- **The REPL.** A round as one step has not been tried. The first task of PR 2 is that change alone, tested by hand in `agency agent` before anything else is built on it.
- **Open PR #1735** edits the same runner code, and its `lastRound` test expects the loop to skip its last round. Whichever merges second updates it.
- **Comparing arguments costs one serialization per argument of each resumed frame.** It runs only on a resume, never on an ordinary call.

## Files, largest diff first

PR 1: `lib/runtime/runner.ts` and its tests, `tests/agency/substeps/`, `docs/dev/runtime/interrupts.md`, `rewind.md`.

PR 2:

- `tests/agency-js/leftover-frame/` (new)
- `lib/stdlib/cli.ts`, `lib/stdlib/agentReplSession.ts`
- `lib/runtime/state/stateStack.ts`, `schemas.ts` and their tests
- `lib/stdlib/store.ts`, `lib/stdlib/markdown.ts`
- `lib/runtime/resumableScope.ts`, `asyncContext.ts`, `call.ts`
- `lib/backends/typescriptBuilder.ts` (the function preamble)
- `lib/runtime/validateChain.ts`
- `docs/site/guide/ts-helpers.md`, `docs/dev/agents/agent-sessions.md`, `stateStack.md`, `hoist-calls.md`, `validation-annotations.md`, the `std::store` docstring
