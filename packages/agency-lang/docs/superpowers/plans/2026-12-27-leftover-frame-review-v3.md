# Review: a resumed call must get its own saved frame (issue #1726), third version

Plan reviewed: `2026-12-27-leftover-frame.md`, at commit `937e6334f`. The review of the first version is this file at commit `9ae9162df`.

**The plan is not ready to build.** The diagnosis is right, the three rules are the right three, and this version is much easier to follow than the first. Three things have to change first:

1. Rule 3 compares the passed arguments with `frame.args`. A function can change `frame.args`, and the stdlib `exec` does. Rule 3 as written refuses to resume it.
2. Rule 1 saves the `for` item in the frame. After a resume the body then works on a copy, and its changes no longer reach the list.
3. The REPL change does not work the way the plan describes it.

Must-fix 1 also uncovered a bug on main that is not in the plan: `exec` asks a person about one folder and, once approved, runs in another.

I read the runtime code the plan names and ran small programs on main. I built none of the three rules, so every statement below about "with the plan" is reasoning from the plan's text and the code.

## Must fix

### 1. Rule 3 compares with arguments the function has already changed

This is `exec` in `stdlib/shell.agency`, shortened:

```
export def exec(command: string, args: string[] = [], cwd: string = "", ...) {
  if (useAgentCwd) {
    cwd = applyAgentCwd(cwd)
  }
  cwd = _absoluteCwd(cwd)
  return interrupt std::exec("Are you sure you want to run this command?", { command: command, cwd: cwd, ... })
  return _exec(command, args, cwd, ...)
}
```

An assignment to a parameter writes the frame's argument. The generated code for `cwd = ...` is `__stack.args.cwd = ...`. So when `exec` pauses, the saved frame holds the absolute folder, and the caller still passes `""` on the resume.

Rule 3 says the passed arguments "are compared with the ones in the frame". Here they differ, so every resume of `exec` with a relative `cwd` ends in the new error. The plan says "for a call written in Agency this never fires". It fires for any function that assigns to a parameter before it pauses. The stdlib does this often: `shell.agency` alone has 8 lines of the form `cwd = applyAgentCwd(cwd)` or `dir = applyAgentCwd(dir)`. I checked only `exec` by running it.

**The same code line has a bug on main today.** On a resume the function preamble runs `__stack.args["cwd"] = cwd` with the passed value, and the two assignments are skipped because their steps are finished. I ran this on main:

```
node runInSub(): any {
  setAgentCwd("sub")
  return exec("pwd", [], "", useAgentCwd: true)
}
```

| Step | Result on main |
| --- | --- |
| The person is asked | `cwd` is `.../t1/sub` |
| The person approves | `pwd` prints `.../t1` |

The comment above the assignment in `exec` says the question and `_exec` "cannot disagree". After a resume they do. This is the kind of bug the plan is about: the action runs on an approval given to something else. It needs no loop and no helper. A shorter program shows the same thing: a function that runs `what = "normalized ${what}"`, pauses, and returns `what` gives back `"draft"` on main where it should give `"normalized draft"`.

Two more things change `frame.args` and would trip rule 3 as written:

- **A resume that overrides an argument.** `respondToInterrupts(..., { overrides: { args } })`, `agency resume --arg`, and a `setArg` edit all write the new value into the checkpoint's frame (`fromOverrides` in `lib/runtime/state/checkpointPatch/index.ts`). The caller passes the old value, so the comparison fails before `__takeArgOverrides` runs. The plan's reasoning holds only for `restore(cp, { args })` inside a program, which queues the override and leaves the frame alone. That is the only case in the test list.
- **A function that changes a list it was given.** `gather([])` where `gather` runs `found.push("seen")` and then pauses. The frame holds `["seen"]` and the caller passes `[]` again.

**Proposed change.** Treat the frame's arguments as state of the function, and keep a separate note of what the call was given.

- When a function assigns to a parameter, the frame first keeps the value the call was given, under that parameter's name. The compiler knows which statements these are. A `setArg` edit and a resume override do the same.
- When a call takes a saved frame, compare each passed argument with the kept value if there is one, and with `frame.args` if there is none. A difference is the error.
- When they match, leave a parameter that has a kept value alone. Write the passed value for the others, as today, so an object shared with the caller stays shared.

This keeps checkpoints the same size for functions that never assign to a parameter. It fixes the `exec` bug, it lets a resume override an argument, and the second version's rule about restarting the function is still not needed.

The list case stays an error under this change, because the kept value and the list are the same object. Closing it needs a copy of every argument at every call. I would document it as a limit next to the one for plain JavaScript functions. This is a cost the owner should choose.

Add tests for all four: `exec` with a relative `cwd`, the reassigned parameter, `overrides.args` on `respondToInterrupts`, and a `setArg` edit. Correct "this never fires" in the plan.

### 2. Rule 1's saved item is a copy, so changes to it no longer reach the list

I ran these two on main. Each pauses once and is approved.

```
node forAliasPush(): any {
  let tasks = [{ name: "a", log: [] }, { name: "b", log: [] }]
  for (task in tasks) {
    if (task.name == "b") {
      interrupt("sure?")
    }
    task.log.push("done")
  }
  return tasks
}

node localAliasPush(): any {
  let tasks = [{ name: "a", log: [] }]
  let first = tasks[0]
  interrupt("sure?")
  first.log.push("done")
  return tasks
}
```

| Program | Returned on main |
| --- | --- |
| `forAliasPush` | both tasks have `log: ["done"]` |
| `localAliasPush` | the task has `log: []` |

A value kept in a frame local comes back from a checkpoint as a separate object. The `for` item is correct today only because the runner reads `iterable[i]` from the list again on the resume. Rule 1 saves the item in the frame, so `forAliasPush` would start to behave like `localAliasPush`: after a resume, the round's changes to its item are lost, with no error. "For each task, ask, then record the result on the task" is a common loop.

**Proposed change.** Save the item, and on a resume compare it with `iterable[i]`:

- If they are the same in the form a checkpoint stores, hand the body `iterable[i]`. The link to the list is kept.
- If they differ, or the list is now too short, hand the body the saved item.

Do the same for the second loop variable, which is the index of a list or the value at a record's key. The plan mentions only the item. Add `forAliasPush` to the tests.

### 3. The REPL change does not work as the plan describes it

The plan says "the loop runs inside `agency.withResumableScope`, and each line is one `s.step`." The way `withResumableScope` works (`lib/runtime/resumableScope.ts`) gets in the way.

**Step ids start at 0 every time the scope runs.** `s.step` numbers its calls 0, 1, 2 in call order, and skips a call whose id is below the saved counter. Suppose the session paused in step 6. After the restore the REPL starts again, and its first six `s.step` calls have ids 0 to 5, so they are skipped. Those are the resubmitted line and the next five lines the person types. The sixth typed line then runs as step 6 and is handed the paused line's frame, which rule 3 refuses.

It can work if the whole round is inside the step, including the read of the line. The REPL then makes six calls that do nothing and reaches step 6, which runs again and takes the resubmitted line. The plan has to say this, because it decides where `askLine`, the palette, and `/paste` go.

**Each step keeps its return value in the frame.** `s.step` stores the value under `__scope_step_<id>` for the rest of the scope. One entry per line would be in every checkpoint of the session, and `agency agent` writes a checkpoint after every line. The step must return only what the loop needs, such as whether to stop, and never the reply.

**`_sessionOnSubmit` makes two Agency calls per line**, `dispatch` and then `recordTurn` (`lib/stdlib/agentReplSession.ts`). A pause in `recordTurn` would be the second call of its step, which rule 2 refuses. I did not check whether anything in `recordTurn` can pause.

The plan's fallback is to move the loop into Agency and keep "read one line" in TypeScript. That design has none of these three problems. Rule 1 re-enters the round, the line is a local that comes back from the checkpoint, and the resubmit slot may no longer be needed. It is a larger change to `cli.ts`.

**Proposed change.** Decide between the two with a small spike before the plan is approved, and write the chosen design into the plan. The REPL is the most used program that depends on this, and the plan already calls it the largest unknown. `docs/dev/agents/agent-sessions.md` describes the pick-up in steps 1 to 4 and needs the same update.

## Should fix

### 4. A call written in Agency can pass a different argument on a resume

```
node callInArg(): string {
  let cached: string | null = null
  return label("x ${cached ?? tick()}")
}
```

`tick()` is a TypeScript counter, and `label` pauses and returns its argument. On main this returns `"x 2"`: the hoist pass leaves the right side of `??` in place, so `tick()` runs again on the resume. With rule 3 this call is an error.

An error is acceptable here. The argument really did change. But it is a second reason "this never fires" is wrong, and the person who meets it wrote no helper. Add the shape to the table under rule 2, make the error name the argument that differed, and add a test. The right sides of `&&`, `||` and `??`, and the fallback of `catch`, are the positions this can happen in.

### 5. Callers and examples the plan leaves out

The plan says no caller is exempt and lists three that change. These have the same shape and are not listed:

- **`walkMarkdown`** (`lib/stdlib/markdown.ts`) calls the block once per node from a TypeScript loop. The plan's table lists it as a shape that becomes an error. It is a stdlib function, and a block that writes a file per heading can pause on any node. It should change the way the REPL and `updateData` do, or the plan should say why it does not.
- **The guide's own resumable scope example** (`docs/site/guide/ts-helpers.md`, "Pairing with `agency.llm` and interrupts"). One `s.step` runs `Promise.all(claims.map((c) => verifyClaim(c)))`, and the text says a pause in the third call resumes at the third. `agency.llm` takes a frame, so under rule 2 that resume is refused. The "Side-by-side" example below it is the same.
- **`twoPrompts`** in the same guide makes two `agency.llm` calls in one step. The first review asked for it to change. The plan names only `fakeRepl`.
- **`updateData`** calls the block and then `commit`. Each needs a step of its own, or a pause in `commit` is the second call of its step. The plan puts only the read in a step.

The guide needs one new rule in its determinism list: a step may make one call that can pause.

### 6. The plan does not say what happens to a saved frame nobody takes

The earlier versions had a rule that reported lost work. This version dropped it without saying so. Take a helper that makes the paused call only some of the time. On the resume it does not make the call, and the caller returns. The saved frame is still on the stack.

- If the program makes another call, rule 2 refuses it.
- If it makes none, the run ends as a success and the approved work was never done.
- If it raises an interrupt of its own first, the new checkpoint contains the stale frame.

**Proposed change.** When a frame is released while a saved frame recorded as called from it is still waiting, raise the same error. The check belongs to that one caller's frame, so it cannot fire inside a handler, which was the problem with the old rule. Add a test for the third case.

### 7. The validator rule misses pauses the type checker cannot see

The plan forbids an `interrupt` in a `@validate` function, using the effects the type checker computes. A validator can also stop on a guard trip, an outside pause (`pauseSignal`), or a debugger stop. None of them is an effect in the validator's signature. The same holds for the second call of `save(a) catch save(b)` and for a block that `walkMarkdown` calls.

All of these get the rule 2 error, which is safe. The plan should say so, in place of the claim that a validator can no longer pause.

A parameter check already has a runtime rule for this. A validator that raises there fails the check with a message (`lib/runtime/paramChecks.ts`). Giving a cast the same behaviour would be one rule for every validator, and it may need no new type checker code. I did not try it.

### 8. The error comes after the person has approved

Under rule 2, a pause in the second call of a step can never be resumed. The person is asked, approves, and then the resume fails. The work before the pause is already done.

The frame knows its call number when the checkpoint is made. So the runtime can refuse at the raise. An interrupt that no handler settles, raised from a call that is not the first of its step, would become a rejection with the same message. `interruptWithHandlers` already has `unanswered` for a raise that does not wait for a person. The handlers are still asked first.

With `Promise.all`, two calls of one step can both be paused, and that checkpoint can be resumed, so the refusal must not cover that case. I would ask the planner to consider refusing at the raise and say in the plan which way it went.

### 9. Points from the first review that this version does not answer

- **A rewind that changes a loop's list** (item 7). The second version dropped the saved item when an edit wrote a local. This version does not mention it. With the change in must-fix 2, an edited list would differ from the saved item, and the old item would win. Decide which is wanted, and say so in `rewind.md`.
- **A `fork` whose list got shorter** (item 9). A paused branch disappears with no message. Add it to "What this does not fix".
- **`clearIterationLocals`** (item 12). `interrupts.md` says every new tracking local must be cleared there. Name rule 1's locals so the existing prefixes cover them, or add the prefix.
- **The tests the first review asked for** and the plan did not take: a handler and a callback that call a function while a saved frame waits, a rewind that changes a loop's list, and a `setArg` before a resume.

### 10. Details of rule 2 the plan should pin down

- **What advances the count.** I read it as: each frame taken by the step's own code, and nothing a handler or callback does. If a callback's calls counted, a tool call's number would change on a resume, because callbacks for finished work do not fire again.
- **The first frame on a branch stack.** The plan says each frame's caller is the frame before it. That is not true for the first frame of a fork branch or a tool call, whose caller is on another stack. Those frames already have a stable key, the branch key. Say that they are matched by it and not by a count.
- **Two paused calls on one stack.** With `Promise.all` in a helper, two frames with the same caller can be saved side by side, so the saved frames are not a chain. Say whether a frame is found by its step path and number, or only as the next one waiting.

### 11. Where rule 3's check lives

The plan says all three rules are in the runtime. The arguments are stored by generated code (`__stack.args["what"] = what` in each function's preamble), so the comparison is either a change to the compiler or a move of that line into the runtime. The file list names neither `lib/backends/typescriptBuilder.ts` nor the templates.

It also matters for published packages. A package compiled by an earlier compiler runs on the new runtime (see the comment on `StateStack.pop`). If the check is in generated code, functions in those packages have rule 2 and no rule 3. Putting the check in the runtime avoids that.

### 12. Old checkpoints and saved sessions

- A node's frame and the first frame of a branch have no caller, so "a frame with no `calledFrom`" cannot be the test for an old checkpoint. Say how the two are told apart. A format number on the checkpoint would do it.
- Every saved `agency agent` session is a checkpoint, so all of them end with this release. `resumeSession` already checks whether a session's code has changed (`_checkpointFitsThisCode`) and prints one line when it has. That check should also catch an old-format checkpoint, so `--continue` prints the same line and does not fail with the new error. I did not check Perry's saved runs.

### 13. Ship rule 1 on its own first

Rule 1 fixes the program in the issue, the plan rates it small, and it depends on nothing else here. Rules 2 and 3 carry the REPL, `updateData`, the validator check, the guide, and the open questions above. Two PRs, each based on main, would put the fix for #1726 in days and let the larger change be reviewed by itself.

The effort ratings need another look. Rule 3 is rated small. With the kept argument values from must-fix 1 it is medium. Rule 2 is rated medium, and the callers it forces to change are most of the work in this plan.

## Smaller points

- "Today a condition with a side effect runs again on each resume." `hoist-calls.md` says a `while` condition that contains a call is already rewritten so that it does not. The benefit of rule 1 is the re-entry.
- "Every case fails on main." Two of the listed cases pass on main by design: `restore(cp, { args })` and `agent-repl`.
- The two caller changes and the validator check have no effort and impact ratings.
- The test list is one agency-js test with about a dozen cases in one compiled file. That adds well under 1% to CI for a path every paused program takes. I have no objection to its size.

## Checked and found correct

- **The example.** It compiles as written. On main it writes `draft 1` and `secret`, never `draft 2`, and the handler is not asked about `secret`.
- **The two causes.** `Runner.whileLoop` asks the condition before it compares round numbers (`runner.ts`, lines 1173 to 1179). `getNewState` hands out the next saved frame to whoever asks (`stateStack.ts`, line 1076), and `claimFrameForScope` checks only the name and module.
- **The `for` item is a parameter of the round's callback** and is not in the frame.
- **`restore(cp, { args })` inside a program** queues the override and leaves the frame's arguments alone (`applyRestoreSignal` in `resumeSetup.ts`), so the plan's reasoning holds for that one path.
- **A call in a parameter default does not parse**, so a default cannot differ between runs.
- **`updateData`'s promise is unsound**, as the plan says. The block's first half has run on the old object when the new one arrives.
- **The first review's items 1, 3, 4, 5, 6 and 10** are taken up. Dropping the rule that kept saved arguments removes the three patches the second version needed.
- **Names.** `calledFrom` is the only new name, and it is built from the existing `callsite`.
- **PR #1735 and issues #1726 and #1749** are open, as the plan says.

## Found on main while testing

Both are on main today and neither depends on this plan.

1. **`exec` runs in a folder the person was not asked about.** See must-fix 1. It affects any function that assigns to a parameter and then pauses, when the interrupt goes to a person. It should have its own issue whether or not this plan fixes it.
2. **Setting a field on a `for` item crashes.**

   ```
   for (task in tasks) {
     task.done = true
   }
   ```

   This fails with "Cannot set properties of undefined (setting 'done')", with no interrupt involved. The assignment compiles to `__stack.locals.task.done = true`, and the loop variable is a parameter of the callback, not a frame local. `task.log.push("done")` works.

## Not tested

- Any of the three rules. Nothing was built.
- The REPL in a resumable scope, and the loop moved into Agency.
- The proposed changes in must-fix 1 and 2, and in items 6, 7 and 8.
- Subprocesses, `race`, handoff functions, and the packages outside `packages/agency-lang`.
- Whether a real guard trip inside a validator reaches the rule 2 error. I reasoned from the code.

I removed my scratch programs from the worktree. This file is not committed.
