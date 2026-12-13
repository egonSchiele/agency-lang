# Review of the hidden tools plan

Reviewed: `2026-12-12-hidden-tools.md` in this folder, against
`../specs/2026-12-12-hidden-tools-design.md` and the code on this branch.

## Summary

The plan is sound and ready to build once the points below are fixed.
Every file and line it cites matches the code. Its two hardest claims
hold up:

1. A plain call of the hidden-tools function on a resume gets a new
   frame. `getNewState` switches the stack to serialize mode once the
   saved frames run out (`lib/runtime/state/stateStack.ts:1172`), and
   the loop's frame is the last saved one.
2. The two saved lists are needed. On a resume, round 3's code runs
   again in plain code, and `handoffItem` calls `handlerFor` outside any
   step (`lib/runtime/prompt.ts:1598`).

Three findings would cause bugs or a broken promise if built as written.
Four more are smaller. None of them changes the design.

| # | Finding | Part | Severity |
|---|---|---|---|
| 1 | The list function's pause goes through `pr.step`, which makes a second checkpoint | C | High |
| 2 | The catalog is read once per call, so a learned tool costs two cache misses | B, C | High |
| 3 | `setHiddenTools` accepts an inline block, which stops working after a resume | B | High |
| 4 | A learned tool with a catalog tool's name fails the whole `llm()` call | B, C | Medium |
| 5 | Two switch entries can land side by side, a request shape nobody tested | A | Medium |
| 6 | The swap at the round cap empties the tool list | C | Medium |
| 7 | The live check covers one model, and the plan allows twelve | A | Medium |

## 1. The list function's pause goes through `pr.step`

Task C.2 says:

> The loop wraps `callOnBranch` in a `pr.step` … A result of `interrupts`
> is returned from the step, so the step is not marked done, and
> `runToolLoop` returns the interrupts with `shouldRelease = false`, as
> the tool batch does at line 1578.

These are two different mechanisms. When a `pr.step` body returns
interrupts, `step` calls `bailOut` (`lib/runtime/promptRunner.ts:324`).
`bailOut` makes a new checkpoint and throws `PromptBailout`. By then
`runBatch` has already made a checkpoint for the same pause
(`stampSharedCheckpoint`, `lib/runtime/runBatch.ts:748`). So each pause
makes two checkpoints, and logs two `checkpointCreated` events. The
interrupts carry the second checkpoint. It probably still resumes,
because the branch is saved in both checkpoints, but nothing tests that
path.

The tool batch avoids this on purpose. It calls `pr.parallel` directly
and returns its interrupts. The comment at `prompt.ts:1554` says this
keeps "runBatch's no-throw-Interrupt contract". It records that a batch
finished in `finishedFirstBatches`, not in `completedSteps`.

**Recommendation:** call `callOnBranch` the way the tool batch is
called, with no `pr.step` around it. The saved fields already say
whether the call finished: `self.toolList` is set after the first call,
and `self.nextToolList` is set after a round's call. A failure needs the
same kind of record, which `toolListFailure` already is.

## 2. The catalog is read once per call, so a learned tool costs two cache misses

Task B.5 calls the hidden-tools function once, at the top of
`runToolLoop`. The spec's worked example 2 promises something it then
cannot deliver:

> If the hidden-tools function also includes `getGeneratedTools()`, the
> new tool is hidden and switched on, and the cache holds.

Here is what happens instead:

1. The call starts. The catalog holds the tools learned so far.
2. In round 2 the model calls `learn`, which learns `getWeather`.
3. After round 2 the list function returns a list with `getWeather`.
   The catalog was read in step 1, so it lacks `getWeather`. The tool
   goes to the front of the request, and the cache misses.
4. On the next `llm()` call the catalog does hold `getWeather`. The tool
   moves from the front to the hidden list, and the cache misses again.

The spec has the same gap. It says the runtime calls the function "when
an `llm()` call starts, and again after a resume".

**Recommendation:** in pull request C, call the hidden-tools function
again right after each round's list function, as a plain call. Its
result is never saved, so this adds nothing to a checkpoint. No branch
is live at that point, so the rule in B.5 holds. Add a test: a learn in
round 1 leaves the round 2 request's front list unchanged. Fix worked
example 2 in the spec to match.

## 3. `setHiddenTools` accepts an inline block, which stops working after a resume

Task B.2 declares the parameter as `tools: () -> any[]`. A parameter of
function type is a block parameter, so this type checks:

```ts
setHiddenTools(\ -> [...machineTools(), ...githubTools()])
```

The block is then stored on the thread. The blocks guide forbids saving a
block for later. When a checkpoint is restored in a new process, a saved
block that is not registered yet comes back as a stub
(`reviveMiss`, `lib/runtime/revivers/functionRefReviver.ts:140`). A
block is normally rebound when the step that made it runs again. The
step that called `setHiddenTools` finished long ago, so nothing rebinds
it. The next `llm()` call on that thread calls the stub and fails.

**Recommendation:** `_setHiddenTools` refuses a block with a message
that says to pass a named function. Use `isBlockName` from
`lib/runtime/blockNames.ts`. Add an inline block to the B.1 resume test,
next to the plain function and the `.partial`.

## 4. A learned tool with a catalog tool's name fails the whole `llm()` call

Task B.5 says:

> A name that is in the catalog and belongs to a different function in
> the offered list is the duplicate-name error.

`learn` checks a new name against the offered names and the learned
names only (C.4 keeps "both name checks"). It never sees the catalog.
Perry's catalog is meant to hold the learnable stdlib files, and those
are the files `learn` reads. A learned tool is a created function
(`restoreCreatedTool`), not the module's own function. So learning
`getWeather` while the catalog holds the stdlib's `getWeather` passes
`learn`'s checks. Then the next round's list fails the duplicate check
and the `llm()` call throws.

The plan also does not say how it decides that two functions are "the
same". A check by object identity or by module calls these two
different.

**Recommendation:**

1. Say in B.5 that two entries are the same function when they have the
   same registered name and module.
2. Record the catalog's names in the tool call record next to `offered`
   (task C.3), and have `learn` refuse a name that is in the catalog,
   as it refuses an offered name.
3. With the function form, the offered list changes every round. So the
   duplicate check against the catalog runs in `useToolList`, not only
   at entry. The same goes for the schema size warning and the removed
   tools filter.

## 5. Two switch entries can land side by side

Task A.3 puts a switch entry after the whole run of user-role messages
that holds its carrier. It does not say what happens when one run holds
two carriers.

That can happen. When a request throws, the call's prompt stays in the
thread, because only messages that expire are removed on the way out
(`prompt.ts:1817`). Here is an example:

1. Turn 1 picks the Machines pack. Its prompt carries "switch on
   `runOn`". The provider is overloaded, and the call fails.
2. Turn 2 picks the GitHub pack. Its prompt carries "switch off `runOn`,
   switch on `listIssues`".
3. The two prompts are adjacent user messages, and smoltalk merges them
   into one. Both entries land after it, one system message after
   another.

Nobody has sent Anthropic two switch entries in a row.

**Recommendation:** smoltalk combines every change in one run into one
entry, applying them in order. Add the case above to A.3's tests.

## 6. The swap at the round cap empties the tool list

At the round cap, C.2 skips the list function, so `nextToolList` stays
null. The swap then sets `self.toolList = self.nextToolList`, which is
null. After that, `useToolList` gets an empty list. `handlerFor` finds
nothing, and the debugger's tool rows show no tools.

**Recommendation:** swap only when `nextToolList` is set.

## 7. The live check covers one model, and the plan allows twelve

`anthropicSupportsToolSwitch` allows Fable, Mythos, Opus, Sonnet 5.5,
and Haiku 5.5. The only model tested is Haiku 5.5. A wrong "yes" gets a
400 on every request of a chat. The plan says so itself.

One shape is also untested: a switch entry between a round's tool
results and the reply of a model that always thinks. Opus 5.5 is one.
Its thinking blocks have to be sent back with the tool loop, and the
switch entry sits between them.

**Recommendation:** run A's live check on Opus 5.5 as well, with one
tool round and a switch after the tool results. That is four more
requests.

## Smaller points

- **Hosted tools.** `buildRequest` appends hosted entries such as web
  search after the function tools (`anthropic.ts`, `allTools`). A.3
  should say where they go. Put them after the front tools and before
  the hidden ones. Then the cache mark on "the last tool that is not
  hidden" lands on the right tool.
- **The beta header.** smoltalk sends no beta header today. Both
  `messages.create` calls (`anthropic.ts:559` and `:660`) need it. Send
  it only when the plan's mode is `hidden`.
- **The message schema.** `UserMessage.fromJSON` parses with a zod schema
  (`UserMessage.ts:32`), and zod drops keys the schema does not list.
  Add `toolChange` to the schemas of both classes, or `fromJSON` drops
  the change with no error. The round-trip test in A.1 catches this, so
  this only explains why that test may fail.
- **A call with no tools.** A call that offers no tools, on a thread with
  a catalog, records "switch everything off". The next call with tools
  switches everything back on. Skip the sync when nothing is offered, as
  B.5 already does at the round cap. The request sends no tools, so the
  thread's record is never read for it.
- **Where the provider comes from.** The warning in B.5 calls
  `supportsHiddenTools(provider, model)`. The plan does not say where
  the loop gets the provider's name. `clientConfig.model` can be an
  object.
- **The architecture review's finding 3** asked the brains to pass a
  function only when `learn` is on. The owner's removal of the `learn`
  setting overrides that, because every brain now needs the function
  form. The plan says all findings were applied. Say instead that this
  one was overridden, and why. Every agent turn now goes through pull
  request C, so run the brains' existing `agency-js` tests along with
  C's new ones.
