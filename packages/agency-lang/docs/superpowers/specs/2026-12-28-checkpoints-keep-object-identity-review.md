# Review: a resume keeps two names for one object as one object

Reviews `2026-12-28-checkpoints-keep-object-identity.md`.

## Verdict

The main idea is right: an object gets one ID for the life of the run. It
solves the problem the first spec missed, that a paused branch is written
before its parent.

The spec needs changes before a plan is written:

1. Part 5 as written breaks blocks. A program that works today returns a wrong
   answer. I confirmed this with an experiment.
2. Part 6 can make a resumed program act on a different value from the one a
   person approved.
3. Tagging every list and object breaks at least five readers the spec does
   not list. One of them gives a removed tool back to the model.

I also recommend one change to the design: keep the IDs, and leave the tag off
any object that only one place holds. That removes most of the cost section.

I ran small programs on a copy of the 0.62.0 build. Findings marked **ran**
come from that. The others come from reading the code.

## Must fix

### 1. Part 5 keeps an old block (ran)

```
def inner(block: () -> string): string {
  interrupt my::ask("go?", { q: "x" })
  return block()
}

def outer(block: () -> string): string {
  return inner(block)
}

node main() {
  let count = 0
  const result = outer() as {
    count = count + 1
    return "ran"
  }
  return { result: result, count: count }
}
```

Today this returns `count: 1` after the resume. I changed
`__storeArguments` in the copied build to keep the saved block, as part 5
would. It then returned `count: 0`, with no error.

Here is why:

- `outer` and `inner` both hold the block as an argument, so its ID is met
  twice. Part 5 calls that "shared" and keeps the saved one.
- A block is a function whose code reads and writes its caller's frame. The
  saved block comes from the registry, and there it is the one made before
  the pause. It changes `count` on the old frame.
- In a new process the registry has no such block. `makeBlockStub` returns a
  stand-in that throws when it is called.

The comment on `__storeArguments` says a block passed again must stay the live
one. Row 2 of the part 5 table does not protect it, because a checkpoint can
save a block's name.

**Change:** blocks get no ID, and a resumed call always takes the block it was
passed. The same goes for an argument with a block inside it. Add the program
above as a test, resumed in the same process and in a new one.

A block held under a second name is already wrong today. With
`const again = block` before the interrupt and `again()` after it, `count` is
0 (ran). The spec's one rule covers this case, so fix it or add it to the
accepted limits.

### 2. Part 6 can swap the value a person approved

```
static const users = fetchUsers()

node main() {
  const target = users[3]
  interrupt my::deleteUser("Delete ${target.name}?", { name: target.name })
  deleteUser(target.id)
}
```

Part 6 saves `target` as "`users`, path `[3]`". A resume in a new process runs
`fetchUsers()` again. If the list has changed, `users[3]` is someone else. The
person approved deleting one user and the program deletes another.

The spec lists the new value as a cost. It is a safety problem.
`__storeArguments` keeps saved arguments for this reason: "its questions were
asked about the saved one".

**Change:** save the contents next to the note. On the resume, use the
static's own object only when it equals the saved contents. Otherwise keep the
saved copy. That also removes the "path no longer exists" failure, and lets
the debugger show the value.

I would take part 6 out of this work and give it its own issue. Statics are
frozen, so two names for one cannot drift apart through a write. What goes
wrong today is smaller: a write that throws without a pause succeeds on the
copy after one (ran).

### 3. Several readers of stored values are missing

The spec says `toolCallName` and `loopThreadCopy` are the runtime's readers,
and that marking `messagesJSON` as data protects them. These also read lists
or objects straight out of the stored JSON:

- **`Checkpoint.loopState`** (`checkpointStore.ts`) reads `removedTools` and
  `toolNames` with `Array.isArray`. A `Shared` tag is not an array, so it
  reports that no tools were removed. The "remove a tool" edit in `lower.ts`
  then writes a list with only the new name. **A tool removed earlier is
  offered to the model again.** The check that the tool exists is also
  skipped.
- **`loopOf`** in `lib/cli/debugSession/readers.ts` and the tool rows in
  `lib/debugger/edits/rows.ts` read the same two lists.
- **`GlobalStore.tokenStatsFromJSON`** reads
  `store.__internal.__tokenStats.usage`. The debugger would show zero tokens
  and zero cost.
- **`getTokenUsageDiff`** in `lib/runtime/trace/eventLog.ts` reads the same
  object. It would report no usage for any `llm()` call.
- **`transcriptIn`** in `lib/stdlib/agentTranscript.ts` reads the agent's
  message list from the globals. It would return null, so a saved session
  would have no transcript.

None of these fails with an error.

TypeScript hosts can read this JSON too, since `getCheckpoint()` returns it.
The changelog should mention the new shape.

**Change:** write no IDs for the runtime's own data. That means every local of
a `runPrompt` frame and the globals' `__internal` module. This replaces the
undefined "mark a value as data" mechanism in part 2, and the frame's
`scopeName` is already there to test. `transcriptIn` still needs the unwrap
helper.

### 4. An object that contains itself still fails after the pause (ran)

Part 2 lets the checkpoint store `order.self = order`. Other steps still use
plain `JSON.stringify` and throw `Converting circular structure to JSON`:

- `sameInCheckpointForm`, used by part 5 and the `for` loop. It fails when a
  resumed call passes a new record around the object, as in
  `addMilk({ order: order })`.
- `GlobalStore.clone`, on every `fork` when a global holds such an object.
- `createReturnObject`, when a node returns the object.

The last two fail today with no pause. The first is new: the pause would work
and the resume would crash.

**Change:** fix `sameInCheckpointForm` in the same PR as the writer, and list
the other two as limits or fix them. Refusing such objects at the pause with a
clear message is the smaller choice. It removes `SameAs`, which exists only
for this case. It also delivers less than the first spec promised in its
problem 2, so it is your call.

## Recommended design change

**Leave the tag off an object that only one place holds.**

The spec sets two designs against each other. The first spec tags only shared
objects, but cannot see across a branch written early. This one sees across
branches, but tags everything. They can be combined:

1. Write IDs on everything, as proposed. A paused branch's JSON keeps them.
2. When the checkpoint being written is for the root stack, it holds the whole
   program. Count how often each ID appears, and remove the tag and the `id`
   wherever the count is one.

Checkpoints of a branch's own stack skip step 2, because their parent still
needs the IDs.

What this gives:

- A program with no shared objects gets the checkpoint it gets today, as the
  first spec promised.
- Tests, traces, the debugger and hosts see a new shape only for values that
  are shared.
- The goal does not shrink. Part 5 already defines "shared" as an ID met more
  than once, so it works unchanged.

The cost is one more walk over the finished JSON, which I have not measured.
Keep the exclusions from finding 3 as well, because runtime data can also be
held twice.

## Should fix

### 5. Write the encoder and decoder as plain recursive functions

Most of "Details the writer has to get right" comes from using a
`JSON.stringify` replacer. `toTaggedJSON` returns values and not text, so it
does not need one.

- **Writing.** A recursive function knows which containers it made itself. The
  spec notes that a `Map`'s entry pairs get a new ID on every write. The same
  happens to a `Set`'s `values`, the entries of `PlainRecord`, and the copy
  `TaggedReviver` makes in `v`. A new ID each time makes every frame look
  changed to a trace. The rule should be: only objects the program holds get
  an ID.
- **Reading.** `JSON.parse` builds inner values first. That is why the spec
  needs a placeholder, and a `SameAs` that says whether it is a list. The
  spec's rules also conflict here: once a `SameAs` has put a placeholder in
  the table, the outer tag has "an ID it has seen", so rule 2 returns the
  empty placeholder. A function that reads from the outside in creates the
  object, records it, then fills it.

When it fills an object, it must define each key and not assign it. Assigning
a key named `__proto__` changes the object's prototype. `JSON.parse` does not
do that.

### 6. The reading order leaves out finished branches

Part 4 reads globals, then root frames, then each branch's globals and frames.
It does not say when a finished branch's `result` is read. A result is written
when the branches join, so it is newer than a paused sibling's frames. Read
all results before any paused branch.

Two paused siblings can also hold different copies of an object that nothing
else holds. The spec should give a rule for that or list it as a limit.

### 7. `branch.globalsJSON` would have two forms

The spec stores this field in tagged form and has `State.toJSON` copy it as it
is. After a restore, though, the field holds live values, because
`reviveNative` has read the whole stack. A checkpoint written before that
branch starts again would store live values untagged.

A simpler way is to keep a reference to the branch's live `GlobalStore` on the
branch, and have `State.toJSON` write it with the run's table. A paused fork
branch does not change its own globals, so nothing goes stale. The function
that refreshes the copy before each checkpoint is then not needed.

### 8. `initStaticsForResume` also reads the globals

`resumeSetup.ts:231` calls `reviveNative(checkpoint.globals)` before the
restore. The spec mentions only the calls in `restoreState`. This one needs a
table of its own.

### 9. An unknown tag is handed to the program

`nativeTypeReviver` returns a tag it does not know as an ordinary record. If a
release ships step 2 or 3 and a later one adds `StaticRef` under the same
format number, the older one passes `StaticRef` records to the program.

Make the restore refuse a tag it does not know, or raise the number again for
part 6.

### 10. There is no test section

The first spec says the pause-everywhere test mode is not merged. So "this
should fix the sixteen cases" cannot be checked in CI, and it does not cover
branches. I suggest these tests:

- **Unit tests** of the encoder and decoder: a shared list, a shared part of
  an object, a shared `Set`, a `.partial()` function, an object with a durable
  tag, a `__proto__` key, and a checkpoint in format 2.
- **Agency tests with one interrupt:** two locals, a local and a global, an
  argument with a second name, a `for` item, a forwarded block, and
  `box() as b`.
- **Branch tests:** one with an interrupt inside a tool call and one inside a
  `fork`. In each, a sibling changes the shared object after the pause.
- **One test in a new process**, since blocks and statics behave differently
  there.
- **One edit test:** remove two tools, one after the other.

Each small Agency test I ran took about 0.4 seconds, so the CI cost is small.

## Answers to your three decisions

**1. Statics as notes.** Not as written (finding 2). Move it to its own issue,
and save the contents with the note.

**2. The format number.** Accept both 2 and 3. A format 2 checkpoint reads the
same way as before, so ending saved sessions gains nothing.

**3. Measuring size.** It does not need to block the plan. I applied the
spec's wrapping to the 115 checkpoints in the agent sessions saved on this
machine. They all predate the format number, so treat this as an estimate:

- The median checkpoint grew 2%, from about 340 KB.
- One in ten grew by 22% or more. The worst was 2.1 times its size.
- Conversations take up most of a checkpoint, and they get no IDs.

Programs that hold data do worse. A list of ten thousand
`{ id, name }` records grew 2.5 times.

A subprocess child's checkpoint is a value in its parent's frame
(`__subprocess_state_0` in `ipc.ts`), which answers risk 6. Its IDs cannot
clash with the parent's. Every tag in it is escaped, though, and its
conversation is wrapped too. Wrapping a whole checkpoint this way grew the
median 1.13 times, and at most 2.2 times. Two levels deep it was 1.4 times,
and at most 4.9 times. Write the payload without IDs. The runtime owns it.

I did not measure speed. Measure it with a trace on before the writing side
merges.

## Smaller points

- **Class instances.** Part 1 says any object can have an ID. Part 2 covers
  only lists, plain objects and tagged values. Say what happens to an object
  of a TypeScript class.
- **The `WeakMap` exception** has a precedent to cite:
  `GlobalStore.objectTags` is one, for the same reason.
- **Risk 8 is settled.** Nothing in `lib` or `tests` calls
  `Checkpoint.equals`.
- **Risk 9.** The compiler accepted a write through a second name for a
  static, and the program failed at run time (ran).
- **"Nothing here was run"** can be softened. The first example does return
  `[]` after a resume (ran).
- **Order of work.** Step 3 holds the writer, the exclusions and part 5. If
  that is too much for one review, put the part 5 change and its block tests
  in a separate PR right after it.
