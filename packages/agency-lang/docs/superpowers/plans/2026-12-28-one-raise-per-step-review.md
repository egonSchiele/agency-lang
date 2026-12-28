# Review: One raise from TypeScript per step (issue #1749)

## Verdict

The fix is right, and it is small. I recommend approving it after the plan is corrected in three places:

1. Two statements about behaviour are wrong (findings 1 and 2).
2. One decision needs your yes, because the plan describes it as already made (finding 1).
3. The new test needs a different shape, and a rebuild before it is run (findings 3 and 4).

## How I checked

I copied the worktree to a scratch folder and ran the same programs with the old check and with the new one. I did not change the worktree, apart from adding this file.

| Program | Today | With the fix |
|---|---|---|
| The issue's example: reject `secret`, a person approves `draft` | writes `secret` and `draft` | the second raise throws, nothing written |
| The same example, each raise inside `withCallsite` with one location | writes `secret` and `draft` | the second raise throws, nothing written |
| The same example, rewritten with `withResumableScope` | writes `draft` only | writes `draft` only |
| `run.call` loop, no handler, a person approves `one` | writes `one` and `two`, asks once | writes `one`, then throws |
| `run.call` loop, a handler approves everything | writes `one` and `two` | writes `one`, then throws |
| Raises with a different `withCallsite` location each, a handler approves everything | writes `one` and `two` | writes `one`, then throws |
| `run.call` loop over an Agency function that raises, a handler approves everything | both calls succeed | both calls succeed |

I also made the source change in the copy. The typecheck passes. All of `lib/runtime` (235 test files) passes except the two tests the plan names.

These claims in the plan are correct:

- The `withCallsite` hole is real, and the fix closes it. The plan had this by reading only.
- The rewrite the error message recommends gives the right result.
- Only tests call `agency.interrupt` or `run.interrupt`.

## Findings

### 1. Decide: a loop whose raises are all approved by a handler will stop working

```js
for (const item of items) {
  await run.call(() => writeOne(item)); // writeOne raises demo::write
}
```

Under `with approve`, this loop never pauses, so no answer is saved and no raise can take another's answer. It works today. With the fix it writes the first item and throws on the second.

The plan supports this with "You chose the same answer for a helper that calls an Agency function in a loop." The answer there was different. That rule refuses only a call that would pause. The guide says so under "One pausing call per step":

> An interrupt that a handler approves does not pause, so it works as usual.

So after this PR, a loop over an Agency function works under `with approve`, and the same loop over a TypeScript function that raises throws.

There are two options:

- **A. Throw on every second raise, as planned.** This is what a second `agency.interrupt()` on one run does today. The helper fails the first time it is given two items, whatever the handlers say.
- **B. Refuse a second raise only when no handler settles it.** This matches the rule for calls. The second raise must also skip the saved id, or the bug stays. Existing programs keep working under handlers, and the helper fails later, on the first run where a person has to be asked.

I recommend A. It is less code, and it shows the mistake early. The plan should say that A is stricter than the rule for calls, and that it breaks loops that work today. The changelog line should go under "Breaking" and name the handler-approved case.

### 2. Two statements about what happens are wrong

**"A helper written this way fails the first time it is run, not after someone has approved something."** This holds only when a handler settles the first raise. With no handler, the first raise pauses the run. The person approves `one`, the resume writes `one`, and then the second raise throws. The person has approved something, and half the work is done.

This is still safe, because nothing is written without an approval. The plan and the changelog should describe it correctly. "Nothing is written" is true of the issue's example, where the first item is rejected. It is not true in general.

**"It does not work today either"**, about a different `withCallsite` location for each raise. It works today when handlers settle the raises. The plan's reason covers only the case with two pauses. Refusing it is still fine under option A.

### 3. The new test cannot check both things as described

The step says the third node "fails with the message and that nothing was written". In a `.test.json` case, `expectedError` takes the place of `expectedOutput`, so one case cannot check a crash and a list of writes.

Catch the error and return both facts, as the two existing nodes in that folder do:

```
{ "written": [], "secondRaise": "refused" }
```

Add one more node for the order in finding 2: no handler, and a person approves the first item. It should return `written: ["one"]` and `secondRaise: "refused"`. That is the only case that goes through a resume, which is where the bug was. The issue's example no longer reaches a resume once the fix is in.

### 4. The worktree's build still has the prototype in it

The source was put back, but `dist/lib/runtime/agencyInterrupt.js` still reads `rt.calls.raised`. The `agency` command runs from `dist`, so the new test would pass before any source is changed. Run `make` first, and watch the test fail on the old code.

### 5. The guide needs more than the one sentence

The plan changes "A helper raises one interrupt per call" in `docs/site/guide/ts-helpers.md`. Three other places on that page need a look:

- **"An interrupt that a handler approves does not pause, so it works as usual."** Under option A this is false for a second raise from TypeScript. It comes right after a paragraph about `run.interrupt`, so a reader will apply it to raises.
- **The `Promise.all([run.call(a), run.call(b)])` example.** Add that `a` and `b` cannot both raise from TypeScript, even under a handler.
- **"Agency code has no such limit."** This is already inaccurate. When `ask` is a TypeScript helper that raises, `ask("a") && ask("b") && ask("c")` in Agency code throws this same error today, because the last two calls stay in one step. The limit does not apply to `interrupt` statements. It does apply to calls to a TypeScript helper that raises. The fix does not change this, but the sentence is in the paragraph being edited.

### 6. Minor: comments the plan misses

These also say "one raise per run" or "per handle":

- `lib/runtime/agency.ts`, above `interrupt:` in `current()`. This file is missing from the plan's file list.
- `lib/runtime/agencyInterrupt.ts`, above the check itself, as well as the comment at the top of the file.
- `lib/runtime/agencyInterrupt.test.ts`, above the "one raise per step" group and in the two tests being changed.

`CHANGELOG.md` is also missing from the file list, although the risks section says it needs a line.

## Architecture

- **Where the mark lives.** `CallCounter` is the right place. Each step makes a new one, and `run.call` and `withCallsite` share it. No new type or concept is needed. Keeping the name is fine for one added field.
- **One wording fix.** "The check and the key can no longer disagree" is slightly too strong. A handler gets its own `CallCounter`, but a raise inside a handler still uses the step's key. I found no way for that to cause a wrong answer, because a raise inside a handler never pauses and so never saves an id.
- **Effort and impact.** Every step is small. The fix and its test are required, and the comment and guide edits are needed to keep the docs true. There is nothing to cut.
- **Test cost.** Each case took about half a second locally. Two cases add about one second to a CI run of about 13 minutes, or roughly 0.1%. Few programs raise from TypeScript, but the bug lets a rejected action run, so the cost is justified.
