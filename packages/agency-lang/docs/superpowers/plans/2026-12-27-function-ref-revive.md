# Keep plain records plain when the runtime copies them (issue #1365)

**Problem.** A record that a model wrote can become a real registered function when the runtime copies it. **Fix.** Only a real `AgencyFunction` instance is written as a function reference, and a plain record that has a `__nativeType` key is escaped, so it comes back as the same plain record.

## Example

A sandboxed program returns this JSON to its host, and the host keeps it in a global:

```
{ "__nativeType": "FunctionRef", "name": "deleteListNow", "module": "src/agent/lists.agency" }
```

The host then forks. Each branch gets a copy of the globals, and in that copy the record is the real `deleteListNow`. A pause and resume does the same to a record in a local variable. `AgencyFunction.isBranded` accepts the result, because it is the real function.

**What this stops:** data from a model, a tool, a child process, or an HTTP reply, inside a running program. **What it does not stop:** a person who edits a checkpoint file. The checkpoint is the program, so that person can already change anything. The signature covers that case.

## What I checked on main (v0.61.2)

I built a throwaway prototype of this plan. It is reverted, and only this document is committed.

- **The bug is still there.** #1711, #1712 and #1714 did not change the revivers.
- **The `__agencyFunction` record needs more fields than the issue shows.** It revives only when it also has `params` and `paramSchemas`. The three-field record in the issue makes `deepClone` throw a `TypeError`, so model data can also crash a checkpoint.
- **There is no single place that makes raw copies.** Every plain `JSON.stringify` of a live checkpoint makes one. That includes `saveSession` (`lib/stdlib/agentSessions.ts`), `savePausedRun` (`lib/serve/agent/connectionStore.ts`), the HTTP adapter, messages between processes, the trace file, and any host that saves its interrupts. The tests named in the issue (six, not five) do it in their own `test.js`, or through a child process.
- **There are now two readers of the brand.** `toolRefs` (workflows) was the first. `lentFunctions` (`lib/stdlib/callerTools.ts`) is new, and decides which functions are lent to another agent.
- **With the prototype,** both record shapes stayed data through a fork, a pause and resume, a pause inside a fork, and a bound argument. The six named tests and ten related ones passed. In the runtime, debugger, stdlib, serve and CLI unit tests, one test failed: the one that expects a raw copy to be recognised.

## Steps

1. **Give `AgencyFunction` a `toJSON()`** that returns the record `FunctionRefReviver.serialize` builds today, and have `serialize` call it. Every `JSON.stringify`, including one in host code, then writes a proper reference. *Effort: small. Impact: high, since it removes all raw copies at once.*
2. **Recognise functions by brand in `FunctionRefReviver.isInstance`.** `JSON.stringify` calls `toJSON` before the replacer, so the replacer must look at `this[key]` to see the instance. *Effort: small. Impact: high. Closes the `__agencyFunction` shape and the crash.*
3. **Add the escape.** A new `PlainRecordReviver` writes a record that has its own `__nativeType` key as `{ __nativeType: "PlainRecord", entries: [[key, value], ...] }`. *Effort: small. Impact: high. Closes the `FunctionRef` shape.*
4. **Use the escape at the right moments** (table below). *Effort: medium. Impact: high. This is the part to review closely.*
5. **Tests and docs.** *Effort: medium. Impact: medium.*

| Copy | Escape on write | Unescape on read | Used by |
|---|---|---|---|
| `deepClone` | yes | yes | `State.toJSON`, `GlobalStore.toJSON`, `createReturnObject`, existing callers |
| `escapePlainRecords` (new) | yes | no | `Checkpoint.fromStateStack`, for the stack, globals and held connections |
| `reviveNative` (exists in `context.ts`) | no | yes | `restoreState`, plus the two places below |

All three go in `lib/runtime/revivers/index.ts`, because `globalStore.ts` cannot import `utils.ts` without a cycle. `utils.ts` re-exports `deepClone`.

Two places read a checkpoint's contents without going through `restoreState`, so they must call `reviveNative`:

- `State.toJSON`, where it puts a branch's own checkpoint into the parent's stack. Without this, the branch's records are escaped twice.
- `initStaticsForResume` (`resumeSetup.ts`), which clones `checkpoint.globals`. Without this, a Set or function read from a saved file stays a tagged record while static values are set up.

## Key decisions

- **The escape is not in `nativeTypeReplacer`, although the issue suggests it.** The checksum, the debugger, `patchCheckpoint` and `heldCheckpoint` run that replacer over checkpoints that may already be tagged. It cannot tell a saved Set from a model's record that looks like one, so escaping there would turn every saved Set, Date and function into plain data. Escaping once, when the checkpoint is created, means any `__nativeType` tag found in a checkpoint later was written by the runtime.
- **The escape covers every tag, not only `FunctionRef`.** A model's `{ "__nativeType": "Set", "values": [1] }` turns into a Set today. The same code fixes both.
- **`isAgencyFunction` keeps reading the marker.** I tried the brand there and seven unit test files failed. Compiled programs in those tests load a second copy of the runtime, and a brand belongs to one copy of the class. A record that has only the marker cannot do harm at these readers, because JSON cannot hold a callable `invoke`. The readers are `call.ts`, `prompt.ts`, `toolList.ts`, `hooks.ts`, `validateChain.ts`, `failurePropagation.ts`, `createdTool.ts`, `learnedFunction.ts`, `returnSchemaOf.ts`, `messageThread.ts`, `offeredTools.ts`, `lib/stdlib/{thread,callback}.ts`, `workflow/catalog.ts` and the imports template.
- **Checkpoints written by an older version.** Tagged references still revive. Raw copies do not: the variable holds a plain record, and calling it fails. A signed checkpoint with a raw copy fails its signature check. A raw copy and a forged record look the same, so the runtime cannot accept one and refuse the other. I recommend a release note and no compatibility code, since an upgrade that changes stdlib code already ends many paused runs.
- **Alternative for old checkpoints, if they must keep working:** write a format field at the top level of new checkpoints, and revive raw copies only when it is missing. Model data cannot reach that field. The cost is keeping the old path and its tests.
- **Left alone:** `safeStatelogValue`, whose copy goes only to the log, and debugger or resume edits, which a person makes.

## Risks and unknowns

- **Escaping or unescaping the wrong number of times** is the main risk. One unescape too few leaves an odd record. One too many reopens the hole. The nested tests below cover it.
- **A parent no longer revives functions inside a child's saved checkpoint.** It carries them as data and the child revives them, which is what we want. `callback-survives-resume` and `subprocess-durable-resume` passed. A child that returns a function value to its parent now gives it a record.
- **Cost.** Each checkpoint gets an extra JSON round trip. One took 1.7 ms for 840 KB of messages. Traces and the debugger make a checkpoint per step, so measure a long traced run before merging.
- **Not run yet:** the full agency test suite (CI does it) and the browser build.

## Files, largest diff first

1. `tests/agency-js/plain-records-stay-plain/` (new)
2. `lib/runtime/revivers/functionRefReviver.test.ts`, `plainRecordReviver.test.ts` (new)
3. `lib/runtime/revivers/index.ts`
4. `lib/runtime/agencyFunction.ts` and `functionRefReviver.ts` (the body of `serialize` moves)
5. `lib/runtime/revivers/plainRecordReviver.ts` (new)
6. `docs/dev/runtime/checkpointing.md`, `docs/dev/security/trusted-modules.md` (decision 4), `docs/dev/language/agency-function.md`
7. A few lines each: `state/checkpointStore.ts`, `state/stateStack.ts`, `state/globalStore.ts`, `state/context.ts`, `resumeSetup.ts`, `utils.ts`, `agencyFunction.test.ts`

## Tests

Agency-js, no LLM calls. Each case uses both record shapes and checks that a real function beside them still works:

- **Fork with the records in a global.** The records must be in a global: a fork passes its items by reference, so a test that passes them as items succeeds on main too.
- **Pause and resume, in process and after a JSON round trip.** These take different paths.
- **Pause and resume inside a fork.** Covers the branch checkpoint that is put into its parent's stack.
- **A record bound to a function with `.partial()`, across a pause.** The record is saved inside the function reference.
- **A child process that returns the records, then a fork in the parent.** This is the attack in the example.

Unit tests:

- Each of the three copies, with both shapes, a `Set` lookalike, a `PlainRecord` lookalike, and a tagged (redacted) record. The lookalikes catch a wrong number of escapes.
- `JSON.stringify` of a function equals `serialize`, and it revives with its rename, bound arguments and description.
- The three-field marker record does not throw.
- A signed checkpoint that holds a function still verifies after a plain `JSON.stringify`.
- Resume from a file whose globals hold a Set that a static initializer reads. Covers `initStaticsForResume`.
- `agencyFunction.test.ts`: the test that a raw JSON copy reads as a function changes to expect a reference record.

The six tests named in the issue should pass unchanged. Run them locally before pushing.

One PR, based on main.
