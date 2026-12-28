# Review: a resumed `fork` runs the branches it started (issue #1755)

## Verdict

The rule is right, and it is small. Do not build it exactly as written. The plan's first risk is real: a fork that throws leaves its branches on the frame. That already gives wrong results on main. With the new rule it also starts branches that nobody asked for. The fix is to clear the branches when a fork throws, and it belongs in the same PR.

Three smaller changes are needed: where the count is worked out, one wrong reason in the plan, and the test list.

## How I checked

I wrote scratch programs in the worktree and ran them on the unmodified build. Then I built the plan's rule as a temporary edit and ran them again. A third build also cleared the branches on a throw. A fourth worked out the count too early, for finding 2. I removed all of it, rebuilt, and ran the programs once more. They gave the same results as the first run on main.

A small script approved every question. The checkpoint went through JSON at each pause. `ask(item)` is the function from the plan.

| Program | On main | With the rule |
| --- | --- | --- |
| List gets shorter | `["did a"]`, `b` dropped | both finish |
| List gets longer | asks `write c?`, three results | two questions, two results |
| List gets longer, a handler approves (no pause) | two results | two results |
| List is replaced | correct | correct |
| List becomes `[]` | `[]`, both approved branches dropped | both finish |
| `race`, list becomes `[]`, winner pauses twice | fails, `winner index 1 is out of range` | winner finishes |
| `race`, three items down to one, third wins | fails, `winner index 2 is out of range` | winner finishes |
| `race` in a `for` loop, list shrinks in round one | fails in round one | both rounds finish |
| Fork inside a fork, both lists shrink | one of four writes happens | all four |
| Fork in a `for` loop, three rounds, list shrinks each round | drops one branch in rounds one and two | every branch finishes, and each round starts from the list as it is then |
| The same in a `while` loop | the same loss | the same fix |
| A function with a fork, called twice | drops one branch in each call | correct |
| `fork(list, shared: true)` | drops `b` | correct |
| `fork [takeOne(list, x) for x in list]` | drops `b` | correct |
| The same with an `if` filter | correct | correct |
| One branch finished, one paused twice, one paused once, list shrinks | `["fast a"]`, two branches dropped | all three finish, and the finished one does not run again |
| Two forks in a row, the first shrinks the list | first drops `b` | correct |
| Handler around the fork, raise in the branch past the end | branch `b` never runs | the handler hears it, and its reject holds |
| List item is `null`, and is the one removed | dropped | finishes with `null` |
| A fork that throws inside `try`, then the same fork again | **wrong results** | **worse**, see finding 1 |

I also ran these with the rule and the clearing on a throw in place:

- The 63 test files under `tests/agency/fork` that make no `llm()` call. All passed.
- The unit tests for the runner, `runBatch`, the state folder, rewind and the decision collector. All 610 passed.

## Findings

### 1. A fork that throws leaves its branches behind (must fix in this PR)

`Runner.fork` calls `popBranches()` only when the fork succeeds. `try fork(...)` catches the throw in the same function, so the branches stay on the frame. The next round of a loop uses the same branch keys and finds them.

```
node main() {
  let all = []
  for (texts in [["1", "bad"], ["2", "3"]]) {
    const result = try fork(texts) as text {
      return JSON.parse(text)
    }
    if (isSuccess(result)) {
      all.push(result.value)
    } else {
      all.push("failed")
    }
  }
  return all
}
```

Round one throws on `"bad"`. Round two has no bad text and should give `[2, 3]`. On main the program returns `["failed", [1, 3]]`. The `1` is round one's result, returned in round two. No pause is involved. I ran this as a `.test.json` on main, and it fails there.

The new rule makes this worse, because the old branches now decide the count. I ran a version with the list `["a", "b", "c"]` in round one and `["x"]` in round two. Branch `c` throws in round one. Each branch returns its item followed by the round number:

| Program | On main, round two | With the rule, round two |
| --- | --- | --- |
| Branches return at once | `["a1"]` | `["a1", "b1", "undefined2"]` |
| Branches ask first | asks `write x2?` | asks `write x2?`, `write undefined2?`, `write undefined2?` |

In the second row, a person is asked to approve writes for items that do not exist. Main gets that program right today, so this would be a new bug.

`race` has the same problem on main. After a caught throw, the next race over `["x"]` returned `null` and never asked its question.

**Change:** clear the branches when the fork throws.

```ts
      this.frame.popBranches();
    } catch (error) {
      // `try fork(...)` can reach this fork again on the same frame.
      this.frame.popBranches();
      throw error;
    } finally {
```

I ran five programs of this shape with this added, and all gave the right answer, including the `race`. Their throw came from a TypeScript function. I wrote the `JSON.parse` program above later and ran it only on main. An interrupt is returned and not thrown, so a paused fork keeps its branches.

Checking `frame.resumed` before counting would not be enough. Round two can itself pause, and its checkpoint then holds round one's branches too. I saw that on main: the checkpoint held positions 0, 1 and 2 for a fork over one item.

### 2. The place the count is worked out matters

The plan says the keys look like `fork_1_0`. The real keys are like this:

```
fork_2.2_2_0
fork_3.0.0_0_1
```

`forkBranchKey` reads `this.path`, and `Runner.fork` does `this.path.push(id)` before it builds any key. If the count is worked out above that line, the key is wrong, no saved branch is found, and the rule does nothing. I built it that way, and the issue's program still returned `["did a"]` with no error.

There is a reason someone would put it above that line. `run.log.forkStart({ branchCount: items.length })` comes before the push. On a resume it would log one branch, and then two `forkBranchEnd` events would follow.

**Change:** move `this.path.push(id)` above the `forkStart` event. Work out the branches once, right after the push. Use that one list for `branchCount`, `runForkAll` and `runRace`. Correct the example keys in the plan.

### 3. Every use of the list has to see the same count

`runForkAll` reads the list twice. It builds the children from it, and it builds `armKeys` for the object that batches decision calls. That object sends its batch when no arm is still running.

If only the children use the new count, a list that got longer leaves an arm in `armKeys` that never starts. Every decision call in the block then waits for it forever. I ran the `DecisionCollector` class alone with three arm keys and two arms asking. After a second nothing had been sent. With two arm keys, one request went out at once.

**Change:** say in the plan that `Runner.fork` replaces its own `items` with a list of the right length, and that `runForkAll` and `runRace` stay as they are. That is what I built. `mainThread` is a position, so it is unaffected.

### 4. `parallel` does go through `Runner.fork`

The plan says `parallel` blocks are not affected because the change is only in `Runner.fork`. But a `parallel` block, and an `async` call, compile to a `fork`. The saved keys of a `parallel` block have the same `fork_` shape.

They are still safe, for a different reason: their arms are fixed when the program is compiled, so the count is always the same. A `parallel` block with two questions ran correctly with the rule.

**Change:** correct the reason. Tool calls are different code, and the plan is right about those.

### 5. The test list

Each case takes about 0.4 seconds, so cost is not a concern. What matters is what each one can catch.

- **Keep** the shorter, longer and `race` cases. I ran the longer case as a `.test.json` on main, and it fails there with `Unexpected interrupt #3`, so it catches the bug.
- **Merge** "replaced" into "shorter". This program covers both in one run. It fails on main and passes with the rule.

  ```
  if (item == "a") {
    list = ["x"]
  }
  ```

- **Replace the `for` loop case** with the `try fork` loop from finding 1, where the list goes from three items to one and the branches ask first. The plan's version checks that round one leaves nothing behind. But a fork that succeeds already clears its branches, and `fork-in-for-loop-multi-cycle` covers that. A throw is what leaves them behind.
- **Add** the first program from finding 1, which needs no pause and no helper file, and is wrong on main today.
- **Add** one handler case: a handler around the fork, and a raise in the branch past the end of the list. The handler rejects it, and the test checks that the work did not happen. The existing `enclosing-handler-still-applies` test does not change the list.
- **Do not add** nested, `shared: true`, `while` or comprehension cases. They all run the same lines, and all passed.

### 6. Say how a program reaches this bug

The list changes only when the program changes the variable. A call in the list's place is saved before the fork and is not made again on a resume. I ran `fork(nextList())`, where `nextList` gives a different answer each time, and the same with a `def` and with a comprehension. Each called it once and was correct on main.

**Change:** add one sentence to the plan. It keeps the size of the docs right: one sentence in the guide is enough.

## Checked and found correct

- **The plan's account of main.** All four programs do what it says. I also ran the form it had not run, a longer list with no pause, and it does run two branches. That supports the decision to start no new branch on a resume.
- **"Highest saved position plus one" for `race`.** It works for an empty list, a shorter list, a winner that pauses twice, and a race in a loop.
- **The item past the end.** `__storeArguments` is handed nothing, sees that the saved item differs, and keeps the saved one. This also worked for an object item.
- **Handlers.** The code around the fork runs again on a resume and registers the handler before the fork starts its branches. In the test the handler heard `a` and `b`, approved `a` and rejected `b`. Branch `b` stopped with the rejection.
- **A pause before the block has its item.** I found no way to reach this in an ordinary run.
  - `pauseSignal`: a branch never takes the pause. I aborted the signal while two branches were running. Both finished, and the pause landed on the statement after the fork.
  - Guard trips and debugger stops: both are raised by a step inside the block, and the block stores its item before its first step. I only read this.
  - Checkpoints for `onCheckpoint` and traces: they are not taken inside a branch. I ran the `onCheckpoint` form.
  - One case is left. A debugger records a checkpoint inside a branch, possibly before a sibling has started. Someone would have to rewind to it and also edit the list to be shorter. I only read this, and I would not add code for it.
- **Size.** One method and a few lines, with nothing new in the checkpoint. The method should match the whole key, with only digits after the prefix, and not just the start of it.
- **Anti-patterns.** I found none in the design.

## Not tested

- The logged `branchCount` on a resume. My attempt to capture the log of the resumed part did not work, so finding 2's point about it comes from reading.
- A real decision call inside a resumed fork. I tested only the batching class.
- A list that becomes `null`. It fails on main and with the rule, with `Cannot read properties of null (reading 'length')`. The type checker refuses a `string[] | null` list, so only an `any` reaches it. It is loud and rare, and I would leave it.
- A person editing the list in a paused checkpoint. With the rule, adding an item there no longer starts a branch. That follows from the plan's decision.
- The fork tests that call a model, and the full test suite.
