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
  format?: number;          // the form its values are in, absent on a checkpoint from an older version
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

`toTaggedJSON` and `reviveNative` are in `lib/runtime/revivers/index.ts`. Call each once: tagging a stored checkpoint again escapes its tags, and reviving it twice turns a program's own record into what its tag names. Code that only passes a checkpoint on, such as the debugger's channel or the trace writer, uses plain `JSON.stringify`.

A function is recognised by `AgencyFunction.isBranded`, which no record passes. A process that loads two copies of the runtime has two brands, so a function from the other copy is stored as a record of its fields and cannot be called after a resume. Load one copy of the runtime per program.

### Checkpoints from an older version

Before the `format` field, a checkpoint held live values. A host that saved one with plain `JSON.stringify` kept a function's fields without the function, and the runtime rebuilt the function from them. Those fields look the same as a record a model wrote, so the runtime now refuses such a checkpoint with `OldCheckpointError`. `lib/runtime/oldCheckpoint.ts` makes the check on every restore. An older checkpoint that holds no such record is still restored.

A block is a function in the frame of the call it was passed to. So an older checkpoint that paused inside any block holds a raw copy and is refused, even when the program has no function in a variable. Three programs that an older version paused and a host saved with `JSON.stringify`:

```
// Refused: a function in a variable.
node holdsFunction() {
  const fn = helper
  const answer = interrupt test::pause("continue?", {})
  return fn()
}

// Refused: the pause is inside a block.
node pausesInBlock() {
  const names = ["a", "b"]
  const out = map(names) as name {
    const answer = interrupt test::pause("continue?", { name: name })
    return "${name}!"
  }
  return out
}

// Resumes: a model calls a tool and the tool raises the interrupt.
// No frame holds a function.
node toolAsks() {
  return llm("call the tool", { tools: [approvalTool] })
}
```

Some older checkpoints were written with tags, such as the file a held run saves. Such a checkpoint is restored, and a function reference in it becomes the function it names. A raw copy and a reference are treated differently because of what this version can do with each. A raw copy is no longer rebuilt into a function, so the run would fail at its next call to it; refusing the checkpoint gives the person a message they can act on. A reference still names a registered function, so it still works.

The fix for issue #1365 covers checkpoints made by this version. When an older version made a checkpoint, it had already turned a record that looked like a function into the function, and it stored an ordinary reference. Nothing in the file shows where that reference came from. So a run that an older version paused resumes with what that version stored, and a record that had already become a function stays one.

`agency resume` prints the refusal as a message and exits with code 1. The program did not crash, so there is no crash banner and no stack trace (`runCliEntry` in `lib/runtime/cliEntry.ts`).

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
