# `async` calls

`async f()` runs `f` beside the statements that follow it in the same block.
The compiler rewrites the block into a `parallel` block, which the existing
parallel desugar turns into a `fork`. `async` adds two things to fork and
nothing else: one arm keeps the parent's conversation thread, and the join
returns an early `return` from the arm. Everything else is fork's
behaviour, so interrupts are batched and resumable and the checkpoint is
always complete.

The user guide is the `async` section of `docs/site/guide/concurrency.md`.

## Why a lowering to `parallel`

The need is work that runs beside the main reply without delaying it:
naming a conversation, extracting memories, compacting a thread. Two
constraints shape the design. A checkpoint must hold the whole execution
state, so a host can store it and resume months later in another process;
work still running when the checkpoint is taken is work the checkpoint does
not hold. And any function may raise an interrupt, callers never need to
know, and the user always gets to answer.

Two alternatives were set aside:

- A detached run that may not raise. It breaks the second constraint:
  every standard-library function that raises would be unusable inside it.
- A self-pausing task with its own checkpoint, modelled on `run()`. It keeps
  both constraints, but each thing `fork` gets for free needs its own rule:
  a `restore()` past the spawn would have to cancel the task, a node's
  result would need a shape for a value plus the task's interrupts, a
  handler that enclosed the spawn would have to be copied into the task's
  checkpoint, and a task spawned inside a branch would need a run-level
  registry because branch frames are discarded at the join.

A fork arm inherits all of those answers. Its cost is latency, not
correctness: the main arm's interrupt waits for the side arm to settle, and
the function's return waits for the side call.

## The lowering

`lib/preprocessors/asyncDesugar.ts` runs in `TypescriptPreprocessor.preprocess`
just before `desugarParallelBlocks`. It rewrites

```agency
let name = async nameConversation(msg)
const reply = llm(msg)
print(reply)
print(name)
```

into

```agency
const __async_arg_0 = msg
parallel(shared: true) {          // origin: "async"
  let name = nameConversation(__async_arg_0)
  seq {
    const reply = llm(msg)
    print(reply)
  }
}
print(name)
```

and `desugarOneParallel` (`lib/preprocessors/parallelDesugar.ts`) turns that
into

```agency
const __async_arg_0 = msg
let __arms_0 = fork(["arm_0", "arm_1"], shared: true) as __arm_0 {   // mainThread: 1
  if (__arm_0 == "arm_0") {
    let name = nameConversation(__async_arg_0)
    return { name: name }
  }
  if (__arm_0 == "arm_1") {
    const reply = llm(msg)
    print(reply)
    return __asyncDone({ reply: reply })
  }
}
if (!__asyncFinished(__arms_0[1])) {
  return __arms_0[1]
}
let name = __arms_0[0].name
let reply = __arms_0[1].reply
print(name)
```

The pieces, in the order they appear:

1. **The snapshot temporaries.** Each argument of the call that names
   anything, the receiver of a method call when it is a variable, and the
   callee when it is a function value in a variable (local or module-level)
   are copied into `const __async_arg_N` before the block. Without them, arm
   0 would read them inside its first step, after several awaits, and a
   write in arm 1's first statements could land first. Literals are left in
   place. Objects stay aliased, as for any call. A block argument stays on
   the call. A call is never copied, only what it reads: in
   `async client(tag).fetch()`, `client(tag)` runs in arm 0 and `tag` is the
   value copied. An argument that is itself a call names something, so it is
   copied too, and it runs before the fork.
2. **`shared: true`.** Globals stay shared, as they are between a plain call
   and the code after it.
3. **`mainThread: 1` on the fork.** A field on the synthesized `fork` call
   node (`FunctionCall.mainThread`), set by `forkCall` when the block has
   `origin: "async"`. There is no syntax for it: `fork(xs, mainThread: 1)`
   is the ordinary unknown-named-argument error. The builder passes it as
   the trailing argument of `runner.fork`, and `runForkAll` sets
   `shareThreads` on that one child (`BatchChild.shareThreads` in
   `runBatch.ts`). That child's run gets the parent's thread view, so the
   reply an `llm()` call makes in arm 1 lands in the conversation. Arm 0
   gets a subthread seeded from a copy of the active thread, as any fork
   branch does, so the side call's model messages stay off the
   conversation.
4. **The marked completion.** Arm 1 ends with
   `return __asyncDone({ ...bindings })` instead of the plain bindings
   object.
5. **The join check.** `if (!__asyncFinished(__arms_N[1])) { return
   __arms_N[1] }`, between the fork and the binding hoists.

## The block is always formed

A call with nothing beside it, `let x = async f()` followed at once by
`print(x)`, still lowers to the block, with an empty main arm. The side
call's model messages stay off the conversation because its arm runs on a
subthread (item 3 above), and that has to hold whether or not a statement
follows the `async` line. `tests/agency-js/handoff` pins it: a handoff
dispatched inside `async llm()` lands on the side call's subthread.

## Why returns are decided at the join

A fork arm's value is whatever the arm returned: the bindings object, or a
value an earlier `return` carried (`forkBlockSetup.mustache` returns
`runner.haltResult`, and `Runner.handle`, `ifElse`, loops, and `thread`
blocks propagate a halt). So the join only has to ask whether arm 1 reached
its end. If it did not, the value it returned is the enclosing function's
return value.

That covers a user `return` at any depth, a bare `return` (the value is
`undefined`), and the failure of an interrupt rejected directly in the arm.
It also covers the `return` statements the hoist pass writes for `?`. The
hoist pass runs after this lowering, so a pass that rewrote `return`
statements could not see those. A `return` inside a block argument still
returns from the block, because the block is its own closure, and the
check needs no list of closure boundaries.

The check has to be written by `desugarOneParallel`, because only that
function knows the `__arms_N` name, and because the hoists after it read
properties off the marked object.

`__asyncDone` and `__asyncFinished` live in `lib/runtime/asyncJoin.ts`. The
marker is a string key starting with `__`, which no Agency program can
write. It is not a Symbol, because a branch that finished while its sibling
waits on an interrupt has its result saved in the checkpoint as JSON.

## Where the join is

`asyncArm(list, index)` in `asyncDesugar.ts` decides it, and the type
checker's refusals read the arm through the same function.

- `let x = async f()`: just before the first later statement that mentions
  `x`. "Mentions" is `namesMentioned` in `parallelDesugar.ts`: every
  variable read, called function name, and assignment target that
  `walkNodes` reaches. `walkNodes` is the descent template hygiene and scope
  resolution already depend on, so a name inside a `with` statement, a
  `match` arm, a cast, or an interrupt's arguments is found.
- `async f()`: the end of the block.
- Either way, never after a top-level `goto`, `break`, or `continue`: the
  join moves to just before the first one, because a node transition or a
  loop exit cannot run inside a fork arm (a `goto` in a branch crashes
  checkpoint serialization).

`identifierSlots` is not the table for this. It answers where a name is
written in the user's file, so it drops every node without a source
position: the base of a `valueAccess` (`name` in `name.length`) and every
node the compiler creates.

## Why the calls lower first to last

```agency
let name = async nameConversation(msg)
let facts = async extractMemories(msg)
const reply = llm(msg)
saveTitle(name)
saveFacts(facts)
```

First to last: `name` joins at `saveTitle`, so its arm is
`[async extractMemories, reply]`. Lowering that arm, `facts` is not used in
it, so its join is the end of the arm. The result is
`nameConversation ‖ (extractMemories ‖ reply)`. The bindings compose:
`facts` is hoisted out of the inner block into the outer arm, and
`collectBindings` carries it out of the outer block.

Last to first would form `facts`'s block first, with `saveTitle(name)`
inside it. `name`'s first use would then be that block, its arm would be
empty, and `nameConversation` would run alone before everything else.

## The positions refused

`lib/typeChecker/asyncChecks.ts`, `asyncRefusals`. Tree-only, like
`unwrapRefusals`, and called from both the checker and
`checkTreeRefusalsOrThrow` in `buildSession.ts`, so `agency tc`, the editor, and a
compile with the checker off all report them. The lowering reports none of
them.

| Code | Position |
| --- | --- |
| AG1026 | inside an expression |
| AG1027 | module-level code or a parameter default (`hoistPositions` status `outsideBodies`) |
| AG1028 | a handler body (`hoistPositions` status `handlerBody`) |
| AG1029 | a callback body, which is a lifted `__cb_*` function by then |
| AG1030 | a direct arm of a `parallel` block |
| AG1031 | `?` on the async call |
| AG1032 | not a call |
| AG1033 | a `goto`, `break`, or `continue` nested inside the arm and not inside a loop that is itself in the arm |

The parser accepts `async` on any value access, as it always has, so these
errors carry a code and a location instead of a generic parse failure. The
one parse-time refusal is `async (x) => ...` as a block argument, which used
to be accepted and dropped.

The builder throws if a flagged call reaches codegen. That is a tripwire for
a toolchain bug; a user can never see it.

## An async call under `with`

```agency
let n = async plain(gatedArg(1)) with reject
```

lowers to

```agency
handle {
  const __async_arg_0 = gatedArg(1)
} with reject
parallel(shared: true) {
  seq {
    let n = plain(__async_arg_0) with reject
  }
  seq {
  }
}
```

`underTheHandler` in `asyncDesugar.ts` builds the `handle` block with `handleBlockFor` (`lib/types/withModifier.ts`), which the hoist pass also uses. The author
wrote the whole call under the handler, and the snapshot temporaries are part
of the call, so they run under it. The call keeps its `with` inside arm 0,
where the handler is on that arm's stack and answers nothing in arm 1.

Rules:

- The `handle` block holds only the temporaries. It must never hold the
  `parallel` block: a handler around the block is on the parent stack and
  would answer the interrupts of the statements that run beside the call,
  which the author did not put under `with`.
- A call with nothing to copy gets no `handle` block.
- The join is where it is for any async call.

`tests/agency/handlers/with-modifier-argument.agency` has the rows: the
argument's interrupt and the call's own interrupt under each builtin, and a
resume.

## Handlers in the two arms

A handler registered in one branch never answers an interrupt raised in a
sibling branch (`HandlerEntry.stack`, `inSiblingBranch` in
`lib/runtime/interrupts.ts`, and `docs/dev/runtime/interrupts.md`). Without
that rule, a side call that wraps itself in `with approve`, or is a
`preapprove()`d function, would approve the reply's interrupts for as long
as it runs. A handler around the whole block is on the parent stack, which
is an ancestor of both arms, so it answers both.

Each `handle` block removes its own entry when it ends
(`RuntimeContext.removeHandler`, by identity). The two arms enter and leave
their blocks in any order on the one shared list, so removing the newest
entry would take a sibling's handler away while it was still in its block,
and leave the caller's own handler applying after its block had ended.
`tests/agency/fork/handlers/handler-removed-by-its-own-block` covers both.

## Behaviour inherited from fork

- `runBatch` in `"all"` mode is `allSettled`. The first interrupt from one
  arm surfaces once the other arm has finished or is waiting on its own
  interrupt. After that the finished arm's result is cached, so later
  interrupts surface at once and a resume does not re-run it.
- A JavaScript error thrown by one arm is rethrown, and the other arm's
  pending interrupts are dropped. The node then returns a failure carrying
  the error, and the host sees no interrupt (`side-throws` pins this).
  Agency functions turn a throw into a failure, so this happens only for a
  TypeScript function called directly.
- An external pause cannot land on a branch stack and waits for the join
  (`docs/dev/runtime/pause.md`). The debugger stops inside branches, but its
  `set` command is refused there (`docs/dev/cli/debugger.md`).
- Under a decision-model provider, the collector is per block, so the two
  arms' decision calls share rounds (`docs/dev/llm/decision-models.md`).

## `restore()`

`RestoreSignal` thrown inside an arm leaves `runBatch` through its rethrow
path. The run loop restores the checkpoint and re-enters the fork step. A
checkpoint taken inside arm 1 holds no cached result for arm 0, even when
arm 0 had already finished, so the whole block starts again and the side
call runs a second time. `tests/agency/async/restore-inside-arm` pins this:
the side call and the main arm each run twice. A `restore()` to a checkpoint
taken before the `async` line is an ordinary restore, and also runs both
arms again (`restore-before-async`).
