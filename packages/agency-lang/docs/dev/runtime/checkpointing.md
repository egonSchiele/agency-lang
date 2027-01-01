# Checkpointing — Codebase Review

## Overview

Checkpointing lets an Agency program snapshot its execution state, keep running, and later restore back to that snapshot. That is what makes retry loops, rollback on failure, and external persistence of execution state possible.

The core API has three functions:
- `checkpoint()` — snapshot the current state and return a numeric ID
- `getCheckpoint(id)` — retrieve the full checkpoint object for an ID, ready to serialize
- `restore(idOrCheckpoint, options)` — roll back to a checkpoint. It accepts either a numeric ID or a `Checkpoint` object.

---

## How are checkpoints implemented?

### Core types

**`Checkpoint`** is a class in `lib/runtime/state/checkpointStore.ts`:

```typescript
class Checkpoint {
  id: number;               // incrementing numeric ID
  format?: number;          // which version of this shape it was saved in
  stack: StateStackJSON;    // serialized call stack (frames, locals, step counters, threads)
  globals: GlobalStoreJSON; // serialized global variables per module
  nodeId: string;           // which graph node was active when the checkpoint was taken
  moduleId: string;         // source location, three parts
  scopeName: string;
  stepPath: string;
  branchPath: string[];     // branch keys from the root to the stack the step ran on
  label: string | null;     // a human-readable tag, used by pinned checkpoints
  pinned: boolean;          // pinned checkpoints survive rolling eviction and dedup
  traceId?: string;         // the statelog trace the run was logging to
}
```

`traceId` lets `agency resume` log the resumed run into the paused run's
trace, the way an interrupt response already does through `interrupt.runId`.
It is the lowest-priority source of a trace id: a subprocess's inherited id, a
supplied `traceId`, and `AGENCY_TRACE_ID` all come first (see
`resolveInvocation` in `lib/runtime/invocationOptions.ts`), and only an id of
the shape the runtime mints is trusted, since it names a trace file. A rewind
(`rewindFrom`) deliberately ignores it: a rewind is a new execution in its own
trace.

A checkpoint is a copy of the `StateStack` and `GlobalStore` at the moment it was created. It is plain JSON, so saving it with `JSON.stringify` loses nothing. See "How a value is stored" below.

The three source-location fields identify where in the program the checkpoint was taken. `getLocation()` renders them as `moduleId:scopeName#stepPath`, which is the key the per-location restore cap uses.

`branchPath` says which stack the step ran on. It is empty for a step on the root stack and is then left out of the JSON, so a checkpoint from before the field keeps its signature. For a step inside a tool call it holds the tool's branch key, `["tool_0_call_abc"]`, and for a fork inside that tool one more key. `getCurrentFrame()` follows it: the last frame of the root, then the last frame of the named branch's stack, and so on, which is the frame the step ran in. The debugger reads a stop's locals through it and strips the stop's `__dbg_` flags from that frame only.

Before `CheckpointStore.create` copies the stack it runs `ctx.beforeCheckpoint`, a list of refreshers. An `llm()` call in progress registers one that copies its live thread into its frame, so a checkpoint built while its tools run carries the replies of the tools that have already finished.

### How a value is stored

JSON has no `Date`, `Set`, or function, so a checkpoint stores each as a **tag**, an object with a `__nativeType` key:

```
new Set(["a"])     →  { "__nativeType": "Set", "values": ["a"] }
deleteListNow      →  { "__nativeType": "FunctionRef", "name": "deleteListNow", "module": "lists.agency" }
```

A program can hold a record with the same keys. A model may write one, or a tool may return one. If it were stored as it is, the resume would hand the program the real `deleteListNow` (issue #1365). So a plain object with its own `__nativeType` key is stored as a list of its entries, and read back as the same record:

```
{ __nativeType: "FunctionRef", name: "deleteListNow" }
  →  { "__nativeType": "PlainRecord", "entries": [["__nativeType", "FunctionRef"], ["name", "deleteListNow"]] }
```

Three functions make these copies. Each does one thing:

| Function | From | To | Used for |
| --- | --- | --- | --- |
| `toTaggedJSON` | live values | tags | creating a checkpoint, and the values a checkpoint edit writes |
| `reviveNative` | tags | live values | restoring a checkpoint |
| `deepClone` | live values | live values | copying a value inside a run |
| `storedWithoutIds` | tags | tags with no object IDs | showing a stored value, or comparing two |

`toTaggedJSON` and `reviveNative` are in `lib/runtime/revivers/index.ts`. Call each once: tagging a stored checkpoint again escapes its tags, and reviving it twice turns a program's own record into what its tag names. Code that only passes a checkpoint on, such as the debugger's channel or the trace writer, uses plain `JSON.stringify`.

A function is recognised by `AgencyFunction.isBranded`, which no record passes. A process that loads two copies of the runtime has two brands, so a function from the other copy is stored as a record of its fields and cannot be called after a resume. Load one copy of the runtime per program.

### One object in two places

Two variables can hold the same list or object, and after a resume they still do:

```agency
node main() {
  const list: string[] = []
  const sameList = list
  interrupt test::ask("Add milk?", { q: "milk" })
  sameList.push("milk")
  return list
}
```

This returns `["milk"]`. The same holds for a local and a global, for a list inside an object, for a value bound into two functions with `.partial()`, and for an object that a paused tool call or `fork` branch shares with its parent, when that branch is the only one that goes on after the resume and nothing changed the object while it was paused.

**Each object has an ID.** The first time a checkpoint writes an object, the run gives it a number. The run keeps the numbers in a `WeakMap` (`ctx.objectIds`, `lib/runtime/revivers/objectIds.ts`), so an object has the same ID in every checkpoint that run writes, and an object the program has dropped is not kept alive. A list or a plain object is stored inside a `Shared` tag that holds its ID. Every other tag gets an `id` field:

```
list            →  { "__nativeType": "Shared", "id": 7, "value": [] }
sameList        →  { "__nativeType": "Shared", "id": 7, "value": [] }
new Set(["a"])  →  { "__nativeType": "Set", "id": 8, "values": ["a"] }
```

Every object is tagged, whether one variable holds it or five, so the writer never has to work out which objects are shared. A function with no bound arguments gets no ID, because a restore finds it by name. The lists a tag is built from, such as a `Set`'s `values`, get none either, because the program never held them (`builtHere`).

**A restore reads the checkpoint with a table.** The table maps an ID to the object built for it (`RestoreTable`). The first time `reviveNative` meets an ID it builds the object. Every later time it returns the one it built. `restoreState` in `lib/runtime/state/context.ts` reads the globals and the root's frames with one table. Held connections are read with none, because the program holds nothing inside them.

**A paused branch shares its parent's objects only when nothing else could have changed them.** A tool call or a `fork` branch that pauses is written when it raises, and its parent is written later, at the join. The person who answers the interrupt is answering a question about the objects the branch held at that moment:

```agency
def shipTarget(): string {
  const order = target
  interrupt test::ask("Ship order ${order.id} to ${order.address}?", { q: order.address })
  return ship(order.address)
}
```

The person approves "Ship order 1 to Alice St?", so `order` must still say Alice St when the function goes on. A sibling can change `target` at two times, and the restore handles each.

*Before the checkpoint is written.* Say the model calls `shipTarget` and, in the same round, a second tool that sets `target.address` to "Mallory St" and returns. The branch's frames hold the order with Alice St, and the globals hold it with Mallory St. The restore reads the newest part first: the globals, then the root's frames, then each branch's own globals (`reviveStackNewestFirst` in `lib/runtime/state/stateStack.ts`). It reads a branch's frames after those, with a table of their own for an earlier part (`earlierPartOf` in `lib/runtime/revivers/objectIds.ts`). For each object in the branch's frames, `restoredById` decides:

- The newer part has an object with that ID, and the branch's copy is equal to it once written to a checkpoint: the branch gets the newer part's object, so the two share it.
- The copies differ: the branch keeps its own copy, the object as it was when the branch asked its question.

The comparison is made for each object by itself. In the example, a list inside the order that nobody changed is still shared between `order` and `target`, while the order is the branch's own.

*After the resume.* Say the second tool pauses too, on "Tidy the order book?", and changes the address only after it is approved. When the checkpoint is read, the two copies of the order are still equal. If the restore joined them, the second tool would change the order under `shipTarget` once both go on, and the order would ship to an address nobody was asked about. So the restore counts the branches of a frame that go on after the resume: the ones with no result, which are paused or were still running (`goesOn`).

- One branch goes on: it shares its parent's objects by the rule above. No sibling is left to change them.
- Two or more go on: each is read with a table that has no link to its parent's (`reviveBranch`). Each gets its own copy of every object, and shares nothing with its parent or its siblings.

A branch's frames and the branch's own globals still share objects with each other in both cases, because no sibling can reach a `fork` branch's own globals. A branch inside a branch is read the same way, with its outer branch as the parent.

Both of these give the paused branch what it had before objects had IDs: its own copy. The sharing is new only where it is safe.

**A `fork` branch's own globals are written from its store.** The branch keeps its `GlobalStore` in `BranchState.globals`, and `State.toJSON` writes it with the run's IDs. A copy made for the checkpoint would hold different objects from the ones in the branch's frames.

**The runtime's own records get no IDs.** Code in the runtime, the debugger and the checkpoint edits reads these straight from the stored JSON, so they keep the shape they had. The first three are named in `lib/runtime/state/runtimeRecords.ts`. The rest get none because `State.toJSON` and `Checkpoint.fromStateStack` write them with no IDs:

- every argument and local of a tool loop's frame, which has the scope name `runPrompt` and no module. A program's own function named `runPrompt` has a module, and gets IDs.
- the locals `__subprocess_state_0` and `__remote_call_state_0`
- a globals module whose name starts with `__`, such as `__internal`, `__fetchCache` and `__agentTranscript`
- threads, interrupt data, a saved draft, scoped callbacks, the stack's `other` record and held connections

**An object that contains itself is refused.** JSON cannot hold one, and the write stops with a message. For an argument, a local or a global the message names the variable:

```
Cannot save "order" in a checkpoint: it contains itself.
```

For a finished branch's result it says `Cannot save a value in a checkpoint`.

**Code that reads a stored value uses `storedWithoutIds`.** It returns the value with each `Shared` tag replaced by what it holds and with no `id` on the other tags, which is the form a value has when it is written with no IDs. The debugger's panes, `agency debug session` and the event log use it. A restore must not use it, because the IDs are how it knows that two places held one object.

**A checkpoint edit writes its value with no IDs.** `setLocal`, `setArg` and `setGlobal` replace one variable. After the resume that variable holds a new object, and any other variable that held the old one still holds the old one, as an assignment in the program would leave it.

What this does not cover:

1. **An object held only by TypeScript code.** A list kept in a module variable or inside a class instance is not in the checkpoint. A second name for it comes back as a copy.
2. **A `static` value.** A local that held one comes back as a copy that is no longer frozen. An argument is the exception: a resumed call takes the static itself when the caller passes it again.
3. **An argument that holds a value a checkpoint cannot save, and that also has a second name in the function.** The function keeps the passed argument, so the second name comes apart from it. A frozen argument, such as a static, is one of these. See "The arguments of a resumed call" in `docs/misc/stateStack.md`.
4. **A block held under a second name.** After a resume in the same process, calling it through that name changes the frame from before the pause. In a new process the call throws.
5. **An object shared between a variable and one of the runtime's records,** such as a thread or an interrupt's data. It comes back as two objects.
6. **A shared object is written once for each variable that holds it,** as it was before objects had IDs. The IDs record that the copies are one object, and each copy is still written in full.
7. **A paused branch does not share an object that a sibling changed, or could still change.** The branch goes on with its own copy from the moment it paused, so a later write through the branch's name does not reach the other holders. Two cases:
   - *A sibling changed the object before the checkpoint.* A tool call holds `const local = shopping`, pauses, and a second tool call pushes "eggs" onto `shopping` and returns. After the resume, the first call's `local.push("milk")` lands on its own copy, and `shopping` is `["eggs"]`.
   - *Two or more branches of one frame go on after the resume.* `fork(orders) as order { const sameOrder = order; interrupt …; sameOrder.shipped = true }` pauses once for each order. After the resume each branch sets `shipped` on its own copy, and the parent's `orders` are unchanged. With one branch that pauses, the parent sees the change.

   This is the price of the rule above, and it is what happened before objects had IDs.
8. **A resumed call still takes the caller's object as its argument when it equals the saved one and has no second name.** A `fork` branch that calls `shipOrder(orders[0])` passes the parent's own order again on the resume, so a sibling that is also paused can change it afterwards. A name the branch itself gave the object (`const order = orders[0]`) holds the branch's own copy. This was so before objects had IDs.
9. **A checkpoint edited by hand can give two values one ID.** The restore then makes them one object. The checkpoint's signature covers the IDs, as it covers every field.
10. **An ID is new after a resume.** The resumed run numbers its objects from 1 again, so the same object has a different ID in a checkpoint written before the pause and in one written after it.
11. **A value nested more than 1,000 objects deep is refused.** Each object adds two levels of JSON, its tag and its contents, and a restore runs out of stack at about 1,300 objects, where it managed about 2,700 before objects had IDs. So the write refuses a deeper value, before anyone is asked a question the program could not resume from:

    ```
    Cannot save "chain" in a checkpoint: it is nested too deeply.
    ```

    The limit applies to every checkpoint, so a traced or debugged run that holds such a value stops at its next step. The runtime's own records have no IDs and keep the old limit.
12. **A function changed with `.describe()`, a rename, `.withParamSchema()` or `.preapprove()` gets no ID.** Two names for one such function come back as two functions, as before. Only a function with bound arguments gets an ID.

### Checkpoints from an older version

Every one is refused. `format` holds the value `CHECKPOINT_FORMAT` had when the checkpoint was saved, and a checkpoint from before the field has none. A restore compares it first (`assertCurrentFormat` in `lib/runtime/resumeSetup.ts`) and throws `CheckpointFormatError` when it is not the current number.

An older checkpoint cannot be resumed correctly, for three reasons:

- **Its frames do not say which call they belong to.** A resume gives a saved frame only to the call that made it (`docs/misc/stateStack.md`), and an older frame has no `calledFrom` to compare.
- **Its values may not be in tagged form.** An older checkpoint held live values, and a host that saved one with plain `JSON.stringify` kept a function's fields without the function. Those fields look the same as a record a model wrote.
- **It may hold a secret as plain text.** From format 5, a checkpoint holds a reference where a global secret's value is, and the secret is read again on resume ([global-secrets.md](./global-secrets.md)).
- **Its tags are keyed by value.** A checkpoint from before format 4 saved `std::tag` tags by value. Tags now belong to variables ([shadow-metadata.md](./shadow-metadata.md)), so a resume would drop them.
- **Its objects have no IDs.** A checkpoint from before format 3 says nothing about which values were one object, so a resume would hand the program two lists where it had one.

What each person sees:

| Saved run | What happens |
| --- | --- |
| `agency resume` | The message alone, and exit code 1. The program did not crash, so there is no crash banner and no stack trace (`runCliEntry` in `lib/runtime/cliEntry.ts`) |
| `agency agent --resume` | "This session was saved by an earlier version of agency agent and can't be continued." |
| A TypeScript host | `CheckpointFormatError`, which asks the user to run the program again from the start |
| HTTP `/resume` | Status 409 with that message, as for changed code |
| A run paused for another agent (`agency listen`) | The reply for an agent that was updated while the caller waited |

The number is checked at the restore and not when a checkpoint is read, so the debugger and the logs viewer still open an older one.

Raise `CHECKPOINT_FORMAT` when a change to what a checkpoint holds means an older one cannot be resumed correctly. Raising it ends every saved `agency agent` session.

### CheckpointStore

`CheckpointStore` (`lib/runtime/state/checkpointStore.ts`) manages all checkpoints for an execution context.

Key behavior:
- **ID generation**: a module-level `globalCheckpointCounter` hands out 0, 1, 2, and so on. The counter is preserved across serialization, so a resumed execution continues from the correct next ID. Note that the counter is module-global, not per-store, so ids stay unique across stores in one process.
- **Infinite loop protection**: `trackRestore(id)` counts how many times each checkpoint has been restored, and throws `CheckpointError` past `maxRestores` (default 100, configurable in `agency.json`). Every run loop enforces a second, whole-run cap with the same limit, through `applyRestoreSignal` in `lib/runtime/resumeSetup.ts`. `trackLocationRestore` counts restores per source location, which backs the `maxRestores` option on `restore()`.
- **Invalidation**: `deleteAfterCheckpoint(id)` removes every checkpoint newer than the one being restored. This prevents restoring to a "future" checkpoint after rolling back.
- **Rolling checkpoints**: `createRolling` replaces the unpinned checkpoint at the same location, strips `__dbg_` locals, and evicts down to `maxSize`. `createPinned` opts out of both.
- **Serialization**: `toJSON()` / `fromJSON()` support for interrupt persistence.

Each execution context, built by `RuntimeContext.createExecutionContext()`, gets its own `CheckpointStore`, so concurrent calls do not share checkpoint state.

### Runtime functions

All three functions live in `lib/runtime/checkpoint.ts`. None of them take a `__state` parameter. Each reads the ambient frame with `getRuntimeContext()`, the `agencyStore` AsyncLocalStorage seam described in [`async-context.md`](./async-context.md).

**`checkpoint()`**:
1. Calls `ctx.checkpoints.create(ctx.stateStack, ctx, location)`, which deep-clones StateStack and GlobalStore
2. Returns the numeric ID

The location comes from the active frame's `callsite` slot, which `Runner.runInScope` seeds for every step body. A call made outside a runner step, such as from bootstrap scope, falls back to the empty `""::""::""` location.

**`getCheckpoint(checkpointId)`**:
1. Looks up the checkpoint by ID in the store
2. Returns the `Checkpoint` object, ready for external serialization
3. Throws `CheckpointError` if the ID does not exist

**`restore(checkpointIdOrCheckpoint, options)`**:
1. Accepts either a numeric ID, looked up in the store, or a `Checkpoint` object directly
2. Returns silently, without restoring, when `options.maxRestores` is set and this checkpoint's source location has already hit that many restores
3. Calls `trackRestore()` for infinite-loop protection, and `trackLocationRestore()` when `options.maxRestores` is set
4. Calls `deleteAfterCheckpoint()` to delete later checkpoints
5. Throws `RestoreSignal`, so it never returns

### How restore works end-to-end

`restore()` throws a `RestoreSignal` exception. This propagates up through the generated code and is caught by the loop that is running the program. There are three: `runNode()` in `lib/runtime/node.ts` for a fresh run, `runResumeLoop` in `lib/runtime/interrupts.ts` for a run resumed after an interrupt or a pause, and `rewindFrom` in `lib/runtime/rewind.ts`. All three hand the signal to `applyRestoreSignal` in `lib/runtime/resumeSetup.ts`, so the whole-run cap below holds in each of them. Keep it that way: a loop that handles `RestoreSignal` on its own has no cap.

```
restore() → throws RestoreSignal
  → caught by the run loop, which calls applyRestoreSignal()
  → bumps execCtx._restoreCount, throws CheckpointError past execCtx.maxRestores
  → emits a checkpointRestored statelog event
  → calls ctx.restoreState(checkpoint)
  → applies options.args and options.globals overrides
  → re-enters the checkpointed node with deserialized state
  → step counters skip past already-executed statements
```

`RuntimeContext.restoreState()` (`lib/runtime/state/context.ts`):
1. Saves current token stats, because accounting data should not roll back
2. Revives the checkpoint's stack and globals JSON, then deserializes `StateStack` and enters deserialize mode
3. Deserializes `GlobalStore` from the checkpoint
4. Restores token stats onto the new GlobalStore

`options.globals` is applied afterwards by `runNode()`, and only against the checkpoint's own `moduleId`. Globals from other imported files come back from the checkpoint unchanged.

The step counter mechanism (the `if (__step <= N)` guards in generated code) ensures that on restore, execution resumes at the exact statement where the checkpoint was taken.

### RestoreOptions

`restore()` takes an `options` parameter, defined in `lib/runtime/errors.ts`:

```typescript
type RestoreOptions = {
  messages?: MessageJSON[];
  args?: Record<string, any>;
  globals?: Record<string, any>;
  maxRestores?: number;
};
```

`messages` injects messages into the restored state, which is useful for explaining why the restore happened. `args` overrides the restored node's arguments. `globals` overrides globals defined in the checkpoint's own module. `maxRestores` caps how many times this source location may be restored; past the cap `restore()` returns instead of throwing, so the program falls through rather than failing.

---

## What gets rolled back vs preserved?

| State | Rolled back? | Why |
|-------|-------------|-----|
| StateStack (locals, args, step counters) | Yes | Core of the rollback mechanism |
| GlobalStore (module-scoped globals) | Yes | Full state rollback |
| Message threads | Yes | Stored in StateStack frames |
| `static` values | **No** | Initialized once per process, outside the checkpointed globals |
| State held in imported JS modules | **No** | Never serialized, so it lives outside the rollback |
| Token stats | **No** | Accounting data should accumulate, not reset |
| Later checkpoints (ID > restored) | Deleted | Prevents inconsistent timeline |

Something has to survive the rollback for a retry loop to terminate. That is why the loop counter usually lives outside the GlobalStore, either as a `static` value or in a plain JS module the program imports.

Frame locals under the `__span_` prefix hold statelog span ids, so a resumed
run can log its events in the spans the paused run opened. They are ordinary
locals: serialized with the frame, covered by the integrity checksum, and
rolled back with everything else. A restored id is reused only in the trace
that minted it. See "Span ids across a resume" in
[`../hosting/statelog.md`](../hosting/statelog.md).

A checkpoint whose thread has since been repaired is stale. See "Reopen repair"
in [`threads.md`](./threads.md). `restoreThreadForResume` (in
`lib/runtime/threadRepair.ts`) throws rather than letting the old snapshot
overwrite the repaired thread. `MessageThread.repairs` is the generation number
both sides compare, and `markRepaired()` is its only writer.

---

## Function values in a checkpoint

A function value in a local or global, such as a tool list built with
`.partial()` and `.describe()`, is written by `FunctionRefReviver.serialize`
(`lib/runtime/revivers/functionRefReviver.ts`) as a small record. The record
names the function and lists the changes made to it. The function's code is
never written. `revive` finds the function in the registry and makes the same
changes again, in this order:

1. `rename`, when `registeredName` differs from `name`.
2. `partial`, from the bound values in `params`.
3. `describe`, from `toolDescription`.
4. `withParamSchema`, once for each entry of `paramSchemas`.
5. `preapprove`, when `isPreapproved` is set.

`paramSchemas` holds the JSON Schema each `.withParamSchema(name, schema)` call
was given, keyed by parameter name. For example, a saved toolbox tool is
`runTool.partial(...).describe(...).withParamSchema("request", schema)`, and
after a resume the model still sees the `request` type and not "any JSON
value". The record holds JSON Schema and not the zod schema built from it,
because zod values do not serialize. A schema may have a property named
`__nativeType`, and then the object that holds it is escaped like any other
record.

`partial` drops the entry of each parameter it binds, the same way it drops
that parameter from the zod shape. `withParamSchema` refuses a bound
parameter, so step 4 runs after step 2 and only sees unbound names. A
function with no `.withParamSchema` call has no `paramSchemas` key.

When the registry has no such function, `revive` returns a stub that throws if
called (`makeUnresolvedFunctionStub`). The stub keeps every field `serialize`
writes, `paramSchemas` included, so `serialize(revive(x))` equals `x`. It
builds no zod schema from the record, because a stub is never shown to a
model. A field added to `serialize` must be added to the stub and to the
round-trip tests in `functionRefReviver.test.ts` in the same change.

`sourceFile`, the file a function was defined in, is not written. A revived
function takes it from its registry entry, which comes from the module the
resuming process loaded.

---

## Configuration

In `agency.json`:
```json
{
  "checkpoints": {
    "maxRestores": 100
  }
}
```

`maxRestores` limits how many times any single checkpoint can be restored before throwing `CheckpointError`. This prevents infinite restore loops.

---

## Code generation

The imports template (`lib/templates/backends/typescriptGenerator/imports.mustache`) imports the three implementations and wraps each one in an `__AgencyFunction`, so generated code calls them exactly like any other Agency function. There is no injected `__state` argument; each implementation reads the ambient frame itself.

Generated code for `const cp = checkpoint()`:
```typescript
__stack.locals.cp = await __call(checkpoint, {
  type: "positional",
  args: []
});
```

Generated code for `restore(cp, {})`:
```typescript
const __funcResult = await __call(restore, {
  type: "positional",
  args: [__stack.locals.cp, {}]
});
```

See `tests/typescriptGenerator/checkpoint-restore.mjs` for the full generated output.

---

## Error types

Both defined in `lib/runtime/errors.ts`:

- **`CheckpointError`** — thrown when a checkpoint operation fails (invalid ID, max restores exceeded)
- **`RestoreSignal`** — the error `restore()` throws to signal the node runner. It carries the `Checkpoint` and the `RestoreOptions`. `runNode()` catches it, and user code never does.

---

## Relationship to interrupts

Interrupts use checkpoints under the hood. When an interrupt is triggered, the runtime creates a checkpoint and attaches it to the interrupt object. Responding to the interrupt restores from that checkpoint. The two mechanisms are unified: an interrupt is a checkpoint, a pause, and an external response. See [`interrupts.md`](./interrupts.md) and [`promptRunner.md`](../agents/promptRunner.md) for the prompt-side path.

---

## Usage patterns

### Basic retry loop

The counter lives in an imported JS module, so it sits outside the checkpointed
globals and survives each rollback. This is
`tests/agency/static-survives-restore.agency`.

```agency
import { getMutable, setMutable } from "../helpers/mutableVar.js"

static const config = { name: "agency", version: 1 }

node main() {
  const cp = checkpoint()
  setMutable("runs", getMutable("runs", 0) + 1)
  if (getMutable("runs", 0) < 3) {
    restore(cp, {})
  }
  return { config: config, runs: getMutable("runs", 0) }
}
```

### Capping restores by source location

`maxRestores` on the options object ends the loop without an error, because
`restore()` returns instead of throwing once the cap is reached. This is
`tests/agency/maxRestores.agency`.

```agency
import { getMutable, setMutable } from "../helpers/mutableVar.js"

node main() {
  const cp = checkpoint()
  setMutable("attempts", getMutable("attempts", 0) + 1)
  restore(cp, { maxRestores: 3 })
  return getMutable("attempts", 0)
}
```

### External persistence via getCheckpoint

`restore()` accepts the parsed JSON directly and revives it with
`Checkpoint.fromJSON`, which validates against the zod schemas in
`lib/runtime/state/schemas.ts`. zod drops any key a schema does not name, so
every field a `toJSON` in the checkpoint tree writes must be named in the
matching schema, or a checkpoint read back from JSON will lose it. Add the field
to its schema in the same change you add it to `toJSON`. Only checkpoints that
are stringified and reparsed hit the schema — the HTTP `/resume` round trip and
checkpoints loaded from disk. An in-process resume uses the `Checkpoint` object
itself, so it never touches the schema.

```agency
node main() {
  const cp = checkpoint()
  const data = getCheckpoint(cp)
  // `data` is a Checkpoint object, and it is JSON-serializable.
  // Write it to disk or a database, and pass it back to restore() later.
  return data
}
```

---


## Test locations

- **Unit tests**: `lib/runtime/checkpoint.test.ts`, `lib/runtime/state/checkpointStore.test.ts`
- **Generator fixture**: `tests/typescriptGenerator/checkpoint-restore.agency` + `.mjs`
- **Object IDs**: `lib/runtime/revivers/objectIdentity.test.ts`, `lib/runtime/state/stateIdentity.test.ts`, `lib/runtime/state/restoreIdentity.test.ts`, `tests/agency/object-identity/`, and the new-process case in `lib/cli/resume.spawn.test.ts`
- **Execution tests**: `tests/agency/maxRestores.agency`, `tests/agency/set-checkpoint.agency`, `tests/agency/static-survives-restore.agency`, `tests/agency/static-init-once.agency`

---

## Checkpoints and executing handlers (issue #616)

Not every checkpoint is a pause: guard scopes create pinned checkpoints
during normal execution, including inside handler functions. But the
interrupt-pause kind — where the run exits and hands a checkpoint to
the user — must never capture a stack with a handler mid-flight,
because handlers have no step address to resume into. The four
interrupt-pause creation sites each call
`StateStack.assertNoExecutingHandlers()` first: `raiseGuardTripsAtStep` in
`guardTripInterrupt.ts`, the TS-raise surface path in `agencyInterrupt.ts`, the
prompt-step bailout in `promptRunner.ts`, and the shared batch checkpoint in
`runBatch.ts`. The list it
checks is maintained by the interrupt dispatcher, is inherited by
branch stacks, and is deliberately never serialized: since no pause can
exist while it is non-empty, a deserialized stack correctly starts with
it empty.

## Integrity checksums

When a signing key is configured, every checkpoint carries an embedded HMAC
checksum a host can verify before resuming; the runtime itself never enforces
it. See `docs/dev/runtime/checkpoint-integrity.md`.

## Code fingerprints

Every checkpoint records a fingerprint of each module it has a live frame in;
a resume is refused when any of those modules has changed. See
`docs/dev/runtime/checkpoint-code-fingerprints.md`.
