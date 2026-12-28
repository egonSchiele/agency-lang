# A resumed `fork` runs the branches it started (issue #1755)

Second version, after the review in `2026-12-28-fork-keeps-its-branches-review.md`. The rule is unchanged. What changed: a fork that throws now clears its branches, in the same PR; the plan says where the count is worked out; and the test list is different.

## The problem

A `fork` reads its list again on a resume and makes its branches from the list as it is now. If the program changed the list variable while the fork was running, the branches of the resume are not the branches that paused.

```
def ask(item: string): string {
  interrupt("write ${item}?")
  print("WROTE ${item}")
  return "did ${item}"
}

node shorter() {
  let list = ["a", "b"]
  const results = fork(list) as item {
    if (item == "a") {
      list.pop()
    }
    return ask(item)
  }
  return results
}
```

Both branches pause. A person approves `write a?` and `write b?`. The resume sees a list of one item and starts one branch. It prints `WROTE a` and returns `["did a"]`. The branch for `b` was approved and never finishes, and the run reports success.

Only a change to the variable does this. A call in the list's place, such as `fork(nextList())`, is made once and its result is kept across a resume.

## What goes wrong on main (`76321af21`)

I ran the first four. The reviewer ran all of these and more; the full table is in the review.

- **The list gets shorter:** returns `["did a"]`. The approved branch `b` is dropped.
- **The list gets longer** (`list.push("c")` in branch `a`): the resume starts a third branch and a person is asked `write c?`. When a handler approves and there is no pause, the same program runs two branches.
- **The list is replaced** (`list = ["x", "y"]`): correct. PR #1753 makes a resumed block keep the item it paused with.
- **A `race` whose list becomes empty or shorter:** the resume fails with `runBatch race resume: persisted winner index 1 is out of range (children.length=0)`.
- The same loss happens for a fork inside a fork, in a `for` or `while` loop, with `shared: true`, and in a comprehension.

So a fork is right about which item each branch has, and wrong about how many branches there are.

There is a second bug, with no pause in it. A fork that throws leaves its branches on the frame, and the next run of the same fork finds them:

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

Round two should give `[2, 3]`. On main the program returns `["failed", [1, 3]]`. The `1` is round one's result, handed back in round two. I ran this.

## Why

A paused fork keeps each branch on the frame under a key that ends in the branch's position, for example `fork_2.2_2_0` and `fork_2.2_2_1`. On a resume, `Runner.fork` builds one child for each item of the list it was just handed, and `runBatch` looks up the saved branch for each child's key. A saved branch with no child is never looked up. A child with no saved branch starts fresh.

`Runner.fork` removes the saved branches (`popBranches`) only when the fork finishes without throwing.

## The fix

**Rule 1. When a fork or race has saved branches, a resume runs those branches, and the length of the list no longer matters.**

In `Runner.fork`, right after `this.path.push(id)`: find the saved branches whose keys belong to this fork. If there are any, the number of branches is the highest saved position plus one. `Runner.fork` replaces its own `items` with a list of that length, once. A position past the end of the list is handed no item, and its block keeps the item it paused with, by the rule from #1753.

Everything after that line uses the one list: the `branchCount` in the log, the children, and the list of arms that the decision collector waits for. `runForkAll` and `runRace` are not changed. For the log to use it, `this.path.push(id)` moves above the `forkStart` event.

The place matters. The key is built from `this.path`, so a count worked out before the push looks for the wrong key, finds nothing, and the rule silently does nothing. The reviewer built it that way by accident and the issue's program still returned `["did a"]`.

The method on the frame that lists the saved positions matches the whole key, with only digits after the prefix.

**Rule 2. A fork that throws removes its branches.**

`Runner.fork` calls `popBranches()` in a `catch` and throws the error again. A paused fork is not affected: an interrupt is returned, not thrown, so its branches stay.

Rule 2 is needed for rule 1. With rule 1 alone, old branches from a caught throw would decide the count. The reviewer ran this: a fork over one item started three branches, and a person was asked `write undefined2?` twice.

Nothing new is saved in a checkpoint.

## What the reviewer ran with both rules built

Every shrinking and growing program in the review's table gave the right result, including the two `race` forms and the loops. The 63 test files under `tests/agency/fork` that make no model call passed, and so did 610 runtime unit tests. A handler around the fork still heard a raise in a branch past the end of the list, and its reject held. The reviewer removed the build afterwards.

## Steps

- Rule 1 in `Runner.fork`, with the small method on the frame. Effort: small. Impact: high, an approved branch is no longer dropped.
- Rule 2. Effort: small. Impact: high, a fork no longer returns an earlier round's result.
- Tests (below). Effort: small.
- A paragraph in `docs/dev/runtime/concurrent-interrupts.md` on which branches a resume runs, and one sentence in `docs/site/guide/concurrency.md`: a fork's branches are decided when it starts. Effort: small.

One PR. It changes what a resume does, so it waits for the owner's review before merging.

## Decisions

- **Continue the saved branches. Do not fail the resume.** The issue allowed either. Each saved branch has its own stack and its own item, so nothing is missing that would stop it finishing, and the person already approved it.
- **A longer list starts no new branch on a resume.** Otherwise a program does different work depending on whether a handler or a person approved. This is a change: today the extra branch runs. A program that wants the new items handled forks again after the first fork returns.
- **Count from the saved branches, do not save the list.** Saving the list would put a second copy of it in every checkpoint, and the saved branches already say how many there were.
- **No comparison of items.** #1753 settles which item a resumed block has. This plan settles only how many branches there are.

## Risks

- **`parallel` blocks and `async` calls** compile to a fork and go through `Runner.fork`. Their number of arms is fixed when the program is compiled, so rule 1 never changes it. The reviewer ran a `parallel` block with two questions.
- **A decision call inside a resumed fork** was tested only on the batching class, not in a real run.
- **A list that becomes `null`** fails loudly on main and after this. The type checker refuses a nullable list, so only an `any` reaches it. Left alone.
- **A debugger checkpoint taken inside a branch before a sibling has started**, then rewound to with the list edited shorter, could give a branch no item. Read, not run. No code is added for it.
- **Not run:** the fork tests that call a model, and the full suite.

## Tests

In `tests/agency/fork/`, with the `ask` function above:

- Shorter and replaced in one program (`if (item == "a") { list = ["x"] }`): both branches finish with their own items.
- Longer: two questions, two results. On main this fails with `Unexpected interrupt #3`.
- A `race` whose list becomes empty: the winner finishes.
- The `try fork` program above, with no pause: `["failed", [2, 3]]`.
- A `try fork` in a loop where round one has three items and throws, round two has one item, and the branches ask first: round two asks one question.
- A handler around the fork that rejects the raise from a branch past the end of the list: the work does not happen.

## Files

1. The new test files and their `.test.json`
2. `lib/runtime/runner.ts`
3. `lib/runtime/state/stateStack.ts`
4. `docs/dev/runtime/concurrent-interrupts.md`
5. `docs/site/guide/concurrency.md`
