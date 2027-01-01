# Global secrets

`secret KEY = env("API_KEY") with approve` declares a global whose value is never written to a checkpoint. The guide page is `docs/site/guide/secrets.md`. This doc covers how it is built, and the rules that keep it safe.

## The problem

A paused program is saved whole. An API key in a variable, a header record, or an argument of a paused `fetch` is saved with it, as plain text. Log redaction does not help: it changes what the logs show, not what the checkpoint holds.

## The idea

A secret is tied to a declaration, not to the stack. The declaration is a call: a function and its arguments. The checkpoint saves the arguments and leaves the value out. A resume makes the call again.

```ts
let config = { name: "ACCOUNT_A_KEY" }
secret KEY = env(config.name) with approve

node main() {
  config.name = "ACCOUNT_B_KEY"
  const headers = { Authorization: KEY }
  return send(headers)          // pauses here
}
```

```text
first run   evaluate config.name  ->  "ACCOUNT_A_KEY"     saved
            call env("ACCOUNT_A_KEY")                      KEY = the key, marked

checkpoint  KEY                    ->  null, with the mark
            headers.Authorization  ->  null, with the mark
            saved arguments        ->  ["ACCOUNT_A_KEY"]

resume      call env("ACCOUNT_A_KEY") again                config.name is not read
            KEY and headers.Authorization get the new value
```

## The mark

Copies are followed with the tags of `std::tag` (`shadow-metadata.md`). A location that holds a secret has one extra entry in its tags, under the reserved key `__secret`, naming the declaration:

```ts
{ __secret: { module: "providers/droplets.agency", name: "KEY" } }
```

Every copy a tag follows carries the mark too: assignment, record fields, arguments, returns, `goto`, fork branches. Nothing new was built for that.

The functions of `std::tag` hide the mark. `getTags` does not show it, `removeAllTags` leaves it, and `tag(x, "__secret", ...)` is an error (`lib/stdlib/tag.ts`).

## Writing a checkpoint

`Checkpoint.fromStateStack` writes the stack and the globals inside `withSecretsHidden`. While it is set, the four places that write values beside their tags write null for a marked location (`withoutSecrets` in `lib/runtime/state/shadowMetadata.ts`):

| Where | What is written |
|---|---|
| a frame's `args` and `locals` | `State.toJSON` |
| a module's globals, root or branch | `GlobalStore.tagged` |
| the fields of a record | `TaggedReviver.serialize` |
| a finished branch's result | `State.toJSON` |

The mark stays in the saved tags. That is the whole record of where a secret was.

A copy made for a fork branch goes through the same writers with hiding off, so a branch's copy of the globals keeps its values.

## Reading a checkpoint

`RuntimeContext.restoreState(checkpoint, secrets)` reads the checkpoint inside `withSecretsFilled(secrets)`. Wherever saved tags are put back (`restoreFieldTags`), a marked location gets the value of its declaration. A mark with no value throws.

`restoreState` refuses a checkpoint that holds a secret when it is given no values. So no path can run a program with null where a secret was.

Code that only reads a checkpoint, such as the debugger or the logs viewer, is not a restore. It sees null and the mark.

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

Each compiled file that declares a secret has a `__restoreSecrets` function and registers it (`__registerSecretsRestore`). Step 4 runs every registered one. A declaration the checkpoint has no record of, or recorded as null, is skipped.

The values are kept on the copy of the globals, handed to step 5, and dropped. They are never saved.

A secret that was a string must be a string again. `env` turns a rejected read, an unanswered read and an unset variable into null alike, so the error cannot say which happened.

### `restore(cp)` inside a run

The run already holds its secrets, so nothing is read again. `applyRestoreSignal` fills from the current globals.

That is right only for a checkpoint this run made. `restoreFor` in `lib/runtime/checkpoint.ts` accepts a checkpoint that holds a secret when one of these is true, and refuses it before it counts the restore or deletes anything:

- the run's own list (`ctx.checkpoints`) holds it, with the same contents
- it has a valid signature, and its `traceId` is this run's

A `traceId` with no signature proves nothing, because the caller wrote it.

## The generated code

For `secret KEY = env(config.name) with approve`:

```ts
const __secret_KEY = async (__run, __inputs) =>
  await __call(__run, env, { type: "positional", args: __inputs.args });

// in the file's top-level code, inside the handler
await __declareSecret(__run, moduleId, "KEY", __secret_KEY,
  async (__run) => ({ args: [__run.globals.get(moduleId, "config").name] }));

// in __restoreSecrets, inside the same handler
await __restoreSecret(__run, moduleId, "KEY", __secret_KEY);
```

`secretEmitter.ts` takes the generated call and moves its argument expressions into the function the first run evaluates. Both the first run and a resume make the call with the saved copy, so they cannot differ.

`declareSecret` and `restoreSecret` are in `lib/runtime/secrets.ts`. The saved arguments are in the global store under `__internal.__secrets`, by file and then by name.

The parser makes the declaration an `Assignment` with `secret: true`, `const`, and the type `string | null`. So the existing checks apply with no new code: the type checker refuses a function that returns a number, a reassignment is an error, and a secret whose function reads a global declared later is refused by the existing order check.

## The saved arguments

`jsonSnapshot` copies the arguments and refuses anything that is not plain JSON: a function, a Date, `NaN`, a list with a hole, a computed field, an object that contains itself. It never calls `toJSON`. Errors name the path, not the value.

A secret cannot be one of the arguments, since they are saved as plain text. The compiler refuses `secret B = f(A)`, and `jsonSnapshot` refuses a record with a marked field.

## A function that reads another secret

```ts
secret FIRST = readFirst() with approve
secret SECOND = readSecond() with approve     // readSecond's body reads FIRST
```

During step 4 the globals hold null where each secret was. A read of a global goes through `GlobalStore.get`, which during this pass (`beginRepeatPass`) fills a location whose secret has been read again, and throws for one that has not. So a function never sees null where the first run saw a secret.

The pass runs in declaration order. A function that reads a later secret is already a compile error.

## Lists

A list's methods are JavaScript, and they move values without their tags. A secret in a list could lose its mark and be saved as plain text. So a list cannot hold one:

- `setTagsAt` throws `SecretInListError` when the container is a list. That covers `[KEY]`, `items[0] = KEY`, a spread into a list, and a fork branch that returns a secret.
- `callMethodForOutcome` throws for `items.push(KEY)`.
- A record can be put in a list first and given a secret afterwards, through another name. Only the checkpoint can see that. The writer refuses a record with a marked field when it is inside a list, and the interrupt that wanted the checkpoint gets a failure.

`.partial(key: KEY)` is refused for the same reason: a bound value is saved with the function.

## The logs

A secret's text is added to a list the global store keeps in memory (`hideSecretInLogs`). The statelog scrubs it like a redacted value, inside longer strings too. The list is never saved. A restore builds it again from the values it fills in (`GlobalStore.fromJSON`).

`redact(KEY)` does not add the text to the saved redaction list. That list is in the checkpoint as plain text.

## What is not protected

- **Computed values.** `"Bearer ${KEY}"` is a new string with no mark, and is saved. Build the whole value inside the secret's function.
- **TypeScript code.** An imported function gets the real value.
- **Interrupt data the program writes.** `interrupt app::send("Send?", { key: KEY })` shows the key to whoever answers.
- **`print`.**

## Limits

- **Every secret is read at the start of every run and on every resume**, used or not. Top-level code cannot pause, so no person approves that read: a handler or a policy must.
- **Two programs in one process.** The registries of top-level code are per process, not per program (`lib/runtime/crossModuleInitRegistry.ts`). A run of one program runs the other's top-level code, and so reads its secrets. Fixing this means changing module initialization, and the owner chose not to (January 1, 2027). `agency serve` loads one program per process.
- **No `static secret`, and no exported secret.** Both are parse errors.
- **A checkpoint edit cannot set a secret**, and cannot touch `__internal`.
- **An edited checkpoint can add a mark to any location**, and a resume would put the secret there. This is the same trust as every other field of a checkpoint: sign checkpoints that leave the host (`checkpoint-integrity.md`).

## Format

`CHECKPOINT_FORMAT` is 5. The files that declare a secret the run holds are added to the checkpoint's code fingerprints, so a resume refuses when the declaration's file has changed.

## Files

- `lib/runtime/secrets.ts`: `declareSecret`, `restoreSecret`, `jsonSnapshot`.
- `lib/runtime/state/shadowMetadata.ts`: the mark, `withSecretsHidden`, `withSecretsFilled`.
- `lib/runtime/state/globalStore.ts`: the saved arguments, the log list, the repeat pass.
- `lib/runtime/resumeSetup.ts`: `readSecretsAgain`.
- `lib/runtime/checkpoint.ts`: the rule for `restore(cp)`.
- `lib/backends/typescriptBuilder/secretEmitter.ts`: the generated code.
- `lib/parsers/parsers.ts`: `secretDeclarationParser`.
- `tests/agency/secrets/`, `tests/agency-js/global-secret-resume/`: the tests. The second resumes in a new process with a different key.
