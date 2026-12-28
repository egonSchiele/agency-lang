# One raise from TypeScript per step, for real (issue #1749)

Second version, after the review in `2026-12-28-one-raise-per-step-review.md`. The fix is unchanged. What changed: one decision is now stated as yours to make, two wrong statements are corrected, and the test, guide, and file list are fuller.

## The problem

A TypeScript helper may raise one interrupt per step. The runtime enforces that today, but it keeps the "already raised" mark on the run, and `run.call` gives each call a new run. A helper that raises inside `run.call` in a loop therefore raises many times in one step, and nothing refuses it.

Every raise from TypeScript in one step saves its interrupt id under one key on the frame (`__interrupt_<step path>`). So on a resume, the first raise finds the id the last raise saved and returns that raise's answer.

```js
export async function writeItems(items) {
  const run = agency.current();
  for (const item of items) {
    await run.call(() => writeOne(item)); // writeOne raises demo::write
  }
}
```

With `writeItems(["secret", "draft"])` under a handler that rejects `secret` and passes `draft` to a person:

1. The handler rejects `secret`. The raise for `draft` pauses the run.
2. The person approves `draft`.
3. The step runs again. The raise for `secret` finds the id saved for `draft` and gets its approval. The program writes `secret`, and no handler is asked.

I ran this on main at `f5361fafe` and it prints `WROTE secret`. The reviewer ran it too, and also ran the same program with each raise inside `agency.withCallsite` with one location. That has the same hole.

## The fix

Keep the mark on the step, not on the run. The step already has a record that every run made from it shares: `CallCounter` in `lib/runtime/state/calledFrom.ts`, which PR #1752 added to count the step's calls. `run.call`, `withCallsite`, and a direct call all share it, and each step, fork branch, and tool call gets a new one.

With the fix, the second raise in a step throws when it is made:

```
This TypeScript code has already raised an interrupt in this step, and it can raise one. …
Raise each interrupt in its own step: use agency.withResumableScope, give each s.step(...) one interrupt …
```

## The decision that needs your yes

The fix throws on **every** second raise in a step, including one that a handler would have approved. That breaks a loop that works today:

```js
for (const item of items) {
  await run.call(() => writeOne(item)); // writeOne raises demo::write
}
```

Called under `with approve`, this loop never pauses, so no answer is saved and nothing can go wrong. Today it writes every item. With the fix it writes the first item and throws on the second.

This is stricter than the rule you chose for calls in #1752. That rule refuses only a call that would pause. The guide says "An interrupt that a handler approves does not pause, so it works as usual." So after this PR, a loop over an Agency function works under `with approve`, and the same loop over a TypeScript function that raises throws. My first version said the two rules were the same. They are not.

The two options:

- **A. Throw on every second raise.** This is what a second `agency.interrupt()` on one run does today, and the test `handle-second-interrupt-refused` already expects it under a handler that would approve both. The fix only makes that rule hold through `run.call` and `withCallsite`.
- **B. Refuse a second raise only when no handler settles it.** This matches the rule for calls and keeps handler-approved loops working. The second raise must also never read the saved id.

I recommend A, and so does the reviewer. My reason, beyond less code: under B a helper that makes two raises at once (`Promise.all`) gets as far as a pause, with one raise paused and the other refused. On the resume the two can arrive in the other order. The one that was refused would then be first, find the saved id, and take the answer the person gave to the other. Under A that helper throws on its first run and never reaches a pause. This is reasoning from the code. I have not built B.

The cost of A is that existing helpers which raise in a loop under an approving handler stop working. Nothing in this repo does that.

## What happens, case by case

The reviewer ran these with the fix built:

- **The issue's example** (handler rejects `secret`): the second raise throws. Nothing is written.
- **No handler, a person approves the first item:** the first raise pauses. The person approves `one`, the resume writes `one`, and then the second raise throws. So the helper can fail after a person has approved something, with half its work done. Nothing is written without an approval.
- **A handler approves everything:** writes `one`, then throws.
- **A different `withCallsite` location for each raise, a handler approves everything:** writes `one`, then throws. This works today.
- **A `run.call` loop over an Agency function that raises, a handler approves everything:** both calls succeed, as today.
- **The same work written with `withResumableScope`, one step per raise:** writes `draft` only, with and without the fix.

My first version said the helper "fails the first time it is run, not after someone has approved something". That is true only when a handler settles the first raise.

## Steps

- Add `raised: boolean` to `CallCounter`; `interruptFor` reads and sets it there. Remove `raisedFromTypeScript` from `RunState`. Effort: small. Impact: high, this is the fix.
- Add two nodes to `tests/agency/ts-helpers/handle-second-interrupt-refused`. Each catches the error and returns both facts, as the two existing nodes do. Run them against the old code first and see them fail. Effort: small. Impact: high.
  - The issue's example: returns `{ written: [], secondRaise: "refused" }`.
  - No handler, the test approves the first item: returns `{ written: ["one"], secondRaise: "refused" }`. This is the only case that goes through a resume.
- Unit tests in `lib/runtime/agencyInterrupt.test.ts`: add the `withCallsite` case, and change the two tests that stand in for parallel tool calls by making fifteen runs inside one step. A real tool call has its own record, so each run in those tests will get one. Effort: small.
- The guide, `docs/site/guide/ts-helpers.md`. Effort: small.
  - "A helper raises one interrupt per call" becomes per step, and names `run.call` in a loop and `withCallsite` as refused.
  - "Agency code has no such limit" is already inaccurate. `ask("a") && ask("b")` in Agency code throws this error today when `ask` is a TypeScript helper that raises, because both calls are in one step. The sentence will say the limit does not apply to `interrupt` statements and does apply to two calls, in one step, to a helper that raises.
  - "An interrupt that a handler approves does not pause, so it works as usual" gets a sentence saying a second raise from TypeScript is refused even so.
  - The `Promise.all([run.call(a), run.call(b)])` example gets a line: `a` and `b` cannot both raise from TypeScript, even under a handler.
- Comments that say "per run" or "per handle": the top of `agencyInterrupt.ts` and the comment above the check, `agency.ts` above `interrupt:` in `current()`, the `CallCounter` comment, and the test file's group heading. Effort: small.
- `CHANGELOG.md`, under "Breaking": a second raise from TypeScript in one step now throws when it is reached through `run.call` or `withCallsite`, including when a handler would approve it. Effort: small.

One PR.

## Changed while building

- **`CHANGELOG.md` is not edited.** The changelog is written when a version is released, so the note is in the PR description for the next release.
- **`ask("a") && ask("b")` does not throw.** The first call is moved to its own step. With three calls, the last two share a step and the third raise throws. I ran both. The guide uses the three-call form.

## Other decisions

- **Do not give each raise its own key.** The issue suggested numbering the raises in a step. A resume runs the helper again from its first line. If a handler approved the first item and the second paused, the resume would write the first item a second time. `withResumableScope` exists so that finished steps are not run again.
- **No comparison of the saved effect and data.** With one raise per step there is one raise the saved id can belong to. An `interrupt` statement in Agency code does not compare them either.
- **No caller is exempt, and none needs to be.** Only tests call `agency.interrupt` or `run.interrupt`. The reviewer confirmed this.
- **`CallCounter` keeps its name**, with one field that is not a count.

## Risks

- **Programs outside this repo** with a helper that raises more than once in a step will start to throw, including ones that work today under an approving handler. That is option A's cost.
- **A raise inside a handler** gets its own record, since a handler has its own `CallCounter`, but it still uses the step's key. The reviewer found no way for this to give a wrong answer: a raise inside a handler never pauses, so it never saves an id. I agree and plan no change.

## Checked so far

- My prototype: all 14 files in `tests/agency/ts-helpers` and all 8 in `tests/agency/fork/handlers` pass, as do `tests/agency-js/leftover-frame`, `serve-helper-interrupt-after-await`, `resumed-arguments`, and `agent-repl`.
- The reviewer's copy: the typecheck passes, and all 235 test files in `lib/runtime` pass except the two tests named above.
- The prototype is gone from the worktree. I rebuilt after the review pointed out that `dist` still had it.

## Files

1. `lib/runtime/agencyInterrupt.test.ts`
2. `tests/agency/ts-helpers/handle-second-interrupt-refused/` (agent, helper, test file)
3. `docs/site/guide/ts-helpers.md`
4. `lib/runtime/agencyInterrupt.ts`
5. `lib/runtime/state/calledFrom.ts`
6. `lib/runtime/asyncContext.ts`
7. `lib/runtime/agency.ts`
8. `CHANGELOG.md`
