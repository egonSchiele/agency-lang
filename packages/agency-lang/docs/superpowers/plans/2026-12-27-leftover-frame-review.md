# Review: a resumed call must get its own saved frame (issue #1726)

Plan reviewed: `2026-12-27-leftover-frame.md`, at commit `4c2fb33ed`.

**The plan is not ready to build.** The diagnosis is right, and rule 1 fixes the example in the issue. With all five rules on, I still got `secret` written after the handler had rejected it, in five kinds of program: a helper that uses `Promise.all`, a helper that uses `withCallsite`, a JavaScript value that JSON cannot hold, an old checkpoint, and a helper that raises its own interrupt. The guide shows the first two. The rules also break `restore(cp, { args })`, and an existing test fails because of it.

The largest hole has a small fix, which I tried and which worked (must-fix 1).

I ran the planner's prototype with all rules on (`P1726=ABCR`) and compared it with main. In every program below, a handler rejects `secret` and a person approves only the draft.

## Must fix

### 1. Rule 3 counts calls in the wrong place, so `secret` is still written

This helper asks for each item, and writes when the answer is yes:

```js
export async function writeAll(items, confirm) {
  const run = agency.current();
  const all = await Promise.all(items.map(async (item) => {
    const ok = await run.call(confirm, item);
    if (Array.isArray(ok)) return ok;   // interrupts: pass them up
    if (ok === true) write(item);
    return [];
  }));
  const paused = all.flat();
  return paused.length ? paused : "ok";
}
```

`confirm` is an Agency function that raises `demo::write`, returns `false` if that is rejected, then runs `interrupt("sure?")` and returns `true`. The items are `["secret", "draft"]`.

| Step | What happened with all rules on |
| --- | --- |
| First run | The handler rejects `secret`. The person is asked about `draft`. |
| The person approves `draft` | `secret` is written. |

On the resume, `confirm("secret")` takes the frame of `confirm("draft")` and returns that frame's `true`. Rule 2 cannot help here. The arguments stay with the frame, and the answer goes to the wrong caller.

**Why the check passes.** The prototype keeps the count on whichever frame is on top of the stack. During the first run, `confirm("secret")` is still on the stack when `confirm("draft")` is called. So the draft call is counted as the first call made by the frame of `confirm("secret")`. Both calls are recorded as "call 1 of step 1.0", and they match.

**`agency.withCallsite` has the same hole without `Promise.all`.** The count restarts whenever the callsite object changes, and `withCallsite` installs a new object. A helper that wraps each item in `withCallsite` gives every call the number 1. It wrote `secret` with an interrupt and also with a host pause.

The guide shows both shapes: `Promise.all` over `run.call` at `docs/site/guide/ts-helpers.md:127`, and `withCallsite` for dividing a helper into substeps at lines 307 to 321. The plan lists `Promise.all` as not tested. It does not mention `withCallsite`.

**Proposed change.** Keep the count on the `Run` that `Runner.runInScope` makes for each step. Every call a step makes then shares one count, whatever is on the stack and whatever the callsite is. The REPL change in rule 5 sets a new count itself and does not depend on `withCallsite` restarting it.

I made this change on top of the prototype. Both helpers then got the "Resume refused" error and `secret` was not written. The node, `fork`, and changed-list cases still finished correctly. So did `agent-repl`, `resume-callbacks`, `restore-loop-after-resume`, `rewind-with-edits`, and `cast-validator-resume`.

### 2. Rule 2 undoes `restore(cp, { args })`

```
def plan(what: string): string {
  const cp = checkpoint()
  if (firstTime()) {
    restore(cp, { args: { what: "second" } })
  }
  return what
}
```

`plan("first")` returns `"second"` on main and `"first"` with the rules on. No message says the new argument was dropped.

Generated code stores the arguments, calls `__takeArgOverrides`, then builds the `Runner`. Rule 2 puts the saved arguments back in the `Runner` constructor, so it writes over the override.

`tests/agency/validation/bangParamOverride.agency` already covers this. It passes 2 of 2 on main and **fails 2 of 2 with the rules on**. The plan's list of passing tests did not include it. `result-retry-new-args`, which has a similar name, is marked `skip` and runs no cases.

**Proposed change.** `__takeArgOverrides` should remove each name it overrides from the saved arguments. The plan lists `argOverrides.ts` as a file to change and never says why, so it should state this. I did not test this change. Add `bangParamOverride` and a case with a plain parameter to the test list.

### 3. A changed JavaScript value still gets the old approval

Rule 2 compares the JSON of the saved and passed arguments, and uses the passed one when they match. Some values look the same in JSON when they are different. Two examples wrote `secret` with all rules on:

- A plain JavaScript function. The helper runs `const item = queue.shift()` and then `run.call(save, () => item)`. JSON has no functions, so both sides are equal.
- A class instance with a private field. Both sides are `{}`.

The call has the same step and the same number, so rule 3 passes too.

I do not see a safe automatic answer. Refusing these values would break helpers that pass a live object on purpose. **Proposed change:** remove the claim that rules 2 and 3 "make the class impossible". Name this gap in the plan and in `ts-helpers.md`, with the advice to pass plain data to a function that asks for approval. The owner should accept the gap knowingly.

### 4. Old checkpoints can still write `secret`

The plan says "no old checkpoint wrote `secret` in my runs". One did in mine. The program is the `confirm` helper from item 1 as an ordinary `for` loop with `await`. I removed `calledFrom` and the saved rounds from the checkpoint to imitate one made by main. The first resume wrote `secret`. With a new checkpoint, the same program is refused.

**Proposed change.** Correct the sentence, and put the real choice to the owner:

- **Refuse old checkpoints**, with an error that says to run the program again. This closes the hole. It also ends every pause that is open at the time of the upgrade, including safe ones.
- **Accept them.** They are no less safe than they are today, and the hole stays open for as long as old checkpoints exist.

I recommend refusing. The repo's rule is that a handler must never be skipped, and an old frame gives no way to tell which call made it.

### 5. A TypeScript helper that raises its own interrupt has the same bug

`agency.interrupt()` saves its id under `__interrupt_<stepPath>` (`lib/runtime/agencyInterrupt.ts`). A guard allows one raise per run, and `run.call` makes a new run, so a loop gets past it:

```js
for (const item of ["secret", "draft"]) {
  await run.call(() => saveTs(item));   // saveTs raises, then writes
}
```

The handler rejects `secret`, and the person approves `draft`. On the resume, the raise for `secret` finds the saved id, gets the approval meant for `draft`, and `secret` is written. This happens on main and with all five rules on.

No saved frame is involved, so a separate fix is reasonable. **Proposed change:** open an issue for it now and name it in the plan's risks. Otherwise a reader will believe this kind of bug is closed. Adding the step's call number to the key may be enough. I did not try that.

## Should fix

### 6. Rule 4 raises its error inside handlers and callbacks

A handler can run while saved frames are still waiting, for example when a helper raises an interrupt and then calls a function that paused. Rule 4 sees the waiting frame when the handler's first statement finishes, and raises an error in the handler. An `onThreadStart` callback that calls a function hits the same error, and its body does not run.

No unapproved write happened in any of these runs. In the handler cases, the handler's own error ended the run. In the callback case, the run went on without the callback's work. The programs are correct, though. Main also fails on them, with "Resume desync".

**Proposed change:** skip rule 4 while a handler or a callback is running, as rule 3 already does. I tried this for handlers. All three handler programs then finished, the handler rejected `secret` again, and only the draft was written.

### 7. A rewind that changes a loop's list is ignored for the current round

Take a program paused in the first round of `for (item in items)`. `rewindFrom(checkpoint, { items: ["edited", "two"] })` asks about `edited` on main. With the rules on it asks about the old item, because rule 1 saved it.

**Proposed change:** when an override or edit writes a local on a frame, drop the saved item of that frame's loops and keep the mark that the round had started. If the plan keeps the current behaviour, `rewind.md` must say so. I did not test this change.

### 8. Editing an argument now takes effect with nobody asked

`docs/dev/runtime/checkpoint-patch.md` says a `setArg` on a tool's frame is lost on resume. In a plain function call, main also ignored the edit. With rule 2 the edit is used: I approved `ok one?`, edited the argument to `edited`, and the program used `edited`.

This is probably what a person who edits an argument wants, and it matches the rule that the checkpoint is the program. It is a change in behaviour on an approved call, so the plan should state it, update that doc, and add a test.

### 9. Rule 4 does not see lost work in a `fork`

In `fork(list)` with two paused branches, a branch shortened `list` to one item. The person approved both branches. Branch one wrote, and branch two disappeared with no message, on main and with the rules on. Rule 4 checks only the current stack, and each branch has its own.

**Proposed change:** when a `fork` resumes with fewer items than it has saved branches, raise the same error. If this is left out, narrow the plan's sentence "Rule 4 reports lost work".

### 10. Some programs with no TypeScript helper will be refused

The plan describes the new error as a problem for helpers. These Agency programs hit it too when a pause lands in the second call:

- `const xs = [...] as Asked[]!`, where `Asked` has a validator that pauses. The runtime calls the validator once per element (`lib/runtime/validateChain.ts`).
- `save(a) catch save(b)`.
- `ready && (save(a) == "x" || save(b) == "x")`.

`walkMarkdown` calls its block once per node, so I expect the same there. I did not run it.

An error is still the right answer. On main the list cast checked the first element again, using the second element's approval. But the error text must fit: `agency.withResumableScope` is no help to someone who wrote a cast. It should name the function and say that the statement calls it more than once and can't be resumed.

### 11. The test list misses what broke

The listed cases are good, and those I ran on main do fail there. They mostly check that a write is not made inside the saved function. None checks an answer that returns to the wrong caller, and that is how item 1 got through. Add:

- The `confirm` helper in three forms: one at a time, with `Promise.all`, and with `withCallsite`.
- `restore(cp, { args })` with a plain parameter.
- A rewind that changes a loop's list, and a `setArg` before a resume.
- A handler and a callback that call a function while a saved frame is waiting.
- A `fork` whose list gets shorter.
- An old checkpoint with the `confirm` helper.

### 12. Smaller points

- `interrupts.md` says every new tracking local must be cleared in `clearIterationLocals` (`runner.ts`, near line 1033). The prototype clears only its own loop's key. I found no failure from this. Add the new prefix there anyway.
- `interrupts.md` explains why a loop checks its condition again for skipped rounds. Rule 1 makes that section wrong.
- The prototype changes how the list of a `for` loop is evaluated, giving it its own step path. The plan does not mention it.

## Answers to the plan's two questions

**Is an error right for a helper that repeats a call?** Yes. In every such program I ran on main, the resume used one call's saved state for another. An error is better than asking the handler again, because the handler would be asked about a call that may have finished its write already. The guide's `fakeRepl` and `twoPrompts` examples must change in the same PR.

**Should an old checkpoint be refused?** I recommend yes. See item 4.

## Checked and found correct

- **The bug on main.** I reproduced the unapproved write in a node, a tool, `fork` branches, a TypeScript helper, and `for (item in items) { items = ["secret"]; save(item) }`. The rules fix all five; the helper gets the error.
- **These shapes were correct with the rules on:** nested loops with `continue` and `break`, `handle` inside a loop, loops inside `parallel`, `async`, recursion, a decorator that calls its block twice, one tool called three times in one reply, `else if` and `match` guards, a value `match`, a list comprehension, pipes, a reassigned parameter, and a reassigned `fork` variable.
- **Two calls on one line** get different numbers.
- **A new process and a recompile.** I paused in one process, recompiled the same source, and resumed in another. The matching call was accepted and the wrong one was refused.
- **No unapproved write came before an error** in the programs that were refused. With `Promise.all`, an approved call can finish its write and the run can still end with the error.
- **The cost does not matter.** Seven runs of each, alternating between the two builds. The machine had other work running.

| Program | Main (median) | Rules on (median) | Change |
| --- | --- | --- | --- |
| 1,000,000 empty `while` rounds | 1222 ms | 1340 ms | 10%, or 0.12 µs a round |
| 300,000 `for` rounds | 338 ms | 353 ms | 4% |
| 100,000 calls | 1006 ms | 1016 ms | 1% |

- **Simpler choices.** I agree with the plan's reasons for not using one rule alone. Rule 2 alone fails for the reason in item 1. I found no smaller set that covers all the shapes.
- **Repo rules.** The plan adds no dynamic imports, maps, sets, or interfaces, and no new name for an existing idea.

## Not tested

- Subprocesses, handoff functions, and `race`. The planner's logs cover `race`.
- `agency resume --arg` from the command line. I tested only `restore(cp, { args })` inside a program.
- Two `agency.llm` calls in one helper.
- Checkpoints made by an actual older version. I removed the new fields from new ones.
- The full Agency suite, and the packages outside `packages/agency-lang`.
- The proposed changes in items 2, 5, 7, and 9.

I removed the prototype and my scratch programs, and rebuilt the worktree with `make`.
