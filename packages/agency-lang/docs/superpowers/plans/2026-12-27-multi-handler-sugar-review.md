# Review: several handler functions after `with`

Plan: `docs/superpowers/plans/2026-12-27-multi-handler-sugar.md`. Issue: #960.

The design is sound. A list becomes the same tree as hand-written nested blocks, so every handler in it is registered wherever the nested form registers it, including on resume. There are three things to fix in the plan before building, all in the grammar, the error messages and the documentation.

I built a throwaway copy of the v0.61.2 compiler with the list form added, following the plan. "The prototype" below means that copy. I have deleted it. "Today" means the built CLI at main's commit.

## Must fix

### 1. One program that runs today would silently change meaning

The plan says a comma after the first name "can only mean a list". That is false in the assignment form, because `handleExprAssignmentParser` allows a line break between `handle (…)` and `with`. Neither `handle` nor `with` is a reserved name:

```ts
def handle(x: number): number {
  print("handle called")
  return x
}
def show(a: number, b: number) {
  print("show ${a} ${b}")
}
node main() {
  let with = show
  let r = handle(1)
  with(r, r)
  print("end ${r}")
}
```

Today this prints `handle called`, `show 1 1`, `end 1`. The prototype prints only `end 1`. It read the two lines as `handle { let r = 1 } with (r, r)`, so both calls disappeared and two handlers named `r` were registered. The type checker reported nothing in either case.

Few people will write this program, but the fix is one condition. In the assignment form, do not try the list when a line break stands between the `)` and `with`. The same condition must apply to the new error message in item 2, or that message would refuse calls such as `with(r + 1, 2)`. The `handle { ... }` form does not need the condition, because it is never valid without `with`.

Add a parser test with the last three lines of `main`, expecting an assignment and two calls. It passes on main and guards against the change.

### 2. The stated rule does not give refused forms their message

The plan says that every refused form gets `HANDLER_LIST_MESSAGE`. It also says the parser recognizes a list by the comma after the first name. Several refused forms have no comma directly after a first name. In the prototype these still gave "cannot read the statement that starts here":

```ts
with ((intr) { return approve() }, f2)
with (f1.partial(a: 1), f2)
with (f1 // why
  , f2)
with ()
```

The first two are the mistakes an author is most likely to make. With the refused entry second, as in `(f1, f2.partial(a: 1))`, the prototype did give the list message.

Proposed rule: after `with (`, try the inline handler first, as today. If it does not match and has not already reported an error of its own, try the list. If the list does not match either, report the list message. The line-break condition from item 1 applies to all of this.

Two details of the messages also need deciding:

- `(f1, f2) { ... }` needs its own sentence. The table says the error is that an inline handler takes one parameter. Decision 2 says every refused form gets one message about lists of names. An author who wrote `with (intr, data) { ... }` wants the first explanation.
- `HANDLER_LIST_MESSAGE` should say what to do with `f1.partial(...)`: store it in a `const` and list that name. I ran `const policy = lim.partial(max: 3)` followed by `with (approve, policy)`, and it works.

The parser tests should put each refused form first in the list as well as second.

### 3. The documentation of order is incomplete, and one example is risky

I checked each claim about order in `lib/runtime/interrupts.ts` and `lib/runtime/effectMerge.ts`, and by running nested handlers in both orders. The main claims are right:

- A reject ends the chain. `runHandlerChain` returns at the first reject, so later handlers are not called. The guide's "every single handler up the chain gets executed" is wrong today, and the plan is right to correct it.
- With `approve("a")` then `approve("b")`, the raise receives `"b"`. A later `approve()` with no value replaces `"a"` with nothing.
- For `std::guard`, budgets add up and messages join from the first handler outwards. `docs/site/guide/guards.md` already says this, so link to it.

These points are missing or wrong:

**The value rule has exceptions.** `std::workflow::review` keeps the earlier value when a later `approve()` has none (`keepGivenAnswer`). So does any effect when the two approvals come from a child process and its parent (`DEFAULT_MERGE_IPC`). The plan states the rule without exceptions.

**An interrupt raised inside a handler function reaches every other handler in the list, in either order.** The issue says order decides which handler hears it, and the plan does not mention the difference. The runtime skips only the handler that is running. I nested `f1` with `asks`, a handler that raises an interrupt of its own, in both orders. `f1` answered that interrupt both times. The guide says such an interrupt "needs to be handled by an outer handler", which leaves out the inner ones.

**`with (approve, policyHandler)` should not be called useful.** The plan gives it as the reason to allow builtin names. I ran `with (approve, policy)`, where `policy` raises an interrupt of its own and then passes. `approve` answered the policy's own interrupt, and it also approved the deletion that the policy had passed on. Without `approve`, that deletion would have gone to the user. Allowing builtin names is still right, because the nested form allows them. Do not use this example in the guide, the messages or the tests.

Proposed text for the guide section on lists:

> The handlers are asked in the order you list them. The order never changes whether an interrupt is approved, rejected or sent to the user. It changes two things:
>
> - A reject ends the chain, so handlers listed after it are not asked. Put a handler that logs every interrupt first.
> - If several handlers approve with a value, the last one in the list decides the value. An `approve()` with no value also replaces an earlier value. Guards are different: see [guards](/guide/guards).
>
> If a handler function raises an interrupt itself, the other handlers in the list are asked about it, wherever they are in the list.

Proposed replacement for the existing sentence in the guide:

> But with handlers, an approval does not end the search. Every handler up the chain is asked until one rejects. If any handler rejects, the interrupt is rejected.

Put the `std::workflow::review` and child-process exceptions in the developer doc.

"Never changes the verdict" also assumes that no handler fails. With `(rej, nosuch)` the action is rejected with "no". With `(nosuch, rej)` the raise fails with "nosuch is not defined". The action does not run in either case, so one sentence in the developer doc is enough.

## Should fix

### 4. Read list entries with `variableNameParser`

`with 123` parses today and passes the type checker, because `functionRefHandlerParser` uses `identifierParser`, which accepts a leading digit. If the list copies that, `with (1, 2)` registers two handlers named `1` and `2`. The prototype did this. The action still does not run, because calling the "handler" fails. `variableNameParser` refuses these and still refuses names that start with `__`. The comment above `paramNameParser` in the same part of `parsers.ts` gives this reason for using it. The single-name form can stay as it is.

### 5. Cover the nearby spellings of the single-statement form

The plan moves `deleteNotes() with (f1, f2)` to `WITH_NOT_ALLOWED_HERE_MESSAGE`. Two close variants also need it:

- `print(1) with (f1)` reports "cannot read the statement that starts here" at the closing `}` on the next line.
- `print(1) with(f1, f2)`, with no space, tells the author to put `;` before `with`. Following that advice runs the call with no handler around it, and the only sign is warning AG4004, "Function 'with' is not defined". `textAfterStatementMessage` tests for `with` followed by a space or tab, so it must also accept `(`.

### 6. Say where the inner blocks get their position

`withLoc` sets `loc` only on the object its parser returns. If `nestedHandleBlocks` runs inside `withLoc`, the inner blocks have no position. They are then missing from the source map, and `agency interrupts` prints line 0 for them. Build the nested blocks after `withLoc` has run and copy its `loc` to each one. The planned position test catches the mistake, so this only needs a sentence in the plan.

### 7. State when the formatter may fold blocks

The plan checks the inner block: one statement, marked, with a named handler. The outer block must also have a named handler. The parser never builds an inline outer block around a marked inner one, but a program that edits the tree can. Folding such a block would drop the inline handler from the output. Print nested blocks in that case and add it to the hand-built tree test.

### 8. Make the resume test check a verdict, and trim the others

The resume test is the important one, and the plan has it. As written, the second handler only passes, so the test shows that both were asked and not that a later handler can still refuse. I ran this version on the prototype:

```ts
def f2(data) {
  asked.push("f2 ${data.data.n}")
  if (data.data.n == 2) { return reject("two") }
  return pass()
}
```

The user approved the first interrupt. After the resume both handlers were asked again and `f2` rejected the second. The record was `f1 1, f2 1, f1 2, f2 2`. The assignment form gave the same record. This version needs only one scripted answer.

`tests/agency/handlers/handle-nested.agency` already covers inner approve with outer reject, inner reject with outer approve, both approve and both pass. The equal-tree parser test carries those results over to the list. Keep the reject test that the issue asks for and the resume test. Keep the test that the second value is used, because `handle-nested.agency` and `handle-approve-value.agency` do not check which of two values wins. The `with (rejecter, approver)` test is optional.

Tests to add:

- `(f1, f2,)` parses, and `(f1,)` is refused with the list message.
- `(1, 2)` is refused.
- `handle { handle { ... } with (f1, f2) } with (f3, f4)` formats to itself. The prototype did this correctly, because the outermost block of each list has no marker.

These planned tests pass on main, so describe them as guards: `(intr) { ... }` is still inline, `(f1)` is still an error, hand-written nested blocks stay nested, and the hand-built tree prints as nested blocks. The others fail on main.

### 9. The statement about models is not accurate

The plan says models will not know the form. `docs/site/guide` is copied into `stdlib/docs`, and the Agency writer's docs tools list `handlers.md`, so a model that opens that page will see the new section. That is fine, but the plan should say so.

The incorrect sentence about every handler running also has copies:

- `stdlib/agents/prompts/agency-tutorial.md`
- `lib/agents/agency-agent/skills/agency-lang/agency-basics.md`
- the rules in `stdlib/agents/agency/coding.agency`
- `packages/agency-lang/CLAUDE.md`, step 2 of the interrupt lifecycle. Step 3.d there says a reject is immediate, but it does not say later handlers are skipped.

Leave the prompts for a follow-up, since the plan is right that they need measuring. Correct `CLAUDE.md` in this change. Separately, `docs/site/guide/builtins.md` says `propagate` passes the interrupt to the next handler, which is wrong. It sends the interrupt to the user unless a handler rejects.

## Checked and correct

### The two settled decisions

**`with (f1)` stays an error.** This is sound. Today's error points at the missing body, which is the likelier mistake. Forgetting the body of `with (intr, data) { ... }` does now register two handlers, but no valid inline handler has two parameters. The first interrupt then fails and the action does not run.

**A misspelled name is a separate issue.** I confirmed that `with nosuch` passes the type checker and that the guarded action does not run. The list adds no new way for the action to run.

### Grammar

- Apart from item 1, I found no input that parses today and would parse differently.
- A line break or a block comment between `with` and `(` is an error today for every form, and stays one.
- Commas inside a type, as in `(intr: { a: string, b: number }) { ... }`, still parse as an inline handler, because the first name is followed by `:`.
- Multi-parameter inline handlers do not exist, and I found no plan for them.
- `with (f1, f2)` followed by `{` on the next line is refused. No statement can start with `{`, so this refuses nothing valid.

### Registration and safety

- The list and the hand-written nested form compiled to the same JavaScript, apart from file names, the fingerprint and source positions.
- `Runner.handle` registers a handler each time the block is entered, including on resume, and removes that same entry in a `finally`. That covers a pause, a `return`, a `break` and an error. I ran a `return` with a list, and a `return` and a `break` with nested blocks.
- The guards recorded for a handler are the same for every handler in a list, because nothing runs between the registrations.
- At the top level of a file, a list gives AG3018 once.

### Two blocks at one position

Nothing keys on position in a way that breaks:

- Step counters, handler guard records, debugger flags and coverage hits use the step path. The blocks of a two-handler list have different paths, such as `1` and `1.0`. A trace of a list showed separate entries for each.
- The source map stores the position as a value under the step path.
- `agency interrupts` identifies handlers by block and listed both.
- The type checker removes duplicate errors by code, message and position, which helps here.
- The debugger does stop once more for each extra handler. The trace shows a separate step for each block on the same line. I did not run the debugger itself.
- Coverage counts one more step for each extra handler. A line counts as covered when any of its steps ran.
- The editor receives two identical folding ranges. I did not test how editors show them.

### The marker

An optional field that only the formatter reads is an established pattern here: `viaRaise` on interrupts and `blockBody` on match arms. The `on` clause has no such field because `agency fmt` rewrites it on purpose. `patternLowering.ts`, `liftCallbacks.ts` and `bodySlots.ts` spread the old block, so the marker survives them. Losing it changes only how the block prints.

A comment after the `)` survived formatting in the prototype. A comment inside the list is refused, so the formatter cannot lose one.

### Later stages

- The type checker and `agency interrupts` gave the expected results on lists.
- The linter's unused-import rule counts names in a list as used.
- Go to definition, rename and references work from the word under the cursor, so they need no change. Names after `with` get no semantic highlighting today, and that stays the same.
- This repository has no TextMate or tree-sitter grammar to update.
- `agency doc` does not print function bodies, so it is not affected.

### Repo rules and anti-patterns

I found no anti-pattern in the plan. `nestedHandleBlocks` next to the type matches `handleBlockFor` in `lib/types/withModifier.ts`. The new list policy must be added to the table in `trailing-comments.md`, and the plan includes that. The changed line in `CLAUDE.md` must stay within 150 characters.
