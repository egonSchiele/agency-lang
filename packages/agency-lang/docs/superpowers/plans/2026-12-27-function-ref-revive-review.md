# Review: Keep plain records plain when the runtime copies them (issue #1365)

**Verdict.** The diagnosis is right and the escape works, but change the design before building it. The plan should store a checkpoint as tagged JSON. It plans to keep live values in the checkpoint and add `toJSON()` to every function. Tagged JSON fixes one crash the plan would introduce, removes two of its steps, and makes checkpoints cheaper than they are today.

**How I tested.** I copied the package into a scratch folder in this worktree, applied the planner's prototype, and then tried variants of it. The scratch folder is deleted and no code was changed. "Unit tests" below means `lib/runtime`, `lib/debugger`, `lib/stdlib`, `lib/serve` and `lib/cli`. Three test files failed in every run because the scratch copy had no `docs/` or `.github/`. I leave them out of the counts.

## Must fix

### 1. Escaping at checkpoint time can crash a function's own schema

The prototype's `escapeForCheckpoint` escapes plain records and then revives functions, Sets and Dates. Reviving a function runs real code on its saved fields, and those fields are escaped at that moment. A tool whose JSON Schema has a property named `__nativeType` shows the problem:

```
inputSchema: { type: "object", properties: { __nativeType: { type: "string" } } }
```

The `properties` record has its own `__nativeType` key, so it is escaped. The reviver then passes the escaped record to `z.fromJSONSchema`:

```
Cannot use 'in' operator to search for '$id' in PlainRecord
```

- I got this error for a tool built by `createTool` (`createdTool.ts`, `buildCreatedTool`) and for `.withParamSchema(...)`, which `applyParamSchemas` calls again (`functionRefReviver.ts:207`).
- The same `createTool` tool clones without error on main.
- A model writes the schemas of toolbox tools. One such tool in a variable would make every checkpoint throw, including the checkpoint an interrupt needs.

**Change.** Do not revive when writing a checkpoint. Must-fix 2 does this.

### 2. Store the checkpoint as tagged JSON, and drop `toJSON()`

The plan keeps live values in `Checkpoint.stack` and `Checkpoint.globals`. That is why every later plain `JSON.stringify` is a hazard, and why the plan needs `toJSON()`. If the checkpoint already holds tagged JSON, a plain `JSON.stringify` of it loses nothing.

The change that worked in my copy:

- One function writes tagged JSON: `JSON.parse(JSON.stringify(value, escapingReplacer))`, with no reviver.
- `State.toJSON` and `StateStack.toJSON` (`stateStack.ts:280-328`, `1254`) call it where they call `deepClone` today. They also call it on `scopedCallbacks[].fn`, `interruptData` and `globalsJSON`, which are copied by reference today.
- `Checkpoint.fromStateStack` calls it on the globals and on the held connections.
- `reviveNative` unescapes, and `initStaticsForResume` calls it, as the plan says.
- `FunctionRefReviver.isInstance` uses the brand, as the plan says.

What this removes from the plan:

- **Step 1.** `AgencyFunction` needs no `toJSON()`, and the replacer needs no `this[key]` lookup for functions. Question 1 below then has a short answer: nothing outside checkpoints changes.
- **The `reviveNative` call in `State.toJSON`.** A branch's checkpoint is already in the stored form, so `stateStack.ts:307` stays as it is. That was the one place where the plan had to undo an escape in the middle of writing.
- **The extra pass over the stack.** See the cost table in question 7.

What it fixes in addition: a real `Set` or `Date` in a variable is lost today when a checkpoint is saved with plain `JSON.stringify`. The plan keeps that loss, while the tagged form does not have it:

```
plan:    {"s":{},"d":"1970-01-01T00:00:00.000Z"}
tagged:  {"s":{"__nativeType":"Set","values":[1]},"d":{"__nativeType":"Date","iso":"1970-01-01T00:00:00.000Z"}}
```

This affects `saveSession` (`agentSessions.ts:190`), `savePausedRun` (`connectionStore.ts:412`), the HTTP adapter (`http/adapter.ts:99`), the trace writer, and the debugger's save command (`driver.ts:827`).

Results in my copy:

| Check | Result |
|---|---|
| Six tests named in the issue | all pass, unchanged |
| 19 more agency and agency-js test runs (fork, interrupts, pause, rewind with edits, restore, subprocess, run policy, trusted modules) | all pass |
| Unit tests | one failure, `stateStack.test.ts:323`, which expects a bare JavaScript function to pass through `State.toJSON` by reference |
| Both record shapes, a `Set` lookalike and a `PlainRecord` lookalike, in a local, a global and a bound argument, through a fork, a pause, and a pause in a fork, live and after a JSON round trip | all stay plain, and a real function beside them in the pause test still works |

The same program on main turns the first two shapes into the function in every case.

**Costs to accept.** Code that reads `interrupt.checkpoint.stack` in process now sees tagged values where it saw live ones. `StateStack.fromJSON(stack.toJSON())` no longer restores a Set without `reviveNative` between the two. The only non-test caller is `restoreState`, which already calls it.

### 3. Edits and overrides on a resume still forge a function

The plan leaves out "debugger or resume edits, which a person makes". Two of these paths do not involve a person at the keyboard:

- `/resume` accepts `edits` in the HTTP body when the host sets `allowEdits` (`serve/http/adapter.ts:243-253`).
- `respondToInterrupts` and `rewindFrom` take `overrides` from host TypeScript. A host may fill them from a model's reply or a form.

`patchCheckpoint` writes the value after the escape was applied (`checkpointPatch/lower.ts:135`, `147`, `164`), and `restoreState` then unescapes it once. This is the "one unescape too many" case. I confirmed it with both an override and an edit:

```
edits: [{ op: "setLocal", name: "recs", value: { tagged: { __nativeType: "FunctionRef", name: "deleteListNow", ... } } }]
→ recs.tagged is the real deleteListNow
```

A signature does not help. The host verifies the checkpoint, applies the edit, and signs the result. An edit is meant to change data only (`fieldKinds.ts`), so it should not be able to name any registered function.

**Change.** Escape the value in `lower.ts` for `setLocal`, `setArg`, `setGlobal` and `setBranchResult`. The other edits write text, tool names and limits, so they need no change. With this change both cases stayed plain, and no debugger or checkpoint patch test failed. One thing is lost: a person can no longer type a tagged `Set` into the debugger as JSON. If that matters, let the debugger opt in.

### 4. Old checkpoints fail with a message nobody can act on

The plan relies on an upgrade changing stdlib code, so that the fingerprint check refuses old paused runs. This PR changes only `lib/runtime`. The fingerprint is a hash of each module's generated code (`typescriptGenerator.ts:89`), and this change does not alter generated code, so the check passes and the old run continues.

What then happens to a checkpoint saved with plain `JSON.stringify`, such as a saved `agency agent` session or a paused served run:

- A function in a variable comes back as a plain record. Calling it gives a failure that says `target.invoke is not a function`.
- In a `tools:` list the error is `fn.validateForLLM is not a function` (`toolList.ts`).
- A scoped callback fails each time it fires. `invokeCallback` calls the missing `invoke`, and `fireWithGuard` catches the error, so the run goes on without the callback.

An old checkpoint also holds model records that were never escaped, so a `FunctionRef` record in it still becomes a function. The release note should say so.

**Change.** Add an optional `format` number to the checkpoint and its zod schema (`schemas.ts:108`), and set it in `fromStateStack`. In `restoreForResume`, when the field is missing and the checkpoint contains a record with `__agencyFunction: true`, throw a `CheckpointError`:

```
This run was saved by an older version of Agency and holds a function that cannot be restored. Start a new run.
```

An old checkpoint with no raw function still resumes. The search runs only on old checkpoints. This is a smaller step than the plan's alternative, because it never revives a raw copy. A model could put the marker in an old checkpoint, and the only effect would be this refusal.

## Should fix

### 5. Make `isAgencyFunction` check for a callable `invoke`

The plan's argument is that a marker-only record does no harm because JSON cannot hold a callable `invoke`. Put that in the check:

```ts
(value as any).__agencyFunction === true && typeof (value as any).invoke === "function"
```

It works across two copies of the runtime, which was the plan's reason to avoid the brand. In my copy the only extra failing unit test was the raw copy test in `agencyFunction.test.ts` that the plan already changes. `messageThread.ts:24` has its own copy of the check and needs the same change. Keep the brand in `FunctionRefReviver.isInstance`, `toolRefs` and `lentFunctions`.

Question 5 lists two readers where the plan's claim is weak without this.

### 6. Say what happens when two copies of the runtime are loaded

With the brand in `FunctionRefReviver.isInstance`, a function made by another copy of the runtime is no longer recognised. Under the plan, its `toJSON()` output looks like a model's record, so it is escaped and comes back as data. On main it is rebuilt from the marker. `trusted-modules.md` already requires one copy for the child process. The plan should state the same for every program, and fail with a message when a value has the marker and an `invoke` but no brand.

### 7. Add the missing tests

- A tool with a schema property named `__nativeType`, built by `createTool` and by `.withParamSchema`, in a variable across a pause (finding 1).
- An edit and an override whose value is each record shape (finding 3).
- A checkpoint held in a variable, across a pause, then restored. This is the deepest nesting the runtime produces, since a failure can carry a checkpoint. The tagged form passed this in a unit experiment.
- A real `Set` and `Date` in a variable, saved with plain `JSON.stringify` and resumed (finding 2).
- An old checkpoint with a raw function, expecting the message in finding 4.

### 8. Smaller points

- `docs/dev/language/agency-function.md:20` says the registry rebuilds a raw copy. The plan lists this file. The comments in `agencyFunction.ts` on `__agencyFunction` and on `isAgencyFunction` say the same and need the same edit.
- `PlainRecordReviver.revive` must use `Object.fromEntries`. Assigning keys in a loop would let a `__proto__` key set the prototype. The prototype does this correctly.
- The debugger shows an escaped record in its stored form, `{ __nativeType: "PlainRecord", entries: [...] }`. `checkpointFromWire` (`attach/serveIO.ts:33`) can leave it escaped, but the panes should show the record itself.
- `docs/dev/runtime/checkpoint-patch.md` should be on the file list if finding 3 is accepted, and `checkpoint-integrity.md` if finding 2 is.
- `dist/lib/runtime/revivers/plainRecordReviver.js` is left over from the prototype in this worktree. It is ignored by git and nothing imports it.

## Answers to the questions

### 1. What `toJSON()` changes outside checkpoints

With finding 2 the plan does not need `toJSON()`, and none of this applies. If it stays:

| Place | Effect |
|---|---|
| Tool definitions sent to a model (`toolList.ts`, `describedTool.ts`) | None. They read `toolDefinition` and never stringify the function. |
| MCP, HTTP and agent metadata (`serve/discovery.ts`, `http/adapter.ts:314`) | None. They read named fields. |
| `agency doc` | None. It works from source. |
| A tool that returns a function (`toolInvocation.ts:184`), `printJSON`, `JSON.stringify` in Agency code | The text changes from every field to a short reference. |
| Statelog events (`redactForStatelog.ts:289`) | Shorter text. Redaction still works, because bound values are the same objects. |
| Process messages (`ipcChild.ts`, `subprocess-bootstrap.ts:93`, `callbackForwarding.ts`) | A function in `args`, a result or interrupt data arrives as a reference record. It could not be called before either. After the plan, a later copy no longer turns it into a function. |
| Trace (`contentAddressableStore.ts:122`) | `canonicalize` does not call `toJSON`, so a chunk's hash covers all of the function's fields and the line holds the short form. No reader checks the hash, so nothing breaks. |
| Checkpoint signature (`checkpointChecksum.ts:35`) | Same bytes before and after a file round trip. |
| Test snapshots | I found no expected output that contains a raw function. `learned-tools-resume/test.js:50` searches for a `FunctionRef` tag, and it passed. |

### 2. Is the escape table complete?

Yes for writers, and no for readers because of finding 3. "Once" means one escape and one unescape.

| Path | Result |
|---|---|
| Interrupt response, `resumeFromCheckpoint`, `rewindFrom`, `agency resume` | Once. All go through `restoreForResume` and `restoreState`. The `deepClone` calls at `interrupts.ts:900`, `1083` and `1241` escape and unescape, so they change nothing. |
| `restore(cp)` in a program | Once. Its `args` and `globals` options are written to live state after the restore (`resumeSetup.ts:182`), so they are safe. |
| Edits and overrides | One unescape too many (finding 3). |
| Branch checkpoints and concurrent interrupts | The plan needs its `reviveNative` in `State.toJSON`. Finding 2 removes the need. |
| `branch.globalsJSON`, `interruptData` | Live values until the checkpoint is written, then once. |
| Subprocess pause | The child's checkpoint is data in the parent's frame (`ipc.ts:1565`). It is escaped and unescaped with that frame, and the child unescapes its own layer. |
| Held interrupts (`heldCheckpoint.ts:65`), debugger wire, `patchCheckpoint` | They tag and do not escape, which is right for a checkpoint. |
| Static values on a resume | Needs `reviveNative`, as the plan says. |
| Saved session transcripts (`agentTranscript.ts:70`, `agentSessions.ts:269`), token stats, `_checkpointFitsThisCode` | They read the checkpoint directly. They read message text, numbers and hashes, which the escape never changes. |

Every checkpoint is written by `fromStateStack`. The other `new Checkpoint(...)` calls copy one that exists.

### 3. Can a model forge the escape?

No, as long as the value is escaped before it is unescaped. Take the record in the question:

```
live:      { __nativeType: "PlainRecord", entries: [["__nativeType","FunctionRef"], ["name","deleteListNow"], ...] }
written:   { __nativeType: "PlainRecord", entries: [["__nativeType","PlainRecord"], ["entries",[["__nativeType","FunctionRef"], ...]]] }
read back: the live record again
```

The escape applies to any record with its own `__nativeType` key, including one that already looks escaped. The reviver visits children first and does not visit its own result, so one read removes one layer. The keys of an escaped record sit inside arrays, so no tag is visible while the layer is there. I ran this for a clone, a checkpoint, two checkpoints in a row, a checkpoint inside a checkpoint, and a record inside a `Set` lookalike. Finding 3 is the one path that skips the escape.

### 4. Handlers

No step skips a handler or changes how one is registered. Handlers are not serialized. `restoreForResume` installs the policy handler before it restores state, and the plan does not touch that order.

Two effects to know about:

- With `toJSON()`, a parent's handler that receives a child's interrupt sees a function in its data as a reference. `name` and `module` are still there. `sourceFile` and `toolDefinition` are gone, so a user's rule that reads them stops matching. I found no stdlib effect that puts a function in its data. Without `toJSON()` nothing changes here.
- Finding 1 would make the checkpoint for an unanswered interrupt throw. The action does not run in that case, but the run cannot be paused.

### 5. Readers of the marker

| Reader | With a marker-only record |
|---|---|
| `call.ts`, `prompt.ts`, `hooks.ts`, `validateChain.ts`, `learnedFunction.ts` | Throws a `TypeError` at `invoke`. |
| `toolList.ts` | Throws at `validateForLLM`. |
| `thread.ts` (`_setHiddenTools`), `createdTool.ts:38` | Throws at `getUnboundParams`. |
| `returnSchemaOf.ts`, `workflow/catalog.ts` | Harmless. `toolRefs` checks the brand first on the workflow path. |
| `failurePropagation.ts` | Skips a clearer message, then the call throws. |
| `messageThread.ts`, `callback.ts` | Stored, and throws when used. |
| `offeredTools.ts:13` | Accepts the record as an offered tool. Describing or calling it then fails. |
| `createdTool.ts:87` | **Builds a real, branded function** from the record's `module` and a definition in the same data. It is only reached through a `FunctionRef` tag, so the plan closes it for model data and finding 3 leaves it open for edits. `sourceFile` is null, so `toolRefs` still refuses the function. |
| `registerTools.mustache` | **Not in the plan's list.** `registerTools([record])` writes the record into the registry over the real function with that name and module, so later revives of that function return the record. A program has to pass model data to `registerTools` for this. I read this from the code and did not run it. |

The claim holds for running code. It does not hold for the last two, and finding 5 closes both.

### 6. Old checkpoints

See finding 4.

### 7. Cost

Average of 100 runs, measured on the stack alone:

| | 822 KB in 600 messages | 1.3 MB in 20,000 small messages |
|---|---|---|
| Main: `StateStack.toJSON` | 1.2 ms | 19.5 ms |
| Plan: the same plus one extra pass | 1.2 + 1.2 ms | 19.5 + 20.1 ms |
| Finding 2: `toJSON` writes tagged JSON | 0.9 ms | 10.1 ms |

The plan doubles the work, and finding 2 reduces it to between half and three quarters of today's. Reviving is the slow part, and writing a checkpoint does not need it. The globals still take one extra pass. A second method on `GlobalStore` that writes the tagged form would remove it, since `GlobalStore.toJSON` must keep returning live values for `clone`.

### 8. A smaller fix, and the planned tests

Finding 2 is the smaller fix. The brand in `isInstance` alone is a one-line change that closes the `__agencyFunction` shape and the crash, but the six tests in the issue need raw copies until checkpoints are stored tagged, and the `FunctionRef` shape stays open. I would not split it.

The planned tests are good. On main:

- **They fail today, as they should:** the fork, the pause (live and after JSON), the pause in a fork, and the bound argument. I ran these. The three-field marker test and the `Set` lookalike also fail today.
- **They pass today and guard against a wrong number of escapes:** the `PlainRecord` lookalike, and a static initializer that reads a Set. The signed checkpoint that holds a plain function should also pass today. Say so in the plan, so nobody expects them to fail first.
- **I did not run** the child process test against main.

If `toJSON()` is dropped, the test that `JSON.stringify` of a function equals `serialize` goes too, and the raw copy test in `agencyFunction.test.ts` changes only for finding 5.

### 9. Anti-patterns and repo rules

The plan has no dynamic imports, no new `Map` or `Set`, no `interface`, and no symlink handling. "Escape", "raw copy" and "reference" are used as the issue and the code use them. When building:

- The prototype's replacer nests one ternary in another. Finding 2 removes that code.
- Moving `serialize` into `toJSON` would write the tag name `"FunctionRef"` in two files. Finding 2 avoids that as well.
- Use one name for each of the three copies in the plan, the code and the docs. The prototype and the plan use different ones.

## Checked and correct

- Both record shapes still revive on main, through a fork, a pause and a bound argument.
- The three-field marker record fails on main because `serialize` reads `params` and `paramSchemas` (`functionRefReviver.ts:39`, `47`).
- Escaping inside `nativeTypeReplacer` would be wrong, for the reason the plan gives.
- `initStaticsForResume` needs its own `reviveNative`. On main it works only because `.clone()` revives.
- The escape works with redacted records, because the redaction tag is written around the escaped record. I checked this by reading `taggedReviver.ts`.
- `toolRefs` and `lentFunctions`, with `_callerToolFor`, are the only readers of the brand.
- One PR based on main is the right size.
