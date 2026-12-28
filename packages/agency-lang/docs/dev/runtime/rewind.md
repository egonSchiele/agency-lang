# Rewind

Rewind replays an Agency execution from a saved checkpoint, optionally with
different values for the local variables in the checkpoint's top stack frame.
It is how the debugger's "rewind" command works, and it is available to any
TypeScript caller of a compiled Agency module.

Checkpoints themselves are the subject of
[checkpointing.md](checkpointing.md). This note covers only the rewind path.

## Quick start

```ts
import { main, rewindFrom } from "./agent.js";

// The agency program calls checkpoint() and returns getCheckpoint(cid),
// so the run hands its checkpoint back to JS.
const { data: checkpoint } = await main();

// Replay from that checkpoint, overriding a local.
const fixed = await rewindFrom(checkpoint, { mood: "happy" });
```

`tests/agency-js/imported-module-callback-rewind/` is a working end-to-end
example of exactly this shape.

## Where checkpoints come from

There is no automatic checkpoint after every LLM call. A checkpoint reaches
you one of these ways:

- Agency code calls the `checkpoint()` builtin, which returns a numeric id.
  `getCheckpoint(id)` turns that id back into a `Checkpoint` value the program
  can return. Both live in `lib/runtime/checkpoint.ts`.
- The `onCheckpoint` callback hands a host every statement checkpoint on
  the top-level stack as plain JSON. See `callback-hooks.md`.
- The debugger takes rolling checkpoints. `debugStep`
  (`lib/runtime/debugger.ts`) builds one with `Checkpoint.fromContext` on every
  step, writes it to the trace writer, and hands it to
  `DebuggerState.createRollingCheckpoint`. A compiled module exposes the whole
  store as `__getCheckpoints()`.
- An interrupt carries the checkpoint it was raised at.

`debugStep` skips both the trace write and the debugger entirely when
`ctx._skipNextCheckpoint` is set, which is what stops a rewind from
immediately re-recording the checkpoint it just restored.

## `rewindFrom(checkpoint, overrides, opts?)`

Every compiled Agency module exports it. The generated wrapper lives in
`lib/templates/backends/typescriptGenerator/imports.mustache` and binds the
module's `__globalCtx`:

```ts
export const rewindFrom = (
  checkpoint: Checkpoint,
  overrides: Record<string, unknown>,
  opts?: { metadata?: Record<string, any>; invocation?: InvocationOptions },
) =>
  _rewindFrom({
    ctx: __globalCtx,
    checkpoint,
    overrides,
    metadata: opts?.metadata,
    invocation: opts?.invocation,
  });
```

`opts.metadata.callbacks` is merged onto the rewound execution's callbacks, and
`opts.metadata.debugger` becomes its `DebuggerState`. `opts.invocation` is
resolved the way a resume resolves its invocation: the root policy and the
budget are installed again on the replay, so a caller who started the run with
a policy must pass it here too, or the replay runs without it. The debugger
passes all three (`lib/debugger/driver.ts`).

The implementation is `rewindFrom` in `lib/runtime/rewind.ts`. It:

1. deep-clones the checkpoint, so the caller's copy is never mutated;
2. applies the overrides;
3. mints a fresh run id and a fresh execution context, so a replay shows up as
   a distinct run in traces;
4. calls the shared `restoreForResume` setup, which verifies code identity,
   reinstalls the root policy and budget, registers callbacks, and restores
   state, then sets `_skipNextCheckpoint`;
5. runs the checkpoint's node to completion, looping on `RestoreSignal` so a
   `restore()` inside the replay is honored;
6. returns `createReturnObject({ result, globals })`, the same
   `{ messages, data, tokens }` shape a direct call returns.

## Overriding values and edits

`rewindFrom(checkpoint, overrides, { edits })` takes the old override map
and a list of edits, and applies both before the replay through
`applyResumeEdits` (`lib/runtime/resumeSetup.ts`): each override becomes
a `setLocal` edit on the frame the checkpoint was taken in, then the
edits follow, so an explicit edit wins. The edits, their addresses, and
what each may change are in [checkpoint-patch.md](checkpoint-patch.md).
A refused edit throws `CheckpointEditError`, with every reason, and
nothing is replayed.

```ts
const fixed = await rewindFrom(checkpoint, { mood: "happy" }, {
  edits: [{ op: "appendMessage", text: "Stop research now. Write it up." }],
});
```

An override lands on the frame the checkpoint was taken in: inside a
tool call that is the tool's frame, and at one of the tool loop's own
stops it is the frame that called `llm()`. Arguments, outer frames,
globals, threads, guards, and branches are reached with an edit and its
address.

`applyOverrides(checkpoint, overrides, settings)` writes the overrides
into a checkpoint in place, re-signing a signed one; `patchCheckpoint`
beside it takes edits and returns a new checkpoint or the refusals.

### A loop round in progress keeps its item

A checkpoint taken inside a `for` round holds that round's item. An override that changes the loop's list does not change it: the round in progress runs with the item it had, and the rounds after it read the new list. See "A loop goes back into the round it paused in" in `interrupts.md`.

## Handlers

Rewind works with `handle` blocks, including nested handlers across function
calls. Restoring the checkpoint replays the call chain through the state stack,
which re-registers every handler along the way. Handlers are never serialized,
so this replay is the only thing that puts them back.

## Key files

| File | Role |
|------|------|
| `lib/runtime/rewind.ts` | `rewindFrom`, `applyOverrides` |
| `lib/runtime/state/checkpointPatch/` | the edits a rewind takes; see `checkpoint-patch.md` |
| `lib/runtime/resumeSetup.ts` | shared setup for rewind, interrupt response, and CLI resume |
| `lib/runtime/interrupts.ts` | lifecycle-complete CLI resume |
| `lib/runtime/checkpoint.ts` | `checkpoint()`, `getCheckpoint()`, `restore()` |
| `lib/runtime/state/checkpointStore.ts` | `Checkpoint`, `CheckpointStore` |
| `lib/runtime/debugger.ts` | `debugStep` — trace write plus rolling checkpoints; a rolling checkpoint taken inside a tool call names the tool's branch in `branchPath` |
| `lib/runtime/state/context.ts` | `_skipNextCheckpoint` flag |
| `lib/templates/backends/typescriptGenerator/imports.mustache` | the exported `rewindFrom` / `__getCheckpoints` wrappers |
| `lib/debugger/driver.ts` | the debugger's rewind command |
| `tests/agency-js/imported-module-callback-rewind/` | end-to-end test |
