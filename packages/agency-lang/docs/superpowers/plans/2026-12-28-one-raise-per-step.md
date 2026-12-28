# One raise from TypeScript per step, for real (issue #1749)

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

I ran this on main at `f5361fafe` and it prints `WROTE secret`.

## The fix

Keep the mark on the step, not on the run. The step already has a record that every run made from it shares: `CallCounter` in `lib/runtime/state/calledFrom.ts`, which PR #1752 added to count the step's calls. `run.call`, `withCallsite`, and a direct call all share it, and each step, fork branch, tool call, handler, and callback gets a new one. That is the same unit that shares the key, so the check and the key can no longer disagree.

With the fix, the second raise in the example throws on the first pass, before any pause:

```
This TypeScript code has already raised an interrupt in this step, and it can raise one. …
Raise each interrupt in its own step: use agency.withResumableScope, give each s.step(...) one interrupt …
```

Nothing is written. I built this as a prototype, ran the example, and then removed it. The node failed with that message and `asked` was empty.

## Steps

- Add `raised: boolean` to `CallCounter`; `interruptFor` reads and sets it there. Remove `raisedFromTypeScript` from `RunState`. Effort: small. Impact: high, this is the fix.
- Add the example to `tests/agency/ts-helpers/handle-second-interrupt-refused` as a third node, with the handler from the issue. It checks that the node fails with the message and that nothing was written. Effort: small. Impact: high.
- Change two unit tests in `lib/runtime/agencyInterrupt.test.ts`. They stand in for parallel tool calls by making fifteen runs inside one step. A real tool call has its own record, so the tests will give each run one. Effort: small.
- Update the comment at the top of `agencyInterrupt.ts`, `docs/site/guide/ts-helpers.md` (it says "one interrupt per call"; it will say per step, and name `run.call` in a loop as refused), and the comment on `CallCounter`. Effort: small.

One PR.

## Decisions

- **Refuse the second raise; do not give each raise its own key.** The issue suggested numbering the raises in a step. That would let a helper raise many times in one step, and it is the wrong thing to allow. A resume runs the helper again from its first line. If a handler approved the first item and the second paused, the resume would write the first item a second time. `withResumableScope` exists so each raise has a step and finished steps are not run again. You chose the same answer for a helper that calls an Agency function in a loop.
- **No comparison of the saved effect and data.** The issue's other suggestion. With one raise per step there is one raise the saved id can belong to. An `interrupt` statement in Agency code does not compare them either.
- **It throws on the first pass.** The second raise fails when it is made, with or without a pause, as a second `agency.interrupt()` in one step does today. A helper written this way fails the first time it is run, not after someone has approved something.
- **No caller is exempt, and none needs to be.** Nothing in `lib/`, `stdlib/`, or the published packages raises from TypeScript in a loop. The only callers of `agency.interrupt` and `run.interrupt` are tests.
- **`CallCounter` keeps its name.** It gains a field that is not a count. Renaming it would touch every file from #1752 for no gain in this PR.

## What the prototype showed

With the two-line change built:

- The example fails with the message above and writes nothing.
- All 14 files in `tests/agency/ts-helpers` pass, and all 8 in `tests/agency/fork/handlers`.
- `tests/agency-js/leftover-frame`, `serve-helper-interrupt-after-await`, `resumed-arguments`, and `agent-repl` pass.
- Of the runtime unit tests I ran (36 files), two tests fail: the two named in the steps.

## Risks

- **`agency.withCallsite` has the same hole today**, by my reading: it also makes a child run with new state. A helper that raises inside `withCallsite` twice in one step with the same location shares a key. The fix covers it, because the child shares the step's record. I did not run this case; the PR will add it to the unit tests.
- **A helper that gives each raise a different location with `withCallsite`** in one step is refused after this change. Today it gets a different key for each raise. It does not work today either: after the second pause, the first raise has a saved id and no answer, so it asks again. No code in the repo does this.
- **Programs outside this repo** with a helper that raises in a `run.call` loop will start to fail with the message. That is the intent. It needs a line in the changelog.

## Files

1. `lib/runtime/agencyInterrupt.test.ts`
2. `tests/agency/ts-helpers/handle-second-interrupt-refused/` (agent, helper, test file)
3. `lib/runtime/agencyInterrupt.ts`
4. `docs/site/guide/ts-helpers.md`
5. `lib/runtime/state/calledFrom.ts`
6. `lib/runtime/asyncContext.ts`
