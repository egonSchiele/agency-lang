# Keep plain records plain when the runtime copies them (issue #1365)

**Problem.** A record that a model wrote can become a real registered function when the runtime copies it. **Fix.** A checkpoint stores plain JSON from the moment it is created. Only a real `AgencyFunction` is stored as a function, and a program's record that looks like a stored function is escaped, so it comes back as the same record.

This is the second version. The first is in the history of this file, and [its review](./2026-12-27-function-ref-revive-review.md) is why the design changed.

## Example

A sandboxed program returns this JSON to its host, and the host keeps it in a global:

```
{ "__nativeType": "FunctionRef", "name": "deleteListNow", "module": "src/agent/lists.agency" }
```

The host then forks. Each branch gets a copy of the globals, and in that copy the record is the real `deleteListNow`. A pause and resume does the same to a record in a local variable. A record of a function's fields, `{ "__agencyFunction": true, "name": …, "params": [], "paramSchemas": {} }`, has the same effect.

**What the fix stops:** data from a model, a tool, a child process, or an HTTP reply, inside a running program. **What it does not stop:** a person who edits a checkpoint file. The checkpoint is the program, so that person can already change anything. The signature covers that case.

## For the owner to read before merge

**1. TypeScript code that reads `interrupt.checkpoint.stack` now sees stored values.** Before, a `Set` in a local was a `Set` there, and a function was an `AgencyFunction`. Now they are what a saved checkpoint always held:

```
interrupt.checkpoint.stack.stack[0].locals.seen
// before: Set(1) { "a" }
// now:    { __nativeType: "Set", values: ["a"] }
```

This affects a host that inspects the state of a paused run in the same process, including through `onCheckpoint` and `getCheckpoint`. Nothing in this repo depended on the live form. I did not check other repos. A host that only stores the checkpoint and resumes it needs no change, and one that saves it with plain `JSON.stringify` now keeps a `Set` that it used to lose.

**2. Some checkpoints saved by an older version cannot be resumed.** This is so only when one was saved with plain `JSON.stringify` and holds a function value in a variable, an argument, or a thread. The old file holds the function's fields, which look the same as a record a model wrote. Every other old checkpoint still resumes. What each user sees:

| Saved run | What happens |
|---|---|
| `agency agent --resume` | "This session was saved by an earlier version of agency agent and can't be continued." This message exists today, for a session whose code changed. |
| `agency resume`, a TypeScript host, `restore()` | `OldCheckpointError`: "This run was saved by an older version of Agency and holds a function that cannot be restored. Start a new run, or resume this one with the version of Agency that saved it." |
| HTTP `/resume` | Status 409 with the text above |
| A run paused for another agent (`agency listen`) | The existing reply for an agent that was updated while the caller waited |

**3. The debugger, `agency resume` overrides, and HTTP edits can set JSON values only.** Typing `{"__nativeType":"Set","values":["a"]}` used to set a `Set`. It now sets that record. TypeScript code can still pass a real `Set`, `Date`, or function.

**4. A program that loads two copies of the runtime.** Each copy has its own brand, so a function from the other copy is stored as a record and cannot be called after a resume. Before, a raw copy was rebuilt from the registry. The docs now say to load one copy per program.

## What the review found, and what I did

| Finding | Reproduced | Decision |
|---|---|---|
| A tool whose schema has a property named `__nativeType` makes every checkpoint throw | Yes, for `createTool` and `.withParamSchema` | The first design is dropped. A checkpoint is stored as tags at creation, as the review proposed, and functions get no `toJSON()`. |
| Resume edits and overrides still turn a record into a function | Yes, on main | Edits write through `toTaggedJSON`. |
| Old checkpoints fail in confusing ways | By reading | `format` field and `OldCheckpointError`. |
| `restoreCreatedTool` and `registerTools` accept a marker-only record | Yes. On main `registerTools([record])` replaces the real function, and the next checkpoint throws. | `isAgencyFunction` requires a callable `invoke`. Both call it. |
| A function from a second copy of the runtime should fail when it is stored | By reading | **Rejected.** On main such a program breaks only if it calls that function after a resume. Throwing when it is stored would break every fork and checkpoint in the program. The limit is documented instead. |

The build is smaller than the review's proposal. Because every stored checkpoint is plain JSON, one replacer that escapes and one reviver that unescapes are enough, and `deepClone` and its callers need no change.

I found no program for which the new design fails.

## Design

Three functions, each used for one thing:

| Function | From | To | Used for |
|---|---|---|---|
| `toTaggedJSON` (new) | live values | tags | creating a checkpoint, and the values an edit writes |
| `reviveNative` (moved from `context.ts`) | tags | live values | restoring a checkpoint |
| `deepClone` (unchanged) | live values | live values | copying a value inside a run |

The rule: tag once, revive once. Code that passes a stored checkpoint on uses plain `JSON.stringify`.

## Steps

1. **`PlainRecordReviver`**, last in the list of revivers. It writes a record that has its own `__nativeType` key as a list of its entries. `FunctionRefReviver.isInstance` checks the brand.
2. **`State.toJSON`, `StateStack.toJSON`, and `Checkpoint.fromStateStack`** store tags. `GlobalStore` gets `toTaggedJSON()` beside `toJSON()`, which `clone` still uses.
3. **Restores** call `reviveNative` once: `restoreState` and `initStaticsForResume`.
4. **Code that handles stored checkpoints** stops using the replacer, which would escape twice: the pause payload, the held checkpoint file, the checksum, the patch, and the debugger's channel.
5. **Edits** (`checkpointPatch/lower.ts`) write through `toTaggedJSON`: `setLocal`, `setArg`, `setGlobal`, and `setBranchResult`. The overrides of a resume are lowered to these.
6. **`isAgencyFunction`**, and its copy in `messageThread.ts`, require a callable `invoke`.
7. **Old checkpoints:** a `format` field, written only on new checkpoints so an old signature still verifies, and `oldCheckpoint.ts`, called before a resume applies edits, in `restore()`, before the command line verifies the signature, and by `agency agent --resume`.
8. **The debugger** shows an escaped record as the program has it.

## Handlers

No step changes when a handler is registered or which handlers run. Handlers are pushed on `__ctx.handlers` by the generated code and are never part of a checkpoint. No step touches them, `executingHandlers`, or the generated code. A handler sees the same live `intr` as before. The one difference is after a resume, when a record in the interrupt's data is still that record.

## Tests

- `tests/agency-js/plain-records-stay-plain`, with no model call. Four records go through a fork, a child process, a pause resumed live, a pause saved as text, a pause in a fork, a bound argument, an interrupt's answer, an edit, an override, and a checkpoint held in a variable. It also covers a schema with a `__nativeType` property, `registerTools` with a record, a `Set` and `Date` resumed in a new process, and both kinds of old checkpoint. It fails on main.
- Unit tests beside each changed file.
