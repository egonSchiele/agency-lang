# Global secrets

`secret KEY = env("API_KEY") with approve` declares a global whose value is never written to a checkpoint. The guide page is `docs/site/guide/secrets.md`. This doc covers how it is built, the rules that keep it safe, and what it does not do.

**Status, January 1, 2027: not merged.** This is PR #1790, stacked on the tags PR #1789. The owner paused the work. The PR description says what is finished and what is not.

## The problem

A paused program is saved whole. An API key in a variable, a header record, or an argument of a paused `fetch` is saved with it, as plain text. Log redaction does not help: it changes what the logs show, not what the checkpoint holds.

## Goals

1. **A value equal to a secret is never in a checkpoint as text.** Not in a global, a local, an argument, a record field, a list, a branch's result, or a message.
2. **A resumed program holds the secret again in every place it did**, with the value the secret has now.
3. **The read on resume is checked by the same handlers as the first read.** No handler is skipped, and the answer to the paused question is not used up.
4. **A failure leaves nothing half done.** A resume that cannot read a secret restores nothing, so the same checkpoint can be resumed again.

Goal 1 is about whole values. A string that only contains a secret is saved as it is. That is the owner's decision, and "What is not protected" lists what follows from it.

## The idea

A secret is tied to a declaration, and a declaration is a call: a function and its arguments. The checkpoint saves the arguments. Wherever the secret's value would be, it saves a reference to the declaration. A resume makes the call again and puts the new value where each reference is.

```ts
let config = { name: "ACCOUNT_A_KEY" }
secret KEY = env(config.name) with approve      // "sk-live-123"

node main() {
  config.name = "ACCOUNT_B_KEY"
  const headers = { Authorization: KEY }
  const label = "key is ${KEY}"
  return send(headers)          // pauses here
}
```

```text
first run   evaluate config.name  ->  "ACCOUNT_A_KEY"     saved
            call env("ACCOUNT_A_KEY")                      KEY = "sk-live-123"

checkpoint  KEY                    ->  a reference to main.agency's KEY
            headers.Authorization  ->  a reference to main.agency's KEY
            label                  ->  "key is sk-live-123"        (a longer string)
            saved arguments        ->  ["ACCOUNT_A_KEY"]

resume      call env("ACCOUNT_A_KEY") again                config.name is not read
            KEY and headers.Authorization get the new value
```

## Secrets are found by value

The runtime does not follow a secret from variable to variable. It keeps one list of the secrets the run holds, in memory, and compares saved strings with it.

```ts
// GlobalStore.heldSecrets()
[{ module: "main.agency", name: "KEY", value: "sk-live-123" }]
```

The list is never saved. Two things read it: the log scrubber, and the pass that writes references.

An earlier version followed copies with a mark in the tags of `std::tag`. It was replaced because the mark could be lost: a list method, a string method that returned the same text, and a value back from TypeScript all gave a copy with no mark. That version then needed a search of the checkpoint to catch what the marks missed, and refused to pause a program when the search found something. Matching by value needs neither. Its costs are in "What is not protected".

## Writing a checkpoint

`Checkpoint.fromStateStack` builds the whole checkpoint first. Then, when the run holds a secret, one pass goes over all of it (`withSecretReferences` in `lib/runtime/state/secretReferences.ts`). A string that is exactly equal to a held secret's value is replaced:

```json
{ "headers": { "Authorization": { "__nativeType": "Secret", "module": "main.agency", "name": "KEY" } },
  "label": "key is sk-live-123" }
```

- **It covers every part**, because it runs over the finished checkpoint: locals, arguments, globals, tags, messages, a finished branch's result, a paused branch's frames and interrupt data, drafts, held connections. No part is listed by hand, so a field added to the checkpoint later is covered with no change.
- **It covers every checkpoint**: a pause, `checkpoint()`, a trace step, a debugger stop. They all go through `fromStateStack`.
- **It never looks inside a string**, and never changes a field name.
- **It does not write to what it is given.** A list or a record with a secret in it is copied, and the rest is shared. A checkpoint can hold parts of an older checkpoint, such as a paused branch's saved stack, and those stay as they were.
- **It runs only when the run holds a secret.** Other programs pay nothing.
- **Two secrets with the same value**: the reference names the one declared first.

One part is kept as it is: the record of each secret's arguments (`globals.store.__internal.__secrets`). A resume reads the secrets with that record, before any reference has a value, so it cannot itself hold a reference. This matters for a secret whose value is equal to one of its own arguments, such as `secret KEY = identity("abc")`.

## A reference cannot be forged from inside the program

The pass that puts values back replaces every record shaped exactly like a reference. So nothing a program or a model writes may be stored in that shape. It is not: every program value goes through `toTaggedJSON` on its way into a checkpoint, and a record with a `__nativeType` key is escaped there (`PlainRecordReviver`):

```json
{ "__nativeType": "PlainRecord", "entries": [["__nativeType", "Secret"], ["module", "main.agency"], ["name", "KEY"]] }
```

A model that writes `{"__nativeType":"Secret","module":"main.agency","name":"KEY"}` as a tool call's arguments gets that record back after a resume, and not the key. `secretReferences.test.ts` has this case.

Someone who can edit a checkpoint can write a real reference anywhere. That is the same trust as every other field of a checkpoint: sign checkpoints that leave the host (`checkpoint-integrity.md`).

## Reading a checkpoint

`RuntimeContext.restoreState(checkpoint, secrets)` puts the values back in a copy of the checkpoint (`Checkpoint.withSecretValues`) and then restores that copy. The values are in place before any part is read.

- A checkpoint whose records name a secret is refused when `secrets` has no value for it. So no path runs a program with a reference where a secret was.
- A reference with no value throws (`SecretReferenceError`).
- Code that only reads a checkpoint, such as the debugger or the logs viewer, is not a restore. It sees the reference.

## Where the values come from

### A resume from outside

`restoreForResume` in `lib/runtime/resumeSetup.ts`:

```text
1. check the checkpoint, apply edits, check the code is unchanged
2. install the run's policy
3. run static initializers          on a copy of the saved globals
4. call each secret's function      same place, same copy (readSecretsAgain)
5. restore the checkpoint           with the values from step 4
6. run the program
```

Step 4 runs before the checkpoint is restored. The stack is empty, so the call pushes its own frames. The run's policy and the declaration's own `with` handler are in place, so the read is checked by the same handlers as on the first run. The answer to the paused question is not loaded yet, so the read cannot use it up, and a failure leaves nothing half restored.

Each compiled file that declares a secret has a `__restoreSecrets` function and registers it (`__registerSecretsRestore`). Step 4 runs them in the order the first run declared their secrets, which is the order of the checkpoint's secret records (`GlobalStore.modulesWithSecrets`). A declaration the checkpoint has no record of, or recorded as null, is skipped.

The values are handed to step 5 and dropped. They are never saved.

A secret that was a string must be a string again. `env` turns a rejected read, an unanswered read and an unset variable into null alike, so the error cannot say which happened.

### The copy of the globals in steps 3 and 4

```ts
secret FIRST = readFirst() with approve
secret SECOND = readSecond() with approve     // readSecond's body reads FIRST
```

The copy is built from the checkpoint as saved, so it has a reference where each secret's value was. It is its own class, `ResumeGlobalStore` (in `lib/runtime/state/globalStore.ts`). Its `get` gives the new value of a secret that has been read again, and throws for one that has not. So `readSecond` never sees a reference where the first run saw the key. Its `clone` gives another `ResumeGlobalStore` that shares the record of what has been read.

The run's ordinary store has no such check. It never holds a reference.

### `restore(cp)` inside a run

The run already holds its secrets, so nothing is read again. `applyRestoreSignal` passes `globals.secretValues()`.

That is right only for a checkpoint this run made. `restoreFor` in `lib/runtime/checkpoint.ts` accepts a checkpoint that holds a secret when one of these is true, and refuses it before it counts the restore or deletes anything:

- the run's own list (`ctx.checkpoints`) holds it, with the same contents
- it has a valid signature, and its `traceId` is this run's

A `traceId` with no signature proves nothing, because the caller wrote it.

## The generated code

For `secret KEY = env(config.name) with approve`:

```ts
// in the file's top-level code, inside the handler
await __declareSecret(__run, moduleId, "KEY", env,
  async (__run) => ({ type: "positional", args: [__run.globals.get(moduleId, "config").name] }));

// in __restoreSecrets, inside the same handler
await __restoreSecret(__run, moduleId, "KEY", env);
```

The compiler hands the runtime two things: the function, and a way to evaluate the call's arguments record (`secretCallInGlobalInit` in `typescriptBuilder.ts`, `secretEmitter.ts`). `declareSecret` evaluates the record once, saves a copy, and makes the call with the copy. `restoreSecret` makes the call with the saved copy. So the first run and a resume cannot differ, and a resume never evaluates `config.name` again.

`declareSecret` and `restoreSecret` are in `lib/runtime/secrets.ts`. The saved records are in the global store under `__internal.__secrets`, by file and then by name:

```json
{ "main.agency": { "KEY": { "present": true, "descriptor": { "type": "positional", "args": ["ACCOUNT_A_KEY"] } } } }
```

The arguments record of a secret's call carries no tags. A tag on an argument would not be saved with it.

## The parser and the checks

The parser makes the declaration an `Assignment` with `secret: true`, `const`, and the type `string | null` (`secretDeclarationParser` in `lib/parsers/parsers.ts`). So the existing checks apply with no new code: the type checker refuses a function that returns a number, a reassignment is an error, and a secret whose function reads a global declared later is refused by the existing order check.

The parser refuses a type annotation, a block or spread in the call, `static secret`, `export secret`, and a declaration inside a node or function.

Two checks are in the type checker (`lib/typeChecker/secretChecks.ts`). The type checker is opt-in, so a default compile does not run them, and each has something behind it:

| Check | Diagnostic | With the type checker off |
|---|---|---|
| the value is a call | AG2027 | the compiler throws the same message |
| no argument names a secret declared above | AG2028 | `declareSecret` refuses an argument equal to a held secret's value, when the declaration runs |

## The saved arguments

`jsonSnapshot` copies the arguments record and refuses anything that is not plain JSON: a function, a Date, `NaN`, a list with a hole, a computed field, an object that contains itself. It never calls `toJSON`. Errors name the path, not the value.

## The logs

The statelog scrubs each held secret's value like a redacted value, inside longer strings too. `redact(KEY)` does not add the value to the saved redaction list (`__redactions`): that list is in the checkpoint as plain text.

A store built from a checkpoint holds each secret whose own global has its value (`GlobalStore.load`). That is how a restored run and a fork branch's copy of the globals get their list.

## What is not protected

Each of these is a known cost of matching whole values. The owner accepted them on January 1, 2027.

- **A string that contains the secret is saved as text, with no error.** `"Bearer ${KEY}"`, a prompt with the key in it, and a record a tool returned to a model (saved as JSON text in the conversation) are all saved as they are.
- **A changed copy is saved.** `KEY.toUpperCase()`, a base64 encoding, half the key.
- **A value equal to a secret by chance becomes the secret.** It is saved as a reference. If the secret changes between pause and resume, that value changes with it. The same is true of a string the runtime wrote: if a secret were `"main"`, a node named `main` would be saved as a reference, and a resume after the secret changed would fail. A real key is long and random.
- **A field name is never replaced**, only values. `{ [KEY]: 1 }` saves the key.
- **TypeScript code.** An imported function gets the real value and can keep it anywhere.
- **Interrupt data the program writes.** `interrupt app::send("Send?", { key: KEY })` shows the key to whoever answers. Inside the checkpoint the data is a reference. Beside the checkpoint, where it travels to the person, it is text.
- **`print`.**

## Limits

- **Every secret is read at the start of every run and on every resume**, used or not. Top-level code cannot pause, so no person approves that read: a handler or a policy must.
- **Two programs in one process.** The registries of top-level code are per process, not per program (`lib/runtime/crossModuleInitRegistry.ts`). A run of one program runs the other's top-level code, and so reads its secrets. Fixing this means changing module initialization, and the owner chose not to (January 1, 2027). `agency serve` loads one program per process.
- **No `static secret`, and no exported secret.** Both are parse errors.
- **A checkpoint edit cannot set a secret's own global**, and cannot touch `__internal` (`checkpointPatch/lower.ts`). An override in `restore(cp, { globals })` is refused the same way. A global that only holds a copy can be set.
- **An edited checkpoint picks what a resume reads.** The saved arguments are in the checkpoint, and a resume calls the function with them before any program code runs. Changing `"ACCOUNT_A_KEY"` to `"ACCOUNT_B_KEY"` makes the resume read the other credential. The run's policy still sees the read, but a declaration written `with approve` approves any name. The answers are a signed checkpoint and a policy that pins the names.
- **A secret's function cannot fork.** A fork in top-level code fails today ("Message threads are not available in this scope"), with or without a secret. `ResumeGlobalStore.clone` is there for the day it can, and has a unit test only.
- **The read order across files has a unit test only.** A file that reads another file's secret imports it, so the two always load in the same order, and no Agency program could be written that loads them the other way round.

## Rules that must stay true

Check each of these when changing this code.

1. **The pass is the last thing before the checkpoint exists**, over all of it. `fromStateStack` builds the arguments, runs `withSecretReferences`, then constructs and signs. Do not add a way to build a `Checkpoint` from live state that skips it.
2. **Every program value goes into a checkpoint through `toTaggedJSON`.** That is what escapes a record shaped like a reference. A new field that stores a program's record as it is lets a program forge a reference and read a secret's value after a resume.
3. **A checkpoint that holds a secret is never restored without values.** `restoreState` throws first. Do not add a path that restores and fills later.
4. **The values are put back before any part is read.** `restoreState` restores the copy `withSecretValues` gives, never the checkpoint it was handed.
5. **The repeat call runs before the restore, with the handlers in place.** The order in `restoreForResume` is policy, statics, secrets, restore. Moving the call after the restore would let it use up the answer to the paused question. Moving it before the policy is installed would skip a handler, which is a critical failure in this codebase.
6. **A resume reads with the saved arguments, never with arguments evaluated again.**
7. **A secret's value is never written to anything saved.** Not the saved redaction list, not an error message, not a log line. The held list is memory-only. An error names the secret and the place.
8. **The record of the secrets' arguments is saved as it is.** It is the one part the pass keeps, and a resume depends on reading it before any reference has a value.

## Changing this code

- **Adding a field to the checkpoint.** Nothing to do for the pass. Check rule 2.
- **Adding a way to restore a checkpoint.** It must reach `restoreState` with values. From outside a run, get them from `readSecretsAgain`. Inside a run, check the checkpoint with `assertSecretsAreThisRuns` and use `globals.secretValues()`.
- **Changing what a declaration accepts.** The parser refusals are in `secretDeclarationParser`, the checks in `secretChecks.ts`. Anything the call is given is saved, so a new kind of argument must survive `jsonSnapshot`.
- **Adding `static secret`.** Not built. A static is not in a checkpoint and runs again in a new process, so it needs no saved arguments. It would need its value in the held list, so that copies of it are saved as references.

## Format

`CHECKPOINT_FORMAT` is 5. The files that declare a secret the run holds are added to the checkpoint's code fingerprints, so a resume refuses when the declaration's file has changed.

## Files

- `lib/runtime/state/secretReferences.ts`: the two passes, and the shape of a reference.
- `lib/runtime/secrets.ts`: `declareSecret`, `restoreSecret`, `jsonSnapshot`.
- `lib/runtime/state/globalStore.ts`: the held list, the saved records, `ResumeGlobalStore`.
- `lib/runtime/state/checkpointStore.ts`: where the pass runs, `Checkpoint.withSecretValues`.
- `lib/runtime/state/context.ts`: `restoreState`.
- `lib/runtime/resumeSetup.ts`: `readSecretsAgain`.
- `lib/runtime/checkpoint.ts`: the rule for `restore(cp)`.
- `lib/backends/typescriptBuilder/secretEmitter.ts`: the generated code.
- `lib/parsers/parsers.ts`: `secretDeclarationParser`.
- `lib/typeChecker/secretChecks.ts`: AG2027 and AG2028.
- `tests/agency/secrets/`, `tests/agency-js/global-secret-resume/`: the tests. The second resumes in a new process with a different key, with the secret in every kind of place a checkpoint keeps a value in.
