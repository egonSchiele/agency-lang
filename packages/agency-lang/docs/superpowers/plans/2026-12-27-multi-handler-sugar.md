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
| `(f1, f2) { ... }` | A new error. An inline handler takes one parameter. |

An inline handler takes exactly one parameter, so a comma after the first name can only mean a list. The parser never has to look past the `)`, or across a newline, to tell the two apart.

Refusing `(f1)` keeps that true. If it were accepted, an author who forgot the body of `with (intr) { ... }` would register a handler named `intr`, and nothing would report the mistake until the first interrupt. The existing message gains one sentence: to use a function you already have, write `with f1`.

The names may sit on separate lines, and a trailing comma is allowed, as in call arguments. `commaDelimitedList` already parses lists this way. A `//` comment inside the list is refused, because keeping it would mean storing comments on the block. Refusing it means the formatter can never drop one.

**Assignment form.** `let res = handle (deleteNotes()) with (f1, f2)` works too. It uses the same parser for the part after `with`, so excluding it would take extra code. `agency fmt` already rewrites this form to a `handle` block, and it will print that block with the list.

**Single statements.** `deleteNotes() with (f1, f2)` stays an error. That shorthand accepts only `approve`, `reject` and `propagate`, and refuses even one function name today. The current error for a list there is "cannot read the statement that starts here". This plan makes it the existing `WITH_NOT_ALLOWED_HERE_MESSAGE`, which tells the author to write a `handle` block.

### 2. The list holds names only

An entry is any name you can already write alone after `with`. That includes `approve`, `reject` and `propagate`, which the parser already reads as function names. Refusing them would take an extra check, and `with (approve, policyHandler)` is useful.

Inline handlers, `on` clauses and calls such as `f1.partial(...)` are refused. A policy is data, so it needs a handler function that calls `checkPolicy`, as it does today. Every refused form gets one message, `HANDLER_LIST_MESSAGE`. It says that a list holds the names of two or more handler functions, and shows an example.

### 3. The parser builds ordinary nested blocks

This is the approach the `on`-clause alias uses. The parser reads the handlers into an array, and `nestedHandleBlocks` builds the blocks from it. One handler gives exactly the tree we have today.

I checked this with a throwaway copy of the built compiler:

- The list and the hand-written nested form compiled to the same JavaScript, apart from the file name, the module fingerprint and the source positions. Resuming after an interrupt therefore replays both handlers the same way.
- `agency interrupts` listed both handlers. It tells handlers apart by block, so sharing a line does not merge them.
- A list at the top level of a file gave AG3018 once, as a single handler does.

Every block built from a list gets the source position of the whole `handle` statement. Errors, `agency interrupts` and editor folding then point at the `handle {` the author wrote.

### 4. A marker for the formatter

The `on`-clause alias leaves no trace, and `agency fmt` rewrites it. A list has to survive formatting, so each inner block gets an optional field, `fromHandlerList: true`.

The formatter collects names from the outside in. It continues while a block's body is exactly one marked `handle` block with a named handler. Otherwise it prints nested blocks. If a later pass adds a statement between two blocks, or drops the marker, the output is the nested form, which means the same thing. No handler or statement can be lost.

No walker needs a change to keep the marker. The formatter runs on the freshly parsed tree. The passes that copy a `handle` block spread the old one: `lib/utils/bodySlots.ts`, `lib/lowering/patternLowering.ts` and `lib/preprocessors/liftCallbacks.ts`. The passes in `typescriptPreprocessor.ts` change blocks in place. Nothing except the formatter reads the marker.

### 5. What the order changes

The first name is innermost, as the issue asks. The order never changes the verdict: a reject wins, then propagate, then approve. The order does change three things besides who is asked first. I ran nested handlers in both orders to confirm the first two. The third, and the case of an `approve()` with no value, come from reading `lib/runtime/effectMerge.ts`.

- **A reject ends the chain.** If `f1` rejects, `f2` is never called. Anything `f2` would have logged is not logged. The caller gets the message of the handler that rejected.
- **The last approval's value wins.** With `approve("a")` in `f1` and `approve("b")` in `f2`, the raise receives `"b"`. An `approve()` with no value in `f2` replaces `"a"` with nothing.
- **Guard messages join in list order.** For `std::guard`, added budgets are summed in either order, and the messages are joined from `f1` outwards.

The guide will state these. It must not say that order only decides who is asked first. The guide also says that "every single handler up the chain gets executed", and the same change will correct that sentence to mention that a reject stops the chain.

## Risks and unknowns

- **A misspelled handler name is not reported.** Today `with nosuch` passes the type checker. The first interrupt then fails with "nosuch is not defined", and the guarded action does not run. A list gives an author more names to misspell. This gap exists already, so I suggest a separate issue.
- **The debugger stops more than once on the `handle` line.** Each block is a step, and the blocks of a list share a line. This comes from reading `Runner.handle`. I have not run it in the debugger.
- **`agency interrupts` prints the list in reverse.** Handlers on one line come out outermost first. Its output does not promise an order within a line, so the plan leaves it.
- **Models will not know the form.** The prompts that teach Agency to models stay as they are, because changing them needs its own measurement.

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
10. `docs/dev/language/on-clause-handlers.md`, its line in `CLAUDE.md`, and the list table in `docs/dev/compiler/trailing-comments.md`

## Tests

**Parser**, in `handleBlock.test.ts`:

- A list of two and a list of three parse to the same tree as the hand-written nested form, ignoring positions and the marker. This is the main safety test: an equal tree means every later stage treats the two forms alike.
- The assignment form does the same.
- Every block has the position of the whole statement, so errors point at the written form.
- `(intr) { ... }` is still an inline handler, and `(f1)` is still an error.
- `(f1, f2) { ... }`, an inline handler in a list, a comment in a list, and `deleteNotes() with (f1, f2)` each give the intended message.

**Error examples**, in `errorExamples.test.ts`: the example inside `HANDLER_LIST_MESSAGE` parses.

**Formatter**, in `handlerListFormat.test.ts`:

- A list stays a list, and formatting twice changes nothing.
- Hand-written nested blocks stay nested.
- A list over several lines becomes one line, and a comment after the `)` is kept.
- A tree with an extra statement beside a marked block prints as nested blocks with that statement. This guards against dropping code.

**Execution**, in `handle-list.agency`, with no model calls. Each handler records that it was asked:

- `with (approver, rejecter)` asks both, and the action is rejected.
- `with (rejecter, approver)` is also rejected, and only the rejecter is asked.
- `with (firstApprover, secondApprover)` asks both in that order, and the second value is used.
- With two handlers that pass, the interrupt goes to the user. After the user approves, a second interrupt in the same block still reaches both handlers. This covers registration on resume.

**`agency interrupts`**, in `interrupts.test.ts`: one interrupt under a list reports both names on the `handle` line.

## Pull request

One pull request, based on `main`.
