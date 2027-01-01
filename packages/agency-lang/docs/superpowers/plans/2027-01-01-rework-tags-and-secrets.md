**String interpolation is out of scope.**

> **Status of each step, as of the last commit on each branch.** The owner stopped work on this feature on January 1, 2027 and may come back to it much later. The PR descriptions of #1789 and #1790 are the handoff: they list what was hard, what surprised us, what is a hack, and what does not work yet.
>
> PR 1 (#1789, branch `tags-follow-variables`):
>
> | Step | State |
> |---|---|
> | 1. `tag` returns the value; the compiler forgets `std::tag` | Done |
> | 2. One function builds every runtime call | Done |
> | 3. Decide tags from the Agency syntax tree | Done |
> | 4. Runtime writers store a value with its tags | Done |
> | 5. A call never goes on without its argument tags | Done, with a shortcut: the tags are still bound in a second pass |
> | 6. Tags cross a call as an argument and a return value | Done |
> | 7. A checkpoint edit gets the tags path from the helper | Done |
> | Cleanup | Done |
>
> PR 2 (#1790, branch `global-secrets`). This table is only in this branch's copy of the file:
>
> | Step | State |
> |---|---|
> | 10. The compiler stops rewriting the secret's call | Done |
> | 8. Secrets are matched by whole value | Done |
> | 12. The resume's copy of the globals is its own kind of store | Done. The fork case has a unit test only: a fork cannot run in top-level code |
> | 13. One list of held secrets | Done |
> | 14. Read secrets again in declaration order | Done. Unit test only: no Agency program can load two such files in the opposite order |
> | 11. Parser and checks | Done: AG2027 and AG2028 |
> | 15. Smaller items | Done. The ternary and the unused parameter went away with the mark |
> | 16. Docs and PR descriptions | Done. The changelog is written at release time, so the notes for it are in the PR descriptions |

# Rework tags and secrets before either PR merges

Third version, January 1, 2027. It takes in your four decisions and the second review (`plan-for-review-review-2.md`, beside this file). Where the two disagree, your decisions win.

## Problem and solution

PRs #1789 (tags follow variables) and #1790 (global secrets) work, but parts of their design are fragile. This plan replaces those parts:

- The tag code guesses what generated code is. It will decide from the Agency syntax tree.
- The compiler knows about `std::tag`. `tag` will return the tagged value, and the compiler will know nothing about it.
- A secret is followed by a mark that rides on the tag system. Secrets will leave the tag system. A checkpoint is written with every value that equals a secret replaced by a reference to that secret.

Nothing merges until you say so. The work goes on the two existing branches as new commits. When you approve this plan, I copy it to `docs/superpowers/plans/` in the worktree and update the 2026-12-28 plan and spec.

## Two findings this plan refers to

- **Finding A.** Four runtime writers change a variable and leave its old tags behind: `argOverrides.ts`, `rebind.ts`, `paramChecks.ts`, and the global overrides in `resumeSetup.ts`.
- **Finding B.** `AgencyFunction` binds a call's arguments a second time to place their tags, inside a `catch` with no log. If that binding throws, every tag on the call is dropped.

## Outline

Effort is S, M or L. These are guesses from reading the code. Each step names its tests. Steps 2, 7 and 10 change no behaviour, so their tests pass before and after. Every other step has a test that fails before the change.

### PR 1, #1789: tags

**Step 2. Build every call in one function.** Effort M, impact high.
Twelve places in `typescriptBuilder.ts`, `assignmentEmitter.ts` and `pipeChainEmitter.ts` each write `ts.call(ts.id("__call"), ...)`. One function builds a runtime call from its parts: the callee, the arguments, and the tags. Every site calls it.
- Test: `make fixtures` shows no diff.

**Step 3. Decide tags from the Agency syntax tree.** Effort L, impact high.

One rule for every copy, as you decided: get the value and its tags, then store both.

```ts
current = current.next
```

```ts
// get
const __value = __stack.locals.current.next;
const __valueTags = __shadow.on ? __tagsAt(__stack.locals.current, "next") : undefined;
// store
__stack.locals.current = __value;
if (__shadow.on) __setTagsAt(__stack.locals, "current", __valueTags);
```

A call follows the same rule. Its "get" is the call, which returns the value and the tags of what it returned (step 6 below):

```ts
// get
const __argTags = __shadow.on ? { args: [__tagsAt(__stack.locals, "key")] } : undefined;
const [__value, __valueTags] = await __callWithTags(__run, identity, { type: "positional", args: [__stack.locals.key], tags: __argTags });
// store
__stack.locals.copy = __value;
if (__shadow.on) __setTagsAt(__stack.locals, "copy", __valueTags);
```

One builder method, `compileValue(expression)`, returns the "get" half:

```ts
type CompiledValue = {
  get: TsNode[];         // lines that read the value and its tags
  value: TsNode;         // the value, safe to use after `get`
  tags: TsNode | null;   // its tags, safe to use after `get`; null for "can have none"
};
```

When `tags` is null, the value is written as it is today, with no constants. The argument tags are passed to the function from step 2 when it builds the call. Nothing finds a call afterwards, takes an argument by position, or edits a finished node. `return f(x)` needs nothing special: it gets the value and its tags, then returns both.

`compileValue` is a `switch` on `Expression["type"]` with no default case, and a second `switch` on the operator with no default case. A new kind of expression or a new operator then fails to compile the compiler until someone gives it a row here.

What each gives, and its test (in `tests/agency/shadow/` unless named):

- a variable: the tags at its slot. `copies.agency`
- `record.field`, `list[index]`: the tags at that field or index. `copies.agency`; new test for `current = current.next`
- a loop variable: the tags the loop's round holds for it. `more.agency`
- a call, a method call: the tags its descriptor returns. `copies.agency`
- `value as Type` (unchecked cast): the tags of the value inside. New test.
- `a ?? b`, `a || b`, `a && b`, an if-expression: the tags of the side taken. `more.agency`
- `result catch fallback`: the tags of the success value, or of the fallback. The fallback part is new behaviour. New test: `fails() catch key`.
- a pipe: the tags the last stage returns. `more.agency`
- a `match` used as a value: the tags of the arm's value. `more.agency`
- a record or list literal: none of its own; each field gets the tags of what was put in it, and a spread copies the fields' tags. `copies.agency`
- `success(x)` and `try f()`: none of its own; the `value` field gets the tags of `x`, or of what `f` returned. `try` is new behaviour. New test. The rule has no exception now: a Result made from a value keeps that value's tags.
- every other operator, a literal, an interpolated string, a checked cast, `new`, a regex, a schema, an interrupt: none.
- a call that is not awaited (`async f()`): none. Its value arrives later, at the join. Listed in the guide as a limit.
- a call made inside a fork branch: the same as any call. Today the wrapper around it drops the tags. New test.

Also in this step:
- The three tag snippets written as strings of JavaScript become runtime helpers.
- A call with `...rest` keeps the tags of the arguments before the spread.
- Top-level code (`globalInitTags` in `sectionAssembler.ts`) calls `compileValue` like every other copy. Today it depends on the order two places change the same node.
- `frameRecord` in `tagEmitter.ts` repeats `scopeToPrefix` in `lib/ir/prettyPrint.ts`. One shared function.
- `success` is found by its name in the builder today. It gets its row through the same list of built-in functions the builder already uses for `failure`, not a string compare of its own.
- More tests: `send(key, ...rest)` keeps `key`'s tags.
- Measure the timing again here. The limit is the 10% you set. If it is over, I bring numbers, not a workaround.

**Step 6. Tags cross a call as an argument and a return value.** Effort L, impact high. New in this version. It is built together with step 3.

Today tags cross a call through two side channels:

```ts
run.tagPass = tagPass;                        // set on the run; the body reads __run.tagPass
descriptor.tags.result = tagPass?.result;     // the answer is written into the caller's object
```

A block, `runPrompt` and a resumable scope all call `setupFunction` under the same run, so the argument tags are deleted after the first read to stop a second reader taking them. That is a rule kept by a comment.

*The caller's side.* A call that is being copied uses `__callWithTags`, which returns `[value, tags]`. `__call` stays for a call whose value is not copied. The helpers behind a method call, `catch`, `try` and a pipe stage return the same pair. Deleted: the `result`, `forward` and `subject` fields of a call's tags, and every write into a caller's object. A call's `tags` field then holds only the tags of its arguments, and nothing changes it after it is built.

*The body's side.* Each call gets one record, made when the call's run is made, the way `callDepth` is:

```ts
type CallRecord = { argTags?: Record<string, TagRecord>; returnTags?: TagRecord };
```

- A function's own opening lines take `argTags` into its frame. `setupFunction` no longer does, so a block or `runPrompt` cannot take them, and the delete-after-read goes.
- `return value` writes `returnTags`. `AgencyFunction` reads it when the body finishes and returns the pair.
- A call can never see another call's record, because every call's run is made with a new one. Today that is an assignment with a comment saying "always set".

What I am not proposing, and why: passing the record as a second parameter of every generated function, and returning the pair from every body. It is the most explicit form. It changes the signature and every return path of every compiled function, including returns that pass through `finally` and interrupts. `docs/dev/compiler/codegen-run-parameter.md` records what the last such change cost. The record above is still written by the body and read by the runtime; what changes is that one call owns it and nothing else can reach it.

- Tests: a block called inside a function with tagged arguments does not receive them; `return identity(key)` keeps the tag through two calls; a tagged value returned through a pipe, a `catch` and a `try`.
- Timing: the pair is one small list per copied call. It is part of the measurement in step 3.

**Step 1. `std::tag` functions return the value.** Effort M, impact high.
`tag`, `setTags`, `removeTag`, `removeAllTags` and `redact` return their first argument with its tags changed. `getTags` is unchanged.

```ts
const city: string = tag("Rome", "kind", "place")
getTags(city)                  // { kind: "place" }
```

Inside `tag`, a runtime helper sets the tag on `tag`'s own parameter, and `return value` carries it back by the rule in step 3. Delete the name list, the import-path check, the "subject" sent with a call, and the two compile errors added for `tag`.

This step also fixes a bug that is in #1789 now: the first tag in a program is lost when it is set inside a called function, because the caller decided not to collect tags while the switch was still off. Fix: turn the switch on when `lib/stdlib/tag.ts` loads.
- Test: `mark("Rome")` then `getTags`, in a test file that is alone in its process.
- `tag` takes and returns `any`. The guide tells users to write the type.

**Step 4. One function writes a value and its tags together.** Effort M, impact high. Finding A.
The four runtime writers use it, each with the tags that are right for it:

- `argOverrides.ts`: no tags. The value is new.
- global overrides in `resumeSetup.ts`: no tags.
- `rebind.ts`: the tags of the record's fields.
- `paramChecks.ts`: keeps the current tags when the checked value is the same value.

Generated code does not call this function; it emits the lines shown in step 3.
- Tests: an argument override on a tagged parameter removes the tag; a `key: string!` parameter keeps its tag.
- Known limit, for the guide: a checked record parameter (`headers: Headers!`) is copied by the check, and its fields lose their tags. Not fixed here.

**Step 5. Bind arguments once.** Effort M, impact medium. Finding B.
The one binding reports where each argument landed, and tags are placed from that. The silent `catch` is deleted.
- Test: a binding error is thrown, not swallowed.

**Step 7. Checkpoint edits get the tags path from the helper.** Effort S, impact low.
`resolveModule` and `resolveFrame` return the path to the tags beside the path to the values.
- Test: existing `lower.test.ts` cases.

**Cleanup in PR 1.** The nested ternary in `runner.ts`, the old names `hasAnyTags` and `setDurableObjectTagFlag`, and doc comments separated from their functions.

### Then merge PR 1's branch into PR 2's. #1790 will not build until step 10 is done, so step 10 is first.

### PR 2, #1790: secrets

**Step 10. The compiler stops rewriting the secret's call.** Effort M, impact high.
The compiler emits the call's arguments record once and hands it to the runtime with the function. The runtime saves the record and makes the call with the saved copy, on the first run and on resume.
- Test: the existing fixture `globalSecret.agency` and `tests/agency/secrets/`.

**Step 8. Secrets are matched by whole value.** Effort M, impact high. Your design. It replaces the mark, the hiding switch and the search.

When a checkpoint is finished, one pass walks all of it. A string that is exactly equal to a held secret's value is replaced by a reference to that secret:

```ts
secret KEY = env("API_KEY") with approve      // "sk-live-123"
const headers = { Authorization: KEY }
const label = "key is ${KEY}"
```

```json
{ "headers": { "Authorization": { "__nativeType": "Secret", "module": "main.agency", "name": "KEY" } },
  "label": "key is sk-live-123" }
```

On resume, each secret's function is called again, and then one pass replaces every reference with the new value, before anything else reads the checkpoint.

- The pass runs in `Checkpoint.fromStateStack`, over the finished checkpoint, where the search runs today. That is how every saved value goes through it: locals, arguments, globals, messages, branch results, a paused branch's interrupt data, drafts. Nothing is listed by hand, so a field added later is covered.
- It never looks inside a string. `label` above is saved as text.
- It runs only when the run holds a secret. A secret that is null or empty matches nothing.
- Copies kept in memory are untouched, so nothing needs to be told "hide" or "keep".

Deleted: the `__secret` mark in tag records, the six guards in `std::tag`, `secretsIO` with `withSecretsHidden` and `withSecretsFilled`, `fillSecrets`, the refusal of a secret in a list or in `.partial`, and `secretSearch.ts`.

- Tests: a secret in a local, a record field, a list, a message, a fork branch's result and a paused branch's interrupt data is written as a reference and is back after resume; a node that returns `{ Authorization: KEY }` to TypeScript returns the value; `removeAllTags(KEY)` changes nothing about the secret; `label` above is saved as text.

**Step 12. The resume's copy of the globals is its own kind of store.** Effort S, impact medium.
Checked against step 8, and still needed. While secrets are being read again, that copy still holds references. Its `get` gives a secret's new value once it has been read, and stops with an error for a global that still holds a reference to a secret not yet read. It overrides `clone` too, so a fork inside a secret's function follows the same rule. The ordinary store loses the check on every read.
- Test: a secret whose function forks and reads an earlier secret, resumed.

**Step 13. One list of held secrets.** Effort S, impact low.
The log scrubber and the pass in step 8 read one in-memory list of name and value.

**Step 14. Read secrets again in declaration order.** Effort S, impact medium.
Run the registry's functions in the order their files appear in the checkpoint's secret records. No new saved field.
- Test: two files, the second's secret reads the first's, loaded in the opposite order, resumed.

**Step 11. Parser and checks.** Effort S, impact medium.
- The `secret` parser is written with parser building blocks, and builds the `string | null` type directly.
- "A secret cannot be another secret's argument" and "a secret must be a call" become numbered type checker diagnostics, using `walkNodes`. As you decided, a user who leaves the type checker off does not get them. The runtime still refuses the first: `declareSecret` compares the arguments it is about to save with the held secrets.
- Test: each diagnostic with its number; the runtime refusal with the type checker off.

**Step 15. Smaller items.** Effort S. The nested ternary in `taggedReviver.ts`. The unused `underList` parameter. A checkpoint edit and a resume override both refuse to set a secret's own global, found by name in the secret records. The rule for `restore()` is not changed.

### Both PRs

**Step 16. Docs, changelog, PR descriptions.** Effort M.
Rewrite the tags guide for the new `tag`, and the secrets guide for step 8. Update both dev docs. Add a changelog entry that says a bare `tag(x, ...)` statement no longer tags `x`. Add a "Shortcuts taken" section to each PR description, empty or not.

## Key decisions

- **`tag` returns the value.** Cost: a bare `tag(x, "k", 1)` does nothing, silently, and the result is typed `any`.
- **One rule for a copy:** get the value and its tags, then store both.
- **Secrets are matched by whole value, never by part of a string.** What this costs, so you can confirm each:
  - A secret inside a longer string is saved as plain text, with no error. The search that refused such a checkpoint is deleted.
  - A value that equals a secret by chance is saved as a reference too. If the secret changes between pause and resume, that value changes with it.
  - The same is true of a string the runtime wrote, such as a function named `test` when a secret is `"test"`.
  - Two secrets with the same value: a copy is saved as a reference to the one declared first.
  - A record's field name is never replaced, only values.
- **The switch stays shared by the process.** A run is copied on every call, so a flag on it would not reach the caller.
- **The secret checks live in the type checker**, so a default compile does not run them.
- **The registry for secrets stays.** Folding it in means changing module initialization.
- **Tags cross a call as an argument and a return value**, not through a field on the run or a write into the caller's object.
- **Order:** steps 2, 3 with 6, 1, 4, 5, 7 for PR 1; merge; steps 10, 8, 12, 13, 14, 11, 15 for PR 2; step 16 for both.

## Decisions I need from you

- **Step 6, the body's side.** I recommend the per-call record. The alternative is a parameter and a paired return on every compiled function, described in step 6 with its cost. Say if you want that one.

A general "result ignored" check goes to a separate ticket.

## Risks and unknowns

- **Step 3 is the largest and least certain.** I have read where the builder asks for tags (about 30 call sites) but not every line of each consumer. If one cannot use `compileValue`, I stop and bring it to you.
- **Step 6 changes what a copied call returns.** I have read `__call`, `__callMethod`, `__catchResult`, `__pipeBind` and `AgencyFunction.run`. I have not read how a paused call's result is stored and read back on resume. I convert one site first (a plain assignment from a call), run the resume tests, and stop if a pause or a resume does not fit the pair.
- **Step 6 needs the call's record before the run is made**, and today the arguments are bound after. If moving the binding changes which error a bad call reports first (host refusal, call depth, bad arguments), I stop and ask.
- **Step 3 changes most fixtures**, because a copy that can carry tags now goes through two constants. The timing check in that step is the guard.
- **Step 8's reference must not be mistaken for a program's record.** The checkpoint format already escapes a program's own `__nativeType` key in stored values. I confirm first that this holds for every part of a checkpoint, messages included. If a part does not, I stop and bring it to you.
- **Step 8 rests on "every program value is a plain string in the finished checkpoint".** If some part stores values as a string of JSON, the pass would miss them. I check this first, and the six tests in step 8 each cover one part.
- **Step 1's helper** must reach `tag`'s own frame. `stdlib/thread.ts` does the same with `stack.lastFrame()`. Confirmed first.
- **The saved layout changes.** Formats 4 and 5 have not shipped, so no extra format bump. Both PRs should land before the next release.
- **The full Agency suite runs only in CI**, and #1790 gets no CI until it is based on `main`.

## Files, largest diff first

- `lib/backends/typescriptBuilder.ts`
- `lib/backends/typescriptBuilder/tagEmitter.ts` (mostly deleted)
- `lib/backends/typescriptBuilder/pipeChainEmitter.ts`, `assignmentEmitter.ts`, `sectionAssembler.ts`
- `lib/runtime/state/shadowMetadata.ts` (secret parts deleted), `stateStack.ts`, `globalStore.ts`
- `lib/runtime/agencyFunction.ts`
- `lib/runtime/secrets.ts`, `resumeSetup.ts`, `state/checkpointStore.ts`, `state/context.ts`
- `lib/runtime/revivers/index.ts`, `taggedReviver.ts`
- `lib/backends/typescriptBuilder/secretEmitter.ts` (mostly deleted)
- `lib/stdlib/tag.ts`, `stdlib/tag.agency`
- `lib/runtime/result.ts` (for `try`)
- `lib/parsers/parsers.ts`, `lib/typeChecker/` (one new checks file, diagnostics)
- `lib/runtime/argOverrides.ts`, `rebind.ts`, `paramChecks.ts`
- `lib/runtime/state/checkpointPatch/addresses.ts`, `lower.ts`
- `lib/runtime/state/secretSearch.ts` (deleted)
- `lib/backends/typescriptBuilder/nameClassifier.ts` (tag code deleted)
- tests under `tests/agency/shadow/`, `tests/agency/secrets/`, `tests/agency/tag*.agency`, `tests/agency-js/`
- regenerated fixtures, guides, dev docs, changelog
