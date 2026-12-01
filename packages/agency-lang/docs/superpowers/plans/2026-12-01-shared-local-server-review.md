# Review: one local server for several apps

Reviewed 2026-12-01, against the spec
(`docs/superpowers/specs/2026-12-01-shared-local-server-design.md`) and
the code on this branch. Line numbers are from this worktree.

## Summary

The plan follows the spec, the task order is right, and the three PRs
split where the spec says they should. Most tasks name real functions and
real files.

Five problems should be fixed in the plan before anyone builds:

1. The load route's conflict rule refuses the most common load.
2. The unload route's busy check misses requests that are waiting in the
   pool's queue, so unload can end another app's request.
3. A request that arrives while a new model is being added can be refused,
   or can start a second load.
4. Task 3 hand-edits generated stdlib docs, and the grep it gives for old
   flags in messages finds about half of them.
5. The `llama-server` wrapper only reacts to its standard input closing.
   The pool stops a model with a signal, so stopping a GGUF model can
   leave `llama-server` running and holding its memory.

Ten smaller points follow.

## Problems to fix before building

### 1. The conflict rule gives a 409 for a plain load (Task 6)

The plan says: keep the entry each model was served with, and a load whose
entry differs from it (ignoring `model` spelling and `lazy`) is a
`conflict`.

Suppose the config file has:

```json
{ "model": "qwen3-coder-30b-a3b-mlx", "reasoningBudget": 8000 }
```

An app that wants that model loaded sends:

```json
{ "model": "qwen3-coder-30b-a3b-mlx" }
```

The two entries differ (one has `reasoningBudget`, the other doesn't), so
the app gets a 409. The same happens to `server.load("qwen3-coder-30b-a3b-mlx")`
through the handle, and to a model served with `"kind": "chat"` written
out when the load leaves `kind` off. The spec's step 2 says a model that is
served already is loaded and "a model that is ready answers at once", so
this rule breaks the spec's own main case.

Fix: compare only the fields the load entry sets. A field the load leaves
out matches whatever the model is served with. For `kind`, `backend` and
`vlm`, compare against what the model was served as (the planned kind and
runtime), because the served entry may have left them out and let the
files decide. This last part compares against the plan, which the spec
says not to do, so it needs the owner's word. Add tests:
`a load naming only the model succeeds for a model served with a reasoning budget`,
and `kind: "chat" in the load matches a chat model whose entry left kind out`.

### 2. Unload can end a request that is waiting for a load (Task 7)

Task 7's busy check is: `requestsInProgress > 0`, or the model is in the
loader's loads in progress, or its state is `loading`.

The pool runs every load and unload on one queue, one at a time
(`lib/cli/modelPool.ts:455-457`). `requestsInProgress` only counts a
request after `acquire` hands it the model (`hold`, `modelPool.ts:215`).
So here is a sequence the check misses:

1. App A loads a 20 GB model X. The queue is busy for a minute.
2. App B sends a chat request for lazy model Y, which is stopped. `acquire`
   puts Y's load on the queue behind X (`modelPool.ts:480`). Y's state is
   still `stopped`, its `requestsInProgress` is 0, and the loader has no
   load in progress for Y.
3. App C sends `POST /v1/agency/unload {"model": "Y"}`. The check passes.
   `pool.unload` adds Y to `stopRequested` (`modelPool.ts:508`).
4. Y's queued load runs, sees `stopRequested`, and fails with "was
   unloaded before it started" (`modelPool.ts:393-396`). App B's request
   fails.

That breaks the spec's anti-goal: no new route may end a request the
caller didn't make. The spec accepted a race only "between the busy check
and the stop", which is a few microseconds. This window lasts as long as
another model's load.

Fix: the front door already counts every request from the moment it
arrives, waiting ones included: `inProgress[plan.model].push(entry)`
happens before `pool.acquire` (`lib/cli/mlxServer.ts:521-528`). Make the
busy check `inProgress[model].length > 0`, or the model is loading. Add
the test: `unload answers 409 while a request waits in the queue behind another model's load`.

### 3. A request during an add can be refused or start a second load (Tasks 5 and 6)

The plan adds a model with `pool.add`, which puts a record in state
`stopped`, and then calls `pool.load`, which queues the load. Between the
two, the front door already lists the model (it reads `pool.models()` on
every request). Two things go wrong in that window:

- A model added through the handle with no `lazy` is pinned. `acquire`
  refuses a pinned model that is stopped, at once, with "was unloaded.
  Load it again with server.load(...)" (`modelPool.ts:497-499`). A request
  that arrives a moment after the add gets that 503 and a wrong message.
  When another model's load holds the queue, that moment is minutes long.
- A lazy model's request queues its own load behind the add's load. If the
  first load fails, the loader calls `pool.remove`, but the request's
  queued load may run first and start the model again from `failed`. That
  is the bug the spec describes ("a second one would start again from
  'failed' on a record the first had removed"). The plan's
  `Record<string, Promise<string>>` of loads in progress fixes it for a
  second load. Requests don't go through the loader, so it doesn't fix it
  for them.

Fix: make `pool.add(plan)` put the record straight into state `loading`,
with its `loaded` promise, and queue the load in the same call. `acquire`
already waits on `loaded` for a loading model (`modelPool.ts:488-494`), so
requests wait for the add without new code. A second load sees `loading`
and waits too, so the loader may not need its own map of loads in
progress. Removing a model after a failed first load should also happen on
the queue, inside the same job, before any queued job can see the record.
`loadRecord` should check that its record is still in `state.records`
before it spawns. Add the test: `a request that arrives during an add waits for the load`,
for both a lazy and a pinned model.

### 4. Generated docs, and the messages that print old flags (Tasks 2 and 3)

Task 3 lists `docs/site/stdlib/image.md`, `docs/site/stdlib/vision.md` and
`docs/site/stdlib/agency/local.md` to modify. These pages are generated
from the doc comments in `stdlib/image.agency`, `stdlib/vision.agency` and
`stdlib/agency/local.agency` (the package `CLAUDE.md`, "Documentation").
Edit the `.agency` files and regenerate with `make`. Of the three, only
`image.agency` uses a removed flag today (lines 12 and 141). The other two
say `agency local serve <model>`, which still works, so they may need no
change.

Task 2 says to find the messages with
`grep -rn "agency local serve --" lib --include=*.ts`. That finds 11 lines.
These also print a removed flag and the grep misses them:

- `lib/cli/localServe.ts`: `FLAG_FOR_KIND` and `serveCommand` (903-920,
  used by `assertKind` and `unknownKindMessage`), `SERVE_FOR_PATH` and
  `notServedMessage` (460-484), the `--vlm` message in `planUndrafted`
  (1076), and both `--draft` messages in `withDraft` (1097-1101).
- `lib/cli/localFlag.ts:33` and `:41`.
- `lib/local/calls.ts:163`.
- `lib/stdlib/image.ts:288`, `lib/stdlib/speech.ts:626`, `:631` and
  `:744`, `lib/stdlib/mlxImage.ts:263`, `lib/stdlib/localModels.ts:1502`,
  `lib/runtime/memory/manager.ts:532`.
- The catalog description at `lib/stdlib/modelCatalog.ts:682` ("pass it to
  agency local serve --draft").

Replace the grep with one that looks for each removed flag name after
`local serve`, plus `FLAG_FOR_KIND`, `SERVE_FOR_PATH` and `serveCommand(`,
across `lib/` and `stdlib/`.

### 5. Stopping a GGUF model through the wrapper (Task 8)

The plan's wrapper runs `llama-server` and kills it when the wrapper's own
standard input closes. That covers the Agency process dying. The pool also
stops models on purpose, and it does that by signalling the process it
spawned, which is now the wrapper:

- `unload`, `cancel`'s restart, `makeRoom` and `stopAll` all call
  `child.kill()`, which sends SIGTERM (`modelPool.ts:257`).
- `stopAll` sends SIGKILL to a process still running after 5 seconds
  (`modelPool.ts:302`).

Node's default action on SIGTERM is to exit. The wrapper exits and
`llama-server`, its child, keeps running. The pool sees the wrapper's exit,
counts the memory as free, and `makeRoom` may load another model into
memory that `llama-server` still holds.

Fix: the wrapper catches SIGTERM and SIGINT, sends the same signal to
`llama-server`, and exits only after `llama-server` exits, with its code.
Add the test: `SIGTERM to the wrapper stops llama-server before the wrapper exits`.
SIGKILL can't be caught. Start `llama-server` in its own process group and
have the wrapper's exit path (and the SIGKILL case, from the pool's side)
kill the group, or write down in the dev doc that a SIGKILL after the
5-second grace leaves `llama-server` running.

## Smaller points

### 6. Keep one Python check at startup (Task 8)

Task 8 replaces `ChatRuntimeSpec.modules` with
`check: (deps) => string | null`. Today, startup gathers the modules of
every planned model, checks Python once, and prints one message that names
every missing package (`localServe.ts:1303-1310`). A check per runtime
would print one message per model, or stop at the first. Keep `modules`,
set it to `[]` for the `llama-server` runtime, and look for `llama-server`
separately when any planned model uses that runtime. `checkPython` with no
modules returns `"ok"` without running Python (`localServe.ts:648-656`), so
a server with only GGUF models needs no Python, which is what the spec
wants.

### 7. How the readiness probe learns the runtime (Task 8)

`readinessRequest` picks the probe from the kind (`localServe.ts:557`).
`ModelPlan` has a kind and no runtime (`modelPool.ts:27-36`), and
`waitReady` gets only the plan. A GGUF chat model needs `GET /health` and a
retry on 503, while an mlx_lm chat model needs the one-token completion.
The plan says what to do and not how the runtime reaches
`waitUntilLoaded`. Put the probe on `ChatRuntimeSpec` (as `rules` and
`stopsOnClose` are) and carry it on `ModelPlan`.

### 8. Where the 8080 default lives (Tasks 1 and 3)

The spec's table gives `port` a default of 8080. Today 8080 is the
commander default (`scripts/agency.ts:2500`), and `serve()` listens on any
free port (`settings.port ?? 0`, `localServe.ts:1375`). If the schema gets
`.default(8080)`, every app that calls `serve({ models: [...] })` without a
port asks for 8080, and the second one fails. Task 1's type has
`port?: number`, which suggests no default in the schema. Say so in Task 1,
and have `localServe` apply 8080 for the command line.

### 9. `serve()` loses its `python` option (Task 3)

`ServeOptions` has `python` today (`lib/local/serve.ts:39`). Task 3's new
signature takes `{ log }` only. The spec's reason for removing `python`
is about the serve file: a machine setting doesn't belong in it. An app
that calls `serve()` and has no `agency.json` is left with
`AGENCY_MLX_PYTHON`. I'd keep `python` beside `log` in `serve()`'s
options. If it goes, the changelog should say so.

### 10. `ServeConfig | unknown` is `unknown` (Task 3)

TypeScript reduces `ServeConfig | unknown` to `unknown`, so a TypeScript
caller of `serve()` gets no checking at all. Type the parameter as
`z.input<typeof ServeConfigSchema>`, which allows a bare string in
`models`, and parse it at run time as planned. Task 3 should also name
`serveWithDeps` (`lib/local/serve.ts:91`), which the tests call
(`localServe.test.ts:1758`, `:1775`) and which changes the same way.

### 11. `localSamplingFor` is in another file (Task 9)

Task 9 says to modify `localSamplingFor` in `lib/runtime/localDefaults.ts`.
It is in `lib/stdlib/modelCatalog.ts:1036`, and the matching is in
`servesAs` (`modelCatalog.ts:1047`). Fix the file list and the test file.

### 12. Served names for the other GGUF spellings (Task 8)

The rule is: an `hf:` URI is served as `org/repo:QUANT`, and a loose file
by its absolute path. Two spellings fall outside it:

- A file-form `hf:` URI. The catalog has one:
  `hf:prism-ml/Ternary-Bonsai-2.5-27B-GGUF/Ternary-Bonsai-2.5-27B-Q2_0.gguf`.
  Dropping `hf:` gives `prism-ml/Ternary-Bonsai-2.5-27B-GGUF/Ternary-Bonsai-2.5-27B-Q2_0.gguf`,
  which is a reasonable name. State it and test it.
- An `https:` URL. `backendOfTarget` calls it `llama-cpp`
  (`lib/stdlib/modelBackend.ts:192`). Refuse it, or serve the downloaded
  file by its path. Say which.

### 13. Read the field rules from `CHAT_RUNTIMES` (Task 2)

`checkEntryFields` refuses reply limits and `prefillStep` on anything but
an mlx_lm chat model, and `draft` on anything but a chat model that takes
one. `CHAT_RUNTIMES[runtime].flags` already lists which runtime takes which
of these (`localServe.ts:1505`, `:1516`), and `withDraft` already reads it
(`:1095`). Have `checkEntryFields` read the same table, so there is one
list. The `llama-server` runtime's `flags` is then `[]`, and GGUF entries
are refused these fields without a rule of their own.

### 14. Drop the `from` parameter of the loader (Task 6)

`createLoader` returns `(entry, from: "route" | "handle")`, and `from`
only decides whether to force `lazy`. The route can set
`{ ...checkLoadEntry(body), lazy: true }` before it calls the loader. The
loader then takes an entry and nothing else.

### 15. `servedNameOf` should not plan the model (Task 4)

Task 4 says `servedNameOf` resolves a name "the way `planTarget` does".
`planTarget` reads the disk and throws when the model isn't downloaded
(`servedModelLocation`, `localServe.ts:942-959`). A name lookup only needs
`_mlxServedName(_resolveModel(name))`, with a failure read as "not
served". Task 4 also puts `servedNameOf` in `lib/cli/mlxServer.ts`, while
its Files list names only `localServe.ts`. Pick one and list it.

### Also

- Deleting `joinLazyPairs` deletes the "named twice" check
  (`localServe.ts:1052`). Step 3 of Task 2 should say to replace it with a
  plain duplicate check after planning. The Review Focus 2 test would
  catch the loss, but the step should say it.
- `Planned.flagged` exists for `joinLazyPairs`. Once the entry's `kind`
  says the same thing, delete it.
- `pool.add` should refuse with `stopping` while the server shuts down, as
  `load` does (`modelPool.ts:531`).
- Every load and unload runs on the pool's one queue, so a load route call
  for a large model makes other apps' lazy loads, and any unload, wait for
  it. That is today's behaviour, and the load route makes it common. Say
  it in the dev doc and in `docs/site/cli/local.md`: an unload can take as
  long as a load in progress.
- Tasks 3, 7 and 10 each add a changelog entry. The owner's standing rule
  is not to edit `CHANGELOG.md` unless asked. The spec lists the changelog
  under "Docs to update", so confirm with the owner before writing to it.
- Global Constraints says `pnpm typecheck` in Task 3 and
  `pnpm exec prettier --check` before a push. Use `pnpm run typecheck` and
  `pnpm run fmt:ts` on the named files, from the worktree.

## What I checked and found right

- The front door's `served` and `inProgress` are fixed at startup
  (`mlxServer.ts:432-438`), as the spec says, and Task 5 changes both.
- `adminRefusal` already gives the local-host and content-type rules
  (`mlxServer.ts:311-328`), so the new routes get them by being admin rows.
- The guide example the spec cites is at
  `docs/site/guide/using-local-models.md:685-686`.
- `_registerLocalModel` downloads (`lib/stdlib/localModels.ts:1609-1616`),
  and `_listDownloadedModels` doesn't, so Task 8's instruction is right.
- `exitWithParent.test.ts` exists in `lib/cli/`, as Task 8 assumes.
- A caller hanging up mid-load (Review Focus 4) is safe as planned: the
  pool's load doesn't depend on the HTTP request.
