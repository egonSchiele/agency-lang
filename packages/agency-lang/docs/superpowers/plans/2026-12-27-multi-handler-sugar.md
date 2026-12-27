# Several handler functions after `with`

Issue: #960

## Goal

Let a `handle` block name several handler functions in one list. The parser turns the list into nested `handle` blocks, so no later stage changes how it runs or checks handlers.

Today you nest two blocks:

```ts
handle {
  handle {
    print(deleteNotes())
  } with superviseHandler
} with policyHandler
```

With this change you can write:

```ts
handle {
  print(deleteNotes())
} with (superviseHandler, policyHandler)
```

The first name becomes the innermost block.

## Steps

Effort is relative. "Small" is under about 40 changed lines.

- **Parse the list.** Accept two or more names in parentheses after the `with` of a `handle` block. Effort: small. Impact: high, this is the feature.
- **Build the nested blocks.** Add `nestedHandleBlocks` to `lib/types/handleBlock.ts`. It takes the parsed block and its handlers and returns the outermost `HandleBlock`. Effort: small. Impact: high.
- **Print the list back.** `agency fmt` prints the list when the author wrote a list, and nested blocks when the author wrote nested blocks. Effort: small. Impact: high, because otherwise formatting a file undoes the feature.
- **Write the error messages.** Effort: small. Impact: medium.
- **Test.** Effort: medium, and the largest part of the diff. Impact: high.
- **Document.** Add one section to the handlers guide and one to the developer doc on handler aliases. Effort: small. Impact: medium.

## Key decisions

### 1. Grammar: a list has at least two names

| Written after `with` | Result |
| --- | --- |
| `(intr) { ... }` | An inline handler, as today. |
| `(f1, f2)` | A list. |
| `(f1)` | An error, as today: "expected `{` to open handler body". |
| `(f1, f2) { ... }` | An error: a handler function takes one parameter. |
| Anything else that starts with `(` | An error: `HANDLER_LIST_MESSAGE`. |

After `with (`, the parser tries the inline handler first. If that does not match, it checks for several parameters followed by a `{`. Then it tries the list, and reports `HANDLER_LIST_MESSAGE` if the list does not match either. Every refused form therefore gets a clear message, wherever the mistake is in the list.

Refusing `(f1)` protects an author who forgot the body of `with (intr) { ... }`. If it were accepted, it would register a handler named `intr`, and nothing would report the mistake until the first interrupt. The existing message gains one sentence: to use a function you already have, write its name without parentheses.

The names may sit on separate lines, and a trailing comma is allowed, as in call arguments. `commaDelimitedList` already parses lists this way. Each entry is read with `variableNameParser`, so `(1, 2)` is refused. A comment inside the list is refused, so the formatter can never drop one.

**Assignment form.** `let res = handle (deleteNotes()) with (f1, f2)` works too. `agency fmt` already rewrites this form to a `handle` block, and it will print that block with the list.

This form allows a line break before `with`, and neither `handle` nor `with` is a reserved name. This program parses today as an assignment and a call:

```ts
let r = handle(1)
with(r, r)
```

It must keep that meaning. When a line break stands before `with`, the parser does not try the list and does not report the list messages.

**Single statements.** `deleteNotes() with (f1, f2)` stays an error. That shorthand accepts only `approve`, `reject` and `propagate`. Today `print(1) with (f1, f2)` and `print(1) with (f1)` report "cannot read the statement that starts here", and `print(1) with(f1, f2)` tells the author to add a `;`, which would run the call with no handler. All three will report the existing `WITH_NOT_ALLOWED_HERE_MESSAGE`, which tells the author to write a `handle` block.

### 2. The list holds names only

An entry is any variable name. That includes `approve`, `reject` and `propagate`, because the nested form allows them and refusing them would take an extra check. The documentation does not use them in an example. In `with (approve, policyHandler)`, `approve` approves everything that `policyHandler` passes on.

Inline handlers, `on` clauses and calls such as `f1.partial(...)` are refused. `HANDLER_LIST_MESSAGE` says to store a partial in a `const` and list that name. A policy is data, so it needs a handler function that calls `checkPolicy`, as it does today.

### 3. The parser builds ordinary nested blocks

This is the approach the `on`-clause alias uses. The parser reads the handlers into an array, and `nestedHandleBlocks` builds the blocks from it. One handler gives exactly the tree we have today.

I checked this with a throwaway copy of the built compiler:

- The list and the hand-written nested form compiled to the same JavaScript, apart from the file name, the module fingerprint and the source positions. Resuming after an interrupt therefore replays both handlers the same way.
- `agency interrupts` listed both handlers. It tells handlers apart by block, so sharing a line does not merge them.
- A list at the top level of a file gave AG3018 once, as a single handler does.

Every block built from a list gets the source position of the whole `handle` statement. `withLoc` sets the position only on the object its parser returns, so `nestedHandleBlocks` runs after `withLoc` and copies the position to each block. Errors, `agency interrupts` and editor folding then point at the `handle {` the author wrote.

### 4. A marker for the formatter

The `on`-clause alias leaves no trace, and `agency fmt` rewrites it. A list has to survive formatting, so each inner block gets an optional field, `fromHandlerList: true`.

The formatter collects names from the outside in. It continues while a block has a named handler and its body is exactly one marked `handle` block that also has a named handler. Otherwise it prints nested blocks. If a later pass adds a statement between two blocks, or drops the marker, the output is the nested form, which means the same thing. No handler or statement can be lost.

No walker needs a change to keep the marker. The formatter runs on the freshly parsed tree. The passes that copy a `handle` block spread the old one: `lib/utils/bodySlots.ts`, `lib/lowering/patternLowering.ts` and `lib/preprocessors/liftCallbacks.ts`. The passes in `typescriptPreprocessor.ts` change blocks in place. Nothing except the formatter reads the marker.

### 5. What the order changes

The first name is innermost, as the issue asks. The order never changes the verdict: a reject wins, then propagate, then approve. I checked each statement below in `runHandlerChain` (`lib/runtime/interrupts.ts`) and `lib/runtime/effectMerge.ts`, and ran all but the three marked "read only".

- **A reject ends the chain.** Handlers listed after it are not asked.
- **The last approval's value wins.** An `approve()` with no value replaces an earlier value with nothing.
- **Exceptions to the value rule.** For `std::guard`, budgets add up and messages join from the first handler outwards (read only). `std::workflow::review` keeps the earlier value when a later approval has none (read only). So does any effect when one approval comes from a child process and the other from its parent (read only).
- **An interrupt raised inside a handler function reaches the other handlers in the list, in either order.** The runtime skips only the handler that is running. The issue says the order decides this, and that is not what the runtime does.

The guide section states the first two, links to the guards page, and states the last one. The exceptions for reviews and child processes go in the developer doc.

The guide's sentence that "every single handler up the chain gets executed" is wrong today, because a reject ends the chain. This change corrects it. `CLAUDE.md` says something similar in step 2 of the interrupt lifecycle. That file is the owner's, so the pull request proposes the new wording and does not edit the file.

## Risks and unknowns

- **A misspelled handler name is not reported.** Today `with nosuch` passes the type checker. The first interrupt then fails with "nosuch is not defined", and the guarded action does not run. A list gives an author more names to misspell. This gap exists already, so I suggest a separate issue.
- **The debugger stops more than once on the `handle` line.** Each block is a step, and the blocks of a list share a line. This comes from reading `Runner.handle`. I have not run it in the debugger.
- **`agency interrupts` prints the list in reverse.** Handlers on one line come out outermost first. Its output does not promise an order within a line, so the plan leaves it.
- **Models see the form only in the guide.** `docs/site/guide` is copied into `stdlib/docs`, so a model that opens `handlers.md` reads the new section. The tutorial prompt and the shipped skill stay as they are. `docs/dev/agents/agency-writer-prompt.md` says to show one form for each construct and to measure a change. They also repeat the wrong sentence about every handler running, which is left for that follow-up.

## Files to touch, largest diff first

1. `lib/parsers/handleBlock.test.ts`
2. `tests/agency/handlers/handle-list.agency` and `handle-list.test.json` (new)
3. `lib/parsers/parsers.ts`
4. `lib/types/handleBlock.ts`
5. `lib/backends/handlerListFormat.test.ts` (new)
6. `docs/site/guide/handlers.md`
7. `lib/backends/agencyGenerator.ts`
8. `lib/parsers/messages.ts` and `lib/parsers/errorExamples.test.ts`
9. `lib/analysis/interrupts.test.ts`
10. `docs/dev/language/on-clause-handlers.md`, and the list table in `docs/dev/compiler/trailing-comments.md`

## Tests

"Guard" marks a test that already passes on main.

**Parser**, in `handleBlock.test.ts`:

- Lists of two and three names parse to the same tree as the hand-written nested form, ignoring positions and the marker. This is the main safety test. An equal tree means every later stage treats the two forms alike.
- The assignment form does the same.
- Every block has the position of the whole statement.
- `let r = handle(1)` followed by `with(r, r)` on the next line is an assignment and a call. (Guard.)
- `(f1, f2,)` parses, and `(f1,)` is refused.
- `(intr) { ... }` is an inline handler, and `(f1)` is an error. (Guard.)
- Each refused form gives its message, with the mistake first in the list and second in the list.
- `print(1) with (f1, f2)`, `with (f1)` and `with(f1, f2)` give the message about `handle` blocks.

**Error examples**, in `errorExamples.test.ts`: the example inside `HANDLER_LIST_MESSAGE` parses.

**Formatter**, in `handlerListFormat.test.ts`:

- A list stays a list, and formatting twice changes nothing.
- A list inside a list stays that way.
- A list over several lines becomes one line, and a comment after the `)` is kept.
- Hand-written nested blocks stay nested. (Guard.)
- Lists whose tree was edited after parsing print as nested blocks, so nothing is dropped: one with an extra statement beside a marked block, and one with an inline outer handler.

**Execution**, in `handle-list.agency`, with no model calls:

- An inner approve and an outer reject: both are asked, and the action is rejected.
- A reject first: the action is rejected, and the second handler is not asked.
- Two approvals with values: the second value is used.
- Resume: both handlers pass on the first interrupt, and the user approves it. After the resume, both are asked about a second interrupt and the second handler rejects it.

**`agency interrupts`**, in `interrupts.test.ts`: one interrupt under a list reports both names on the `handle` line.

## Review

`2026-12-27-multi-handler-sugar-review.md` has the review. I reproduced its three required fixes on the built compiler and adopted all of them, along with its smaller suggestions. Two of its corrections are not in this change: the wording in `CLAUDE.md`, for the reason above, and the description of `propagate` in `docs/site/guide/builtins.md`, which is a separate page and a separate mistake.

## Pull request

One pull request, based on `main`.
