# A resumed `fork` runs the branches it started (issue #1755)

## The problem

A `fork` reads its list again on a resume and makes its branches from the list as it is now. If the list changed while the fork was running, the branches of the resume are not the branches that paused.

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

## What I found by running programs on main (`76321af21`)

Four programs, each with the `ask` above and every question approved:

- **The list gets shorter** (`list.pop()` in branch `a`): returns `["did a"]`. The approved branch `b` is dropped. This is the issue.
- **The list gets longer** (`list.push("c")` in branch `a`): the resume starts a third branch. A person is asked `write c?`, and the fork returns three results. With no pause the fork runs once over the two items it started with, so the same program runs two branches. I did not run that form.
- **The list is replaced** (`list = ["x", "y"]`): returns `["did a", "did b"]`. Correct. PR #1753 already makes a resumed block keep the item it paused with.
- **A `race` whose list becomes empty**: the resume fails with `runBatch race resume: persisted winner index 1 is out of range (children.length=0)`.

So a fork is right about which item each branch has, and wrong about how many branches there are.

## Why

A paused fork keeps each branch on the frame under a key that ends in the branch's position: `fork_1_0`, `fork_1_1`. On a resume, `Runner.fork` builds one child for each item of the list it was just handed, and `runBatch` looks up the saved branch for each child's key. A saved branch with no child is never looked up. A child with no saved branch starts fresh.

## The fix

One rule: **when a fork or race has saved branches, a resume runs those branches, and the length of the list no longer matters.**

In `Runner.fork`, before the children are built: find the saved branches whose keys belong to this fork. If there are any, the number of children is the highest saved position plus one. A position past the end of the list is handed no item. Its block keeps the item it paused with, by the rule from #1753.

This uses state the frame already has. Nothing new is saved in a checkpoint, and there is no new tracking local to clear between loop rounds.

I built this as a prototype, ran the four programs, and removed it:

- Shorter: prints `WROTE a` and `WROTE b`, returns `["did a", "did b"]`.
- Longer: two branches, no third question.
- Replaced: unchanged.
- The `race`: still failed in the prototype, because a race keeps only the winner's branch, so counting the saved branches gave one. Taking the highest saved position plus one, as the rule above says, covers it. I have not run that form.

## Steps

- The rule in `Runner.fork`, with a small method on the frame that lists the saved branch positions for a fork. Effort: small. Impact: high, an approved branch is no longer dropped.
- Tests (below). Effort: small.
- A paragraph in `docs/dev/runtime/concurrent-interrupts.md` on which branches a resume runs, and one sentence in `docs/site/guide/concurrency.md`: a fork's branches are decided when it starts. Effort: small.

One PR. It changes what a resume does, so it waits for the owner's review before merging.

## Decisions

- **Continue the saved branches. Do not fail the resume.** The issue allowed either. Each saved branch has its own stack and its own item, so nothing is missing that would stop it finishing, and the person already approved it.
- **A longer list starts no new branch on a resume.** Otherwise a program does different work depending on whether a handler or a person approved. This is a change: today the extra branch runs. A program that wants the new items handled forks again after the first fork returns.
- **Count from the saved branches, do not save the list.** Saving the list would put a second copy of it in every checkpoint, and the saved branches already say how many there were.
- **No comparison of items.** #1753 settles which item a resumed block has. This plan settles only how many branches there are.

## Risks

- **Stale saved branches.** The rule trusts that saved branches under a fork's key belong to the run of the fork that is resuming. They are removed when a fork finishes (`popBranches`). I have not checked what is left behind when a branch throws and the program catches the error and reaches the same fork again, for example in a later round of a loop. If branches can be left behind, the fork would already reuse their saved results today. The reviewer and the builder should each check this before relying on the count.
- **A branch that paused before its block took its frame** would have no saved item to fall back on, and would run with no item. I do not know of a way to pause there. The builder should look at `pauseSignal` in a branch.
- **`parallel` blocks and tool calls** go through the same `runBatch`. Their children do not come from a list, so they are not affected, and the change is in `Runner.fork` only.

## Tests

`tests/agency/fork/`, one file, with the `ask` function above:

- The list gets shorter: both branches finish and both results come back. This is the issue's program.
- The list gets longer: two questions, two results.
- A `race` whose list becomes empty: the winner finishes.
- A fork inside a `for` loop whose list gets shorter in round one: round two forks over the list as it is then. This checks that nothing saved by round one reaches round two.
- The list is replaced: each branch keeps its item. This works on main, and `tests/agency-js/resumed-arguments` from #1753 has no fork in it, so nothing checks it yet.

## Files

1. The new test file and its `.test.json`
2. `lib/runtime/runner.ts`
3. `lib/runtime/state/stateStack.ts`
4. `docs/dev/runtime/concurrent-interrupts.md`
5. `docs/site/guide/concurrency.md`
