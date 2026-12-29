# A resume keeps two names for one object as one object

Issue: #1765. This is a proposal for change A of
`docs/superpowers/specs/2026-12-28-checkpoints-keep-values.md`, the spec in
this folder. Changes B and C of that spec are covered briefly at the end.

The claims here come from reading the code on main (`c27674d73`). The review
of the first version, `2026-12-28-checkpoints-keep-object-identity-review.md`
in this folder, ran small programs on a copy of the 0.62.0 build. Where a
claim rests on one of those runs, the text says "ran in the review". I ran
none of the programs myself.

## What changed after the review

- **Blocks.** The argument rule in the first version kept an old block, and a
  working program returned a wrong answer (ran in the review). A block now
  counts as a value a checkpoint cannot save, so a resumed call keeps the
  block it was passed. See part 5.
- **Statics are out.** Saving a static's value as a note could make a resumed
  program act on a different value from the one a person approved. That part
  is removed and becomes its own issue. See "Limits".
- **Every list and object keeps its tag.** The review recommended removing
  the tag from an object that only one place holds. That is left out, because
  it means counting what is shared at every write. See "A later option".
- **The runtime's own records get no IDs.** This replaces the "mark a value as
  data" mechanism, which was never defined. See part 2.
- **An object that contains itself is refused with a clear message.** The
  first version stored it. Three other steps of the runtime fail on such an
  object, so storing it only moved the failure. `SameAs` is gone.
- **A test section**, and fixes to the reading order, a fork branch's globals,
  and the statics set-up on a resume.

## The goal

```
node main() {
  const list: string[] = []
  const sameList = list
  interrupt my::ask("Add milk?", { q: "milk" })
  sameList.push("milk")
  return list
}
```

Without the interrupt, this returns `["milk"]`. With it, the checkpoint writes
`list` and `sameList` as two lists, and the program returns `[]` (ran in the
review).

The goal is one rule: **two places in a saved program that held one object
hold one object after the resume.** The places are arguments, local variables,
global variables, and the results of finished branches.

## The technique this reuses

A `Set` cannot be written as JSON, so a checkpoint writes it as a tag
(`lib/runtime/revivers/setReviver.ts`):

```json
{ "__nativeType": "Set", "values": [1, 2] }
```

On the way back, `nativeTypeReviver` meets the tag after its parts have been
read, and calls the reviver to build the `Set`. A `Map`, a `Date` and a
function work the same way.

A function already comes back as one object however many variables hold it,
because its tag stores a name and the reviver looks the name up.

This proposal gives every object such a name, and stores it in the tag.

## The proposal in short

1. Each object gets an ID, kept in a table on the run.
2. A checkpoint writes the ID with the value. A list or a plain object gets a
   tag to carry it. A value that already has a tag gets one more field.
3. The restore keeps a table from ID to object. The second time it meets an
   ID, it returns the object it already built.
4. A paused branch needs no extra machinery, because its JSON carries its
   IDs. One rule decides which copy to use when two copies differ.
5. A resumed call stops swapping a restored argument for the caller's new
   copy when the restored one is shared.

This lands close to change A of the spec, and uses its `Shared` tag. The
difference is where the ID comes from. The spec numbers shared values during
one write. Here the ID belongs to the object for the life of the process, so
two parts written at different times agree without sharing anything.

## Part 1: an ID for each object

The run's context holds a table from object to number, and a counter. An
object gets its ID the first time the checkpoint writer meets it.

These get an ID:

- a list and a plain object;
- an object of a TypeScript class. A checkpoint saves it as its fields, and it
  comes back as a plain object, as it does today. Two names for it come back
  as one plain object;
- a `Set`, a `Map`, a `Date`, and the other values a checkpoint writes as a
  tag;
- a function made with `.partial()`.

These get none:

- a function with no bound values. The lookup by name already returns one
  object;
- a block and a JavaScript function. A checkpoint cannot save either one.
  Part 5 says what happens to them.

The table is a `WeakMap`. The code guidelines say to use objects instead of
maps. A plain object cannot be keyed by an object, so this is an exception.
`GlobalStore.objectTags` is a `WeakMap` for the same reason.

The ID is kept in a table, and no property is added to the object, for two
reasons:

- A frozen object cannot take a new property. Every `static` value is frozen.
- A copy must not carry the ID. `deepClone` and `GlobalStore.clone()` go
  through the same replacer as a checkpoint. A fork branch gets a copy of the
  globals so it cannot change its parent's. If the copy kept the parent's
  IDs, a resume would join the two again.

The table is on the run, and not shared by the whole process, so that the
IDs a test sees do not depend on what ran before it.

## Part 2: what the writer stores

```json
"locals": {
  "list":     { "__nativeType": "Shared", "id": 7, "value": [] },
  "sameList": { "__nativeType": "Shared", "id": 7, "value": [] }
}
```

- A list or a plain object is written as a `Shared` tag around its contents.
- A value that already has a tag gets an `id` field:
  `{ "__nativeType": "Set", "id": 9, "values": [1, 2] }`.
- The tag goes around a variable's value and around every object inside it.
  The `args` and `locals` records of a frame, and the globals' own records,
  are not wrapped. A checkpoint edit addresses `locals/<name>` as before.
- An object met twice inside one variable, as in `{ first: list, second:
  list }`, is written in full both times with the same ID.

`toTaggedJSON` is the function that writes the form a checkpoint stores. It
gains an optional argument, the run's ID table. With the table it writes
IDs. Without it, it writes what it writes today.

`deepClone`, `GlobalStore.toJSON()` and `sameInCheckpointForm` call the
replacer directly and never see an ID. So a copy has no ID, and two equal
lists still compare as equal.

### Only an object the program holds gets an ID

Several revivers build a new container at every write: the `values` list of a
`Set`, the `entries` list of a `Map` and each pair in it, the entries of a
`PlainRecord`, and the copy `TaggedReviver` puts in `v`. A new container would
get a new ID each time, and a trace would then see every frame as changed. The
writer gives these containers no ID. The objects inside them are the
program's, and those get IDs as usual.

### The runtime's own records get no IDs

| Part | Why |
|------|-----|
| Message threads | The runtime's record of the conversation. |
| Interrupt data | It is shown to a person. A resume never reads it. |
| A saved draft | `setSavedDraft` copies it on purpose. |
| Callbacks, held connections | The runtime owns them. |
| Every local of a `runPrompt` frame | The tool loop's bookkeeping. Its copy of the messages is built again before each checkpoint. |
| The `__internal` module of the globals | Token counts and cost. |
| A subprocess child's checkpoint, held in a local of its parent's frame | Its IDs come from another process. |

The last three are new in this version. Each is tested on the saved form: the
frame's scope name, the module's name, the local's name. So the test gives the
same answer after a restore. `lib/runtime/state/checkpointPatch/fieldKinds.ts`
already treats a `runPrompt` frame this way: "the loop frame, whose locals are
the runtime's".

The review found five readers that take a list or an object straight out of
the stored JSON of these records, and I confirmed each in the code:

- `Checkpoint.loopState` reads `removedTools` and `toolNames` with
  `Array.isArray` (`lib/runtime/state/checkpointStore.ts:745`). Given a tag,
  it would report that no tools were removed. The "remove a tool" edit would
  then write a list with only the new name, and **a tool removed earlier would
  be offered to the model again**.
- `loopOf` in `lib/cli/debugSession/readers.ts` and the tool rows in
  `lib/debugger/edits/rows.ts` read the same two lists.
- `GlobalStore.tokenStatsFromJSON` and `getTokenUsageDiff`
  (`lib/runtime/trace/eventLog.ts:154`) read the token counts. They would
  report zero.

None of these fails with an error. With no IDs on these records, all five keep
working unchanged.

### An object that contains itself is refused

```
const order = { name: "bread" }
order.self = order
```

Today a pause with this object fails with `Converting circular structure to
JSON`. The writer would refuse it with a message that names the variable.

The first version stored it. Three other steps fail on the same object:

- `sameInCheckpointForm`, which the argument rule and the `for` loop call on
  a resume. The pause would work and the resume would crash.
- `GlobalStore.clone`, on every `fork` when a global holds such an object.
- `createReturnObject`, when a node returns the object.

The last two fail today with no pause at all. Supporting such an object means
changing all four places, and that is its own issue. This is less than the
spec's problem 2 asked for, and it is a decision for you.

### Details the writer has to get right

- **`toJSON`.** `JSON.stringify` calls an object's `toJSON` before the
  replacer sees it. The ID must be looked up on the holder's field.
- **Bound values.** A function made with `.partial()` is saved with its bound
  values, and those are live objects (`functionRefReviver.ts`, `serialize`).
  The writer goes inside them. This is where `box() as b { }` fails today:
  `_makeBuilder` binds one `kids` list into eight functions
  (`stdlib/ui/layout.agency:317`).
- **Its own wrapper.** The tag's `value` is the same live list, so a replacer
  meets it again one level down and must pass it through.
- **Finding a self-containing object itself.** It keeps the list of objects it
  is inside, so it can name the variable in the message.

The review recommends writing the writer as a plain recursive function in
place of a `JSON.stringify` replacer. A recursive function knows which
containers it built, so the first rule above costs nothing. Its cost is that
it has to repeat what `JSON.stringify` does to every kind of value: calling
`toJSON`, dropping a function, saving a class instance as its fields.
`deepClone` and `sameInCheckpointForm` would still use the replacer, so two
pieces of code would define what a checkpoint stores, and
`sameInCheckpointForm` depends on them agreeing. I would keep the replacer and
have each reviver mark the containers it builds. The plan should settle this.

## Part 3: the restore

`reviveNative` gains an optional argument, a table from ID to object.
`restoreState` makes one table and passes it to every call
(`lib/runtime/state/context.ts:944`). Today the stack and the globals are
read by two calls that share nothing.

The reader's rules:

- **A tag with an ID it has not seen:** build the object and put it in the
  table.
- **A tag with an ID it has seen:** return the object from the table, and
  drop the copy it read.
- **A value with no tag or no ID:** read it as today. An edited value has
  this form.

`JSON.parse` builds inner values before outer ones, and that order suits these
rules. A function made with `.partial()` needs its bound values built first,
and they are. With no object inside itself, the reader never needs an object
before it is finished.

`initStaticsForResume` also reads the globals, before the restore
(`lib/runtime/resumeSetup.ts:231`). It runs the statics' set-up against a
store it then throws away. That call gets a table of its own.

## Part 4: a paused branch is written earlier than its parent

```
let shared: string[] = []

def addItem(item: string) {
  const local = shared
  interrupt my::ask("add ${item}?", { q: item })
  local.push(item)
}

node main() {
  const reply = llm("Add milk to the list", tools: [addItem])
  return shared
}
```

A tool call runs on its own stack. Its frames are written at the raise
(`interruptReturn.mustache:32`). The parent's frames and the globals are
written later, after every tool call of the round has settled
(`lib/runtime/runBatch.ts:584`). For the paused branch, `State.toJSON` copies
in the JSON from the raise (`lib/runtime/state/stateStack.ts:343`).

Both writes use the run's table, so `local` and `shared` are written with the
same ID. The branch's JSON carries its IDs into the parent's checkpoint with
no further work.

Two things remain.

**The copies can differ.** Another tool call in the same round can change
`shared` after `addItem` paused. The parent's copy has that change and the
branch's copy does not. The reader keeps the first copy of an ID it meets, so
the restore reads the newest parts first:

1. the globals;
2. the frames of the root stack and the result of every finished branch,
   with each paused branch's stack and globals held back. A result is written
   when the branches join, so it is as new as the parent's frames;
3. each paused branch's own globals and then its frames, and so on inward.

Step 2 needs a small function that walks frames and branches, not values.
`StateStack.fromJSON` already walks that structure.

Two paused siblings can hold different copies of an object that nothing else
holds. The restore keeps the copy from the branch it reads first. That goes on
the list of accepted limits.

**A fork branch's own globals are copied before they are written.**
`refreshGlobals` makes the copy before each checkpoint
(`lib/runtime/runBatch.ts:490`), and a copy has new objects with new IDs.

The first version stored the tagged form in `branch.globalsJSON`. That was
wrong. After a restore the same field holds live values, so it would have two
forms. The review's fix is simpler: the branch keeps a reference to its live
`GlobalStore`, and `State.toJSON` writes it with the run's table. After a
restore the field holds live values, and `State.toJSON` writes those the same
way. A paused fork branch does not change its own globals, so nothing goes
stale, and `refreshGlobals` is no longer needed.

## Part 5: a resumed call keeps a restored argument that is shared

```
def addMilk(order: Order) {
  const sameOrder = order
  interrupt my::ask("Add milk?", { q: "milk" })
  sameOrder.items.push("milk")
  return order.items
}

node main() {
  return addMilk({ items: ["bread"] })
}
```

Parts 1 to 3 restore `order` and `sameOrder` as one object. Then the resume
separates them. `main` runs its call again and builds a new
`{ items: ["bread"] }`. `__storeArguments` sees that it equals the saved one
and keeps the new one (`lib/runtime/storeArguments.ts:40`). `sameOrder` still
holds the saved one.

That rule exists because a saved argument used to be a copy cut off from the
caller. After this change a saved argument the caller still holds is the
caller's object.

The new rule for each argument of a resumed call:

| The passed value and the saved one | Today | Proposed |
|------------------------------------|-------|----------|
| differ in what a checkpoint stores | keep saved | keep saved |
| are equal, and the passed one holds something a checkpoint cannot save | keep passed | keep passed |
| are equal, and the saved one, or something inside it, is shared | keep passed | **keep saved** |
| are equal, and neither of the above | keep passed | keep passed |

"Shared" means the restore met its ID more than once. The restore keeps those
objects in a table on the run, and `__storeArguments` asks it.

The second row wins over the third. An argument can hold a value a checkpoint
cannot save and also have a second name in the callee. The saved copy does not
have that value, so the call keeps the passed one and the second name comes
apart. That is today's behaviour, and it goes on the list of accepted limits.

The `for` loop has the same rule for a round's item
(`lib/runtime/runner.ts:1212`). Both would call one helper.

### A block is a value a checkpoint cannot save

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

Today this returns `count: 1` after the resume. The first version of this
table broke it: with `__storeArguments` changed to keep the saved block, it
returned `count: 0` with no error (ran in the review).

A checkpoint writes a block as its name, like any function. The name does not
bring the block back:

- In the same process, the lookup finds the block made before the pause. Its
  code reads and writes the frame from before the pause.
- In a new process, the lookup finds nothing, and `makeBlockStub` returns a
  stand-in that throws when it is called (`functionRefReviver.ts`).

The first version missed this because a block's name can be written. `outer`
and `inner` both hold the block, so its ID was met twice, and row 3 kept the
saved one.

So a block belongs with a JavaScript function: a value a checkpoint cannot
save. It gets no ID, and row 2 keeps the passed block, alone or inside another
argument. The check for "holds something a checkpoint cannot save" is one
function, shared with change C.

A block held under a second name is wrong today. With `const again = block`
before the interrupt and `again()` after it, `count` is 0 (ran in the review).
This proposal does not fix that, and it goes on the list of accepted limits.

## What this costs

**1. Every stored list and object changes shape.** Anything that reads a
program's value out of stored JSON has to unwrap it. The ones I know of:

- the debugger and the logs viewer, through `taggedValueText`
  (`lib/runtime/revivers/index.ts:89`), which already unwraps one tag for
  display;
- the validator in `lib/runtime/state/checkpointPatch/`;
- `transcriptIn` in `lib/stdlib/agentTranscript.ts`, which reads the agent's
  message list from the globals;
- a TypeScript host, since `getCheckpoint()` returns this JSON. The changelog
  should describe the new shape.

One helper that returns a stored value with its tags removed should serve all
of them. Tests that compare a stored checkpoint with expected JSON change too.

**2. Size.** The review applied this wrapping to the 115 checkpoints of the
agent sessions saved on this machine:

- the median checkpoint grew 2%, from about 340 KB;
- one in ten grew by 22% or more, and the worst was 2.1 times its size;
- a list of ten thousand `{ id, name }` records grew 2.5 times.

Conversations take up most of a checkpoint, and they get no IDs.

**3. Traces.** A trace stores an unchanged frame once. IDs are stable while
the process lives, so an unchanged frame stays unchanged. After a resume the
IDs start again, so each frame is stored once more.

**4. The format number rises, and saved sessions end.** Every checkpoint
carries a number, `format`, which is 2 today. A runtime resumes only a
checkpoint with its own number (`lib/runtime/resumeSetup.ts:163`).

An older runtime that read a new checkpoint would hand the tags to the program
as ordinary records. So the number rises to 3, in the PR that starts writing
the tags. As `docs/dev/runtime/checkpointing.md` says, raising it ends every
saved `agency agent` session. The last raise, to 2, did the same.

A checkpoint in format 2 has none of the new tags, so the new runtime could
read it. Letting it do so needs a second number, the oldest format a runtime
reads, and a test that keeps reading that format. That is a general rule and
could be its own issue. A check for "2 or 3" written for this one change would
be a special case, and this proposal does not add one.

## A later option: remove the tag from unshared objects

The review recommends this, and I recommended it too. It is left out of this
work, and it can be added later without another change to the format.

A checkpoint of the root stack holds the whole program: its own frames, the
globals, and the JSON of every branch. So after writing it, the writer could
count how often each ID appears and remove the tag wherever the count is one.
A program with no shared objects would then get the checkpoint it gets today,
and the size cost above would mostly go away.

It is left out for three reasons:

- **The writer would have to work out what is shared at every write.** With a
  tag on everything, it works out nothing.
- **The pass has to build new JSON.** A paused branch's stored JSON is read
  again by the next checkpoint, and it is part of a signed checkpoint, so it
  cannot be changed in place. A trace writes a checkpoint at every statement,
  and nobody has measured the speed.
- **A reader that forgets to unwrap would fail only when a value is shared.**
  With a tag on everything, such a reader fails in every test.

Adding it later is safe because the reader already takes a value with no tag
(part 3). The reason to add it would be a measured size problem.

## Checkpoint edits and overrides

`setLocal`, `setArg` and `setGlobal` each replace a whole variable
(`lib/runtime/state/checkpointPatch/lower.ts`), and a resume override is
lowered to the same edits. They call `toTaggedJSON` with no ID table, so the
new value has no ID.

That gives an edit the meaning an assignment has: the edit replaces that
name, and the other names keep the object. It needs no new code.

An edit runs in a different process from the one that wrote the checkpoint.
If it wrote IDs from its own counter, one could equal an ID already in the
checkpoint, and the restore would join two unrelated values.

## How each concern is handled

| Concern | Outcome |
|---------|---------|
| The resume replaces a restored argument or loop item | Part 5. One mixed case is accepted. |
| A resumed call must keep the block it was passed | Part 5: a block cannot be saved. |
| A static's value has no place in the checkpoint | Accepted, with its own issue. |
| An object held only by TypeScript code | Accepted. |
| `==` compares identity, so a `Set`, a `Date` or a `.partial()` function needs it kept | Part 2 gives every tag an `id`. |
| A paused branch is written earlier than its parent | Part 4. The IDs travel with the branch's JSON. |
| The two copies can differ | Part 4: the newest parts are read first. |
| A frozen object cannot take an ID property | Part 1: the ID is in a table. |
| A copy would carry the ID | Part 1: only `toTaggedJSON` with the table writes one. |
| A list has no room for an ID in JSON | Part 2: the `Shared` tag. |
| A container a reviver builds at every write | Part 2: it gets no ID. |
| A value bound with `.partial()` | Part 2 goes inside it. The reader builds parts before the function. |
| An object with a `toJSON` method | Part 2: the ID is looked up on the holder's field. |
| Readers of the runtime's own records | Part 2: those records get no IDs. |
| Size, and the shape of every stored value | Accepted. "A later option" can remove most of it. |
| An object that contains itself | Refused with a message. Its own issue. |

## Limits this proposal accepts

Each of these would go into `docs/dev/runtime/checkpointing.md`.

1. **An object held only by TypeScript code.** A list kept in a module
   variable or inside a class instance is not in the checkpoint. A second
   name for it comes back as a copy, as it does today.
2. **An argument that holds a value a checkpoint cannot save and also has a
   second name in the callee.** The second name comes apart, as it does today
   (part 5).
3. **A block held under a second name.** After a resume in the same process,
   calling it changes the frame from before the pause. In a new process it
   throws. Both happen today. This should get its own issue.
4. **A static's value.** A local that held one comes back as a copy that is
   no longer frozen, as it does today. A write that throws without a pause
   succeeds on the copy after one (ran in the review). See below.
5. **An object, function, `Set` or `Map` that contains itself.** The write
   fails with a message.
6. **Threads, interrupt data, saved drafts and the runtime's other records.**
   An object shared between one of these and a variable comes back as two.
7. **A shared object is written once for each variable that holds it,** as it
   is today.
8. **An edit to one name can leave a paused branch with an older copy.** Say
   a branch and a global share a list, another tool call changed the list
   after the branch paused, and someone then edits the global. The branch
   keeps the contents from the moment it paused.
9. **Two paused siblings with different copies of an object nothing else
   holds.** The restore keeps the copy from the branch it reads first.
10. **Someone editing a checkpoint by hand can give two values the same ID.**
    They can already change any value. A shared ID makes a local the same
    object as a global, so later writes reach both. The checkpoint's
    signature covers it, since it covers every field. The validator cannot
    judge whether a shared ID is meant.

### Why statics are out

The first version saved a static's value as a note: the static's module, its
name, and a path inside it.

```
static const users = fetchUsers()

node main() {
  const target = users[3]
  interrupt my::deleteUser("Delete ${target.name}?", { name: target.name })
  deleteUser(target.id)
}
```

The note for `target` would say "`users`, path `[3]`". A resume in a new
process runs `fetchUsers()` again. If the list has changed, `users[3]` is
someone else. The person approved deleting one user and the program would
delete another. Today `target` is a saved copy, and the program deletes the
user the person approved.

I listed that as a cost. It is a safety problem, and the review is right to
call it one. `__storeArguments` keeps a saved argument for the same reason:
"its questions were asked about the saved one".

The review suggests a safe form for a later issue: save the contents next to
the note, and use the static's own object only when it equals the saved
contents. What is wrong today is small, because a static is frozen and two
names for one cannot drift apart through a write.

## Alternatives

**1. Count shared values first, and tag only those (the spec).**

- For: a value held by one variable keeps today's shape. A shared value is
  stored once.
- Against: one write cannot see a paused branch and its parent together,
  because the branch is written first.

**2. Keep values as they are, and store a list of paths that held the same
object.** This was the first design.

- For: no stored value changes shape. The format number can stay.
- Against: the writer has to track a path for each object. A branch's
  snapshot has to keep its paths and IDs until the join, and the join has to
  merge them. An edit has to remove paths. Paths have to be checked before a
  restore.

**3. Write IDs on everything, then remove the tag from unshared objects.**
See "A later option".

**4. Write a paused branch's frames at the join instead of at the raise.**

- For: one write, so the order rule in part 4 is not needed.
- Against: a comment at the top of `lib/runtime/runBatch.ts` says a similar
  approach was removed because it broke nested forks. I did not explore it
  further.

## Tests

The pause-everywhere test mode is not merged, so CI cannot check "this fixes
the sixteen cases", and that mode cannot land inside a branch
(`lib/runtime/runner.ts:440`). These tests stand without it. The review timed
a small Agency test at about 0.4 seconds.

- **Unit tests of the writer and reader:** a shared list, a shared part of an
  object, a shared `Set`, a `.partial()` function, an object with a durable
  tag, a value with no tag, a `Set` written twice with the same JSON, and an object that contains itself.
- **Agency tests with one interrupt:** two locals, a local and a global, an
  argument with a second name, a `for` item, the forwarded block from part 5,
  and `box() as b`.
- **Branch tests:** one with an interrupt inside a tool call and one inside a
  `fork`. In each, a sibling changes the shared object after the pause.
- **One test in a new process**, since a block behaves differently there.
- **One edit test:** remove two tools, one after the other, and check that
  both stay removed.
- **One test for each reader of a stored program value.**

## Order of work

Each step is one PR based on main. A step starts after the one before it has
merged.

1. Change B of the spec.
2. The reading side: `reviveNative` takes a table and understands `Shared`
   and `id`. The restore reads the newest parts first. The helper that unwraps a stored value, and its callers.
   Nothing should behave differently after this step, because nothing writes
   the new tags yet.
3. The writing side: the ID table, `toTaggedJSON` with the table, no IDs on
   the runtime's records, the
   message for an object that contains itself, and format 3. With it, the tests for two
   locals, a local and a global, and a tool call.
4. Part 5, with the block tests. Between steps 3 and 4 an argument with a
   second name comes apart on a resume, as it does today.
5. A fork branch's own globals, and the fork test.
6. Change C of the spec.

## Changes B and C of the spec

- **B.** `checkpoint`, `restore` and `getCheckpoint` are already wrapped with
  `__AgencyFunction.create({ module: "__runtime" })` in `imports.mustache`,
  so they are saved by name today. I would wrap `isFailure` and the other
  bare built-ins the same way when one is used as a value. That needs no new
  table and no new tag. Schemas, `NaN` and `Infinity` are as the spec has
  them.
- **C.** As the spec has it. Part 5 needs the same check C does: whether a
  value holds something a checkpoint cannot save. One function should serve
  both, and it has to count a block.

## What does not change

Handlers are registered by replay on a resume, and no part of this proposal
touches that. Part 5 changes which object a resumed function holds only when
the two objects are equal as stored, so an interrupt raised from an argument
carries the same data as before.

## Risks and unknowns

1. **I ran nothing.** The runs cited are the review's.
2. **The sixteen failing cases.** I assume each is the kind one write can
   see, because the harness can pause only on the root stack. I did not
   confirm the shape of the `/rename` failure.
3. **Size and speed.** The size numbers are the review's estimate from old
   checkpoints. Speed needs a measurement with a trace on before step 3
   merges.
4. **Other locals the runtime owns.** I listed the `runPrompt` frame and the
   subprocess payload. `resumableScope.ts` lets other runtime code keep a
   frame, and I did not read its callers.
5. **Other containers a reviver builds.** I listed four. The plan should
   check every reviver's `serialize`.
6. **Rewind and `restore()` inside one run.** I did not read `rewind.ts`.
   Both go through `restoreState`, as far as I saw.

Two risks from the first version are settled by the review. Nothing in `lib`
or `tests` calls `Checkpoint.equals`. A subprocess child's checkpoint is held
as a value in a local of its parent's frame (`lib/runtime/ipc.ts:386`), and
part 2 writes it without IDs.

## Decisions

Settled:

1. Every list and object keeps its tag. Removing the tag from unshared
   objects is a later option.
2. An object that contains itself is refused with a message. Supporting one
   everywhere is its own issue.
3. Statics are their own issue.
4. The format number rises to 3 and the check stays an exact match, so saved
   sessions end.
5. A block under a second name is its own issue. See limit 3.

## What the build changed

Seven things came out differently from the text above. The first two change
part 4, and the code reviews asked for both.

- **A paused branch joins its parent's object only when the two copies are
  equal.** Part 4 says the branch gets the object as the parent last saw it.
  The review of the finished code showed what that does to an approval. A
  tool call asks "Ship order 1 to Alice St?" and pauses. A second tool call
  in the same round changes the order's address. The person approves, and
  the first call ships to the changed address. On main it ships to Alice St,
  because the paused call had its own copy. So the restore now compares the
  two copies of an ID. When they are equal, the branch and its parent share
  the object, which is every case where nothing changed it during the pause.
  When they differ, the branch keeps the copy it paused with, as on main.
  The cost is limit 7 in `checkpointing.md`: a write the branch makes after
  the resume does not reach the other holders of an object a sibling changed
  during the pause. The tests in the "Tests" section that have a sibling
  change the shared object now check that the branch keeps what it asked
  about.
- **Two branches that both go on after a resume share nothing with their
  parent.** The comparison above only sees a change made before the
  checkpoint was written. When two tool calls pause together, their copies
  are still equal when the checkpoint is read, and one could change the
  object under the other after both are approved. So a branch shares its
  parent's objects only when it is the one branch of its frame with no
  result. With two or more, each gets its own copy, as on main. The cost is
  the second case of limit 7 in `checkpointing.md`: a `fork` over several
  items that pauses in every branch no longer shows the parent what each
  branch did through a second name for its item.
- **A frozen argument is a value a checkpoint cannot save.** A `static`
  passed as an argument and given a second name was replaced by an unfrozen
  copy, so a write that should fail succeeded on the copy. Part 5's second
  row now covers it.
- **So is a function no restore can find again.** An MCP tool is built
  outside the function registry, so a restore gives back a stand-in that
  throws when called. A list of tools that a function gave a second name
  now comes from the caller, as a block does.
- **A value nested more than 1,000 objects deep is refused when it is
  written.** A restore could not read it back, and the refusal comes before
  anyone is asked a question.

- **Every globals module whose name starts with `__` gets no IDs,** where the
  proposal named only `__internal`. The agent's transcript
  (`__agentTranscript`) and the fetch cache (`__fetchCache`) are read from
  stored JSON too, and names that start with `__` already belong to the
  runtime.
- **Readers of stored values share one helper, `storedWithoutIds`.** The
  debugger's panes, `agency debug session` and the event log call it, so they
  show and compare values as they did before objects had IDs.

The shipped behaviour is described in `docs/dev/runtime/checkpointing.md`,
under "One object in two places".
