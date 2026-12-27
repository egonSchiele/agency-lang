# Review: a resumed call must get its own saved frame (issue #1726), fourth version

Plan reviewed: `2026-12-27-leftover-frame.md`, at commit `6f17aebe4`. The review of the third version is kept beside this file as `2026-12-27-leftover-frame-review-v3.md`. It was never committed, so I copied it before writing this one. The review of the first version is this file at commit `9ae9162df`.

**PR 1 is ready to build. PR 2 needs four corrections to the plan's text, and none of them changes the design.**

The three must-fix items from the last review are all answered, and I agree with each answer. Keeping the saved argument when it differs is simpler than what I proposed, and it needs no extra copy of the arguments.

The four corrections for PR 2:

1. The table under rule 2 lists two shapes that are not errors, and the error message describes the wrong condition.
2. Rule 3 has to cover blocks. A block stores its arguments in its own generated code.
3. The REPL paragraph leaves out three details of `_sessionOnSubmit` that decide whether `agency agent --continue` prints the last reply twice.
4. The reason given for not refusing at the raise holds for `Promise.all` only.

I also suggest shipping rule 3 before rule 2, as its own PR. It fixes two bugs on main that carry out an action on the wrong approval, and it does not depend on the REPL change.

I read the code the new version names and ran four small programs on main. Nothing from the plan is built, so statements about behaviour "with the plan" are reasoning from the plan's text and the code.

## What I ran on main

```
def save(what: string): string {
  interrupt("sure?")
  return what
}

def stamp(): string {
  return "s"
}

node catchShape(): any {
  let a = "a"
  let b = "b"
  let r = save(a) catch save(b)
  return r
}

node andShape(): any {
  let ready = true
  let r = ready && save("b")
  return r
}

node argShape(): any {
  let cached: string | null = null
  return save("x ${cached ?? stamp()}")
}
```

| Program | Answers | Result on main |
| --- | --- | --- |
| `catchShape` | reject, then approve | returns `"a"` |
| `andShape` | approve | returns `"b"` |
| `argShape` | approve | fails with "Resume desync: function "stamp" tried to claim the saved state of "save"" |

**`catchShape` is the bug in the issue with no loop and no helper.** The person rejects `save(a)` and approves `save(b)`. On the resume, `save(a)` runs again, takes the saved frame of `save(b)`, skips its interrupt, and returns `"a"`. A rejected call is carried out on an approval given to another call. A handler that rejects `a` is overruled the same way. The plan's table has this shape, so the planner knows about it. It is fixed in PR 2 and not in PR 1.

## PR 1: ready

I have no changes to ask for. Three notes for the build:

- **The comparison works for an item the round changed before it paused.** Take `task.log.push("started")`, then a pause, then `task.log.push("done")`. The saved item and the list's item are the same object when the checkpoint is written, so both are stored with `["started"]` and they compare equal on the resume. The body gets the live item. I reasoned this from the code and did not run it. It is worth one test, because a version that copied the item at the start of the round would fail it.
- **Add a test for a rewind that changes the loop's list.** The plan now says what happens (the round in progress keeps its item) and that `rewind.md` will say so. The test list does not have it.
- **Do not close #1726 with PR 1.** PR 1 fixes the program in the issue. `catchShape` above has the same result, a rejected write carried out, and it waits for PR 2.

## PR 2: corrections to the plan

### 1. Which shapes become an error under rule 2

The table lists `save(a) catch save(b)`, `ready && save(b)` and `x ?? save(b)` as shapes that become an error, and says all of them take the wrong frame on main.

`ready && save(b)` resumes correctly on main (`andShape` above). In the generated code, that call is the only one in its step. Under rule 2 it is call number 0 of its step and takes its own frame. I expect `x ?? save(b)` to compile the same way, since the pass treats both right sides alike. I compiled only the `&&` form.

The condition that fails is narrower: **a step that makes another call before the one that paused.** These are the two shapes of it in code written in Agency:

- `save(a) catch save(b)`. Both calls compile into one step. When `save(a)` fails and `save(b)` pauses, `save(b)` is call number 1.
- `save("x ${cached ?? stamp()}")`. The hoist pass leaves `stamp()` in place, so `stamp` is call number 0 and `save` is call number 1.

The plan says the error "says the step makes more than one call that can pause". In the second shape `stamp` cannot pause. The message should name both functions and say what to do, for example: "`save` paused, and this step called `stamp` before it. Move the first call to its own line."

**Proposed change.** Replace the middle row of the table with these two shapes and reword the message. Keep `andShape` as a test that must still pass.

**A possible fix for `catch` in the compiler.** The left side of `catch` always runs. `hoist-calls.md` lists the fallback of `catch` as a position the pass leaves alone, and says nothing about the left side. In the generated code the left call stays in the same step as the fallback. If the pass gave the left call a statement of its own, each call would be alone in its step, and `save(a) catch save(b)` would resume correctly with no error. I did not check why the pass leaves it there. If it can be lifted, that is better for the person than an error after they approve.

### 2. Rule 3 has to cover blocks

The plan says generated code will pass the arguments to `claimFrameForScope` and use what it returns, and names "the function preamble" in `typescriptBuilder.ts`. A block has its own preamble. This is from the compiled output of a block with one parameter:

```ts
claimFrameForScope(__bstack, "__block_0", "scratch/shapes.agency", __run5.log);
__bstack.args["item"] = item;
```

A block takes a frame and writes the passed argument over the saved one, as a function does. It has no `__takeArgOverrides` line. If only the function preamble changes, a block that resumes still loses a parameter it assigned to.

**Proposed change.** Name both places in the plan, and add a block to the tests: a block that assigns to its parameter, pauses, and reads the parameter.

### 3. The REPL: three details of `_sessionOnSubmit`

The round as one step is the right design. I traced the two pick-ups through it, the restore after an approval and `agency agent --continue` in a new process, and both work. One thing I checked because it could have broken the design: each round calls `status` for the footer, and that call comes after the submit. The paused frame is always under the first call of its round.

Three details are missing. All come from `lib/stdlib/agentReplSession.ts`.

**A resumable scope takes a frame of its own.** `withResumableScope` calls `setupFunction` and `claimFrameForScope`. So the scope inside `_sessionOnSubmit` is a frame on the stack while it runs. Today `_sessionOnSubmit` saves the session after a finished line with `checkpointFor(run)`, and its comment says why the moment matters:

> A line that runs to its end is saved once its Agency frames have returned, so the checkpoint is "the REPL waiting at its prompt". A checkpoint taken inside the line would carry the line's own frame.

If the save stays inside the new scope, every saved session carries the scope's frame, with both steps finished and the reply stored as the first step's result. On `--continue`, the REPL submits an empty line, the scope takes that frame, skips both steps, and returns the stored reply. The REPL prints the last reply a second time.

**Proposed change.** Say in the plan that the checkpoint is taken after the scope has returned.

**`whileWaiting` is a third call.** `_sessionOnSubmit` calls `dispatch`, and then either `whileWaiting` (the line stopped on an approval) or `afterLine`, which is `recordTurn`. The plan names two. `whileWaiting` needs a step too.

**What the round's step returns.** The plan says "the step returns only whether to stop" and also that `s.step` stops storing a result that is `undefined`, so the frame does not grow by one entry per line. A round that returns `false` for "keep going" is stored. The round has to return nothing unless it is stopping.

The plan already makes the REPL change the first task of PR 2 and tests it by hand. Add `--continue` after a finished line to that hand test. The comment above `replResubmit` in `cli.ts` (the pick-up depends on `onSubmit` being the first call) will be out of date and should go.

### 4. Refusing at the raise

The plan declines to refuse at the raise because, with `Promise.all`, "a second call that pauses is legitimate when the first is paused too, and the raise cannot tell the two cases apart."

That is true when the earlier call is still running. In the shapes that cause the error, the earlier call has already returned: a helper that awaits `run.call` in a loop, `save(a) catch save(b)`, and `stamp()` inside an argument. The step's `Run` counts the frames its code takes. If it also counts the ones that have returned, it knows at the raise that this pause can never be resumed.

| At the raise in call number 1 | Can the resume work? | Known at the raise? |
| --- | --- | --- |
| Call 0 has returned | No, never | Yes |
| Call 0 is still running (`Promise.all`) | Only if call 0 pauses too | No |

Refusing in the first row saves the person an approval that cannot be used. A served agent would also stop handing its client an interrupt whose `/resume` always fails. It costs one more counter and one refusal path. A pause that is not a raise (a debugger stop, `pauseSignal`) cannot be refused this way and still gets the error on the resume.

**Proposed change.** Either refuse in the first row, or keep the decision and correct the reason. This is the owner's choice. The plan's current sentence should not stay as it is.

## Suggested: ship rule 3 before rule 2

Two bugs on main carry out an action on the wrong approval, with no loop and no helper:

- `exec` asks about one folder and runs in another (found in the last review).
- `catchShape` above.

Rule 3 fixes the first outright. For the second, the call that takes the wrong frame keeps the saved argument, so it returns `"b"`, which is the call the person approved. Rule 2 is still needed to make it an error.

Rule 3 is rated small. It needs the change to `updateData`, which depends on the overwrite today. From reading the other callers in the list, none of them needs to change for rule 3 alone. In the plan as written it ships behind the REPL change, which the plan calls untried.

Without rule 2, a call can still take another call's frame. With rule 3 it then runs as the call that paused, with that call's arguments. That is safer than main, where it runs with its own arguments on the other call's approval.

**Proposed order.** PR 1 (loops), then rule 3 with `updateData`, then rule 2 with the REPL, `walkMarkdown`, the validators and the guide. Each is based on main.

Neither bug has an issue yet. I have not opened one.

## Smaller points

- **Values a checkpoint cannot bring back whole.** The table has a row for a JavaScript function: the passed one is used. A class instance has the same problem. If one of its fields changed during the pause, the comparison says "differs", and the function gets the saved copy, a plain object with no methods. Today the passed object wins. I suggest the row say: a value the checkpoint cannot bring back whole always uses the passed one.
- **How a handler's calls are told apart.** The plan says calls made by a handler or a callback do not count. For handlers, the runtime already tracks this in `StateStack.executingHandlerEntries` (`interrupts.md`, "No pause inside handlers"). Name it in the plan, and say what marks a callback.
- **A resumable scope is a call under rule 2.** It takes a frame, so it is counted like any other call. A helper that opens two scopes in one step makes two calls. Add a line to the guide.
- **The parameter check's message** tells the person to "check the value with a cast on its own line before the call" (`lib/runtime/paramChecks.ts`). After this change a cast refuses the same validator, so the advice is wrong.
- **Validators that pause in a cast are a removed feature.** `cast-validator-resume` tests it today. List it under Decisions so the owner approves it by name, and put it in the changelog with the note about saved sessions.
- **Where the format number is checked.** A checkpoint has no format number today, so this is a new field. Check it at the restore and not when a checkpoint is read. A trace file is a list of checkpoints, and `agency logs` and the debugger should still open one written before this release.
- **Packages compiled by an older compiler** keep the `exec` kind of bug until they are compiled again. The plan says so. The published packages in this repo should be recompiled in the same release.

## What the fourth version settled

Every item from the last review, with where it stands:

| Item in the last review | Now |
| --- | --- |
| 1. Rule 3 compared with changed arguments | Settled. The saved argument is kept when it differs. |
| 2. The saved `for` item is a copy | Settled. The live item is used when it equals the saved one. |
| 3. The REPL | Settled in design. See correction 3. |
| 4. A call in an argument differs on a resume | Settled by rule 3. See correction 1 for the table. |
| 5. Callers left out | Settled. `walkMarkdown`, `twoPrompts`, both `Promise.all` examples, and three steps in `updateData`. |
| 6. A saved frame nobody takes | Settled. A frame that returns while one called from it waits is the error. |
| 7. Validators and pauses the type checker cannot see | Settled. One runtime rule. |
| 8. The error comes after approval | Answered. See correction 4. |
| 9. Rewind, a shorter `fork` list, `clearIterationLocals`, tests | Settled, apart from the rewind test. |
| 10. Details of rule 2 | Settled. |
| 11. Where rule 3's check lives | Settled. See correction 2 for blocks. |
| 12. Old checkpoints and saved sessions | Settled. |
| 13. Rule 1 on its own first | Done. |

## Checked and found correct

- **`save(a) catch save(b)` compiles to one step with two calls**, and `ready && save(b)` to one step with one call. I read the generated code for both.
- **A block takes a frame** (`setupFunction` and `claimFrameForScope` in its preamble), so rule 2 counts a block the way it counts a function. `walkMarkdown` calling its block once per node is covered.
- **A function passed as an argument** is stored by name and module (`functionRefReviver.ts`), so a block argument compares equal on a resume and the passed one is used.
- **The parameter check** fails with a message when its validator raises an interrupt, as the plan says.
- **`_sessionOnSubmit` is TypeScript** and calls `dispatch`, then `whileWaiting` or `recordTurn`.
- **`_checkpointFitsThisCode`** exists and compares code hashes, so it is the right place for the session check.
- **`tests/agency/substeps/`, `tests/agency-js/agent-repl` and `cast-validator-resume`** exist. PR #1735 is still open.

## Not tested

- Any of the three rules, and the equality rule. Nothing was built.
- The REPL as a resumable scope. I traced it by reading.
- Whether the hoist pass can lift the left side of `catch`.
- Rule 3 shipped without rule 2. The claim that it is safer than main is reasoning.
- A debugger stop inside a handler's call, subprocesses, `race`, handoff functions, and the packages outside `packages/agency-lang`.

I removed my scratch programs from the worktree. This file and the copy of the third-version review are not committed.
