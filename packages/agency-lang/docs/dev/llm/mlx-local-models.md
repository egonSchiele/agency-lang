# MLX local models

How Agency runs MLX models. The GGUF path, which runs a model inside the
Agency process through llama.cpp, is in `local-models.md`. This page covers
the second backend, which runs a model in a server on a Mac. Image models
are a third backend, `diffusers`, served by the same command; see
`local-images.md`.

The user-facing shape:

```bash
agency local alias add coder /Volumes/models/hf/hub/models--mlx-community--Qwen3-Coder-Next-4bit/snapshots/7b93
agency local resolve coder            # mlx  /Volumes/models/...
agency run --local coder my.agency    # provider mlx, model = that directory
agency agent --local coder
```

The server is `mlx_lm.server`, a Python program from the `mlx-lm` package,
wrapped in a script of ours that adds structured output (see "Structured
output" below). `agency local serve` starts it (see "The serve command"
below). By hand, it is:

```bash
~/mlx-env/bin/python lib/cli/mlxChatServer.py --model /Volumes/models/hf/hub/models--mlx-community--Qwen3-Coder-Next-4bit/snapshots/7b93 --port 8080 --max-tokens 16384
```

The script takes `mlx_lm.server`'s own options. Plain `python -m
mlx_lm.server` works too, but then a typed `llm()` call gets prose back.

Agency reaches it through smoltalk's built-in `mlx` provider, which speaks
the OpenAI chat format to `http://127.0.0.1:8080/v1` by default, or to
`MLX_BASE_URL`. The spec for the whole feature is
`2026-09-07-mlx-local-models-spec.md` in the package root.

## Three backends

`Backend` in `lib/stdlib/modelBackend.ts` is
`"llama-cpp" | "mlx" | "diffusers"`. Every model Agency knows about has
exactly one. `backendOfTarget(target)` decides:

| Target | Backend |
|---|---|
| `hf:org/repo:Q4_K_M`, `https://…/x.gguf`, `x.gguf` | `llama-cpp` |
| `mlx:org/repo`, `mlx:org/repo@rev` | `mlx` |
| `diffusers:org/repo`, `diffusers:org/repo@rev` | `diffusers` |
| A directory with `model_index.json` at the top and a `.safetensors` file one level down (`isDiffusersDir`) | `diffusers` |
| A directory with `config.json` and a `.safetensors` file (`isModelDir`) | `mlx` |
| Anything else | throws "is not a model" |

`mlx` and `diffusers` are the two `ServedBackend`s. `agency local serve`
runs both, the same Hub downloader fetches both into a folder of their own
name under the models directory, and `parseServedUri` reads both URI
prefixes with the same repo-id rules.

The directory rule is what makes models downloaded by other tools usable.
Every model in Hugging Face's standard layout has a `config.json` and its
weights in `.safetensors` files. That is what `mlx_lm.server` loads. A GGUF
model is one file with that information inside it, so it never matches.

A Hugging Face cache snapshot, `hf/hub/models--org--repo/snapshots/<sha>/`,
holds no real files. Every entry is a symlink into `blobs/`, and
`nodeFiles.ts` drops symlinked entries. So `modelDirEntries` in
`lib/stdlib/modelBackend.ts` is the one place in the stdlib that follows
links: `readdirSync` plus `statSync`, reading names and sizes and nothing
else. `isModelDir` and the size sum in `_modelFilesOnDisk` both go through
it, so a snapshot alias works as is and reports its real size.
`modelBackend.ts` is on the `FS_IMPORTERS` allow-list in `eslint.config.js`
for this. Everything else, including `remove -f`, stays behind
`nodeFiles.ts` and refuses to follow a link.

`_resolveModel(value)` turns a name, alias, URI, or path into
`{ backend, target }`. `_resolveModelName` returns only the target and stays
for the callers that need a string.

## The `backend` field

Every entry in `CURATED_LOCAL_MODELS`, in `data/model-catalog.json`, and every
object-form alias in `agency.json` carries `backend`. It is required, and it
must agree with the URI. `readModelAliases` throws for a bad alias:

```
agency.json: alias "coder" has no "backend". Add "backend": "llama-cpp" or
"backend": "mlx" to the entry in /Users/me/project/agency.json.

agency.json: alias "coder" says backend "mlx" but its uri "hf:org/repo:Q4_K_M"
is a GGUF file. Change one of them in /Users/me/project/agency.json.
```

`CatalogModelSchema` refuses a remote catalog entry without the field or with
a disagreeing one, and the refresh skips it with a warning, the same way it
skips a bad URI. A test walks the built-in table, so those errors can only
come from a user's file or a remote catalog.

A string-form alias, `"my7b": "hf:…"`, has nowhere to put the field. Its
prefix is its backend.

## Hugging Face caches, and what `mlx:` names

Agency reads three shapes of downloaded model, all through
`_listDownloadedModels`, and each entry says which by its `layout`:

| layout | where | written by |
|---|---|---|
| `gguf` | `<modelsDir>/*.gguf` | `agency local download`, before GGUF models had folders |
| `agency` | `<modelsDir>/gguf/<name>/`, `<modelsDir>/mlx/<org>--<repo>/`, or `<modelsDir>/diffusers/<org>--<repo>/`, with `.agency-model.json` | `agency local download` |
| `hub` | `<modelsDir>/models--<org>--<repo>/snapshots/<sha>/`, and the same under `<modelsDir>/hub/` | anything that uses the Hub cache |

`hubSnapshotDir` in `lib/stdlib/modelBackend.ts` turns a cache folder into the
snapshot to load: `refs/main` if it names one, else a lone snapshot, else an
error listing them, because guessing a revision is worse than asking. A
`refs/main` that names a snapshot which is missing or incomplete is an error
too, for the same reason. The ref is read through `nodeFiles.ts`, not the raw
`fs` this file is allowed to use for names and sizes, so a ref that is a
symlink is refused instead of pointing Agency at a file outside the cache.
`_resolveModel` runs every value and every alias target through it, so a repo
folder and the snapshot inside it are the same model to every caller.

`mlx:<org>/<repo>` names a model by its repo id, not by a place. Callers that
need its files ask `_findDownloadedMlxModel`, which searches every layout, so
the same URI serves a model we downloaded and one already in a Hub cache. Pass
it the revision from an `mlx:` pin and only a copy at that commit counts. A
cache keeps every revision it has fetched and lists only the one `refs/main`
names, so the pinned lookup checks the other snapshots in the folder as well.
`serve` starts the process on whichever directory holds it but keeps naming it
by the repo id, which is also what `run --local mlx:<repo>` sends. A
`ModelPlan` in `lib/cli/modelPool.ts` holds the two strings apart, as
`upstreamModel` and `model`.

Because the lookup is by repo id, a bare `org/repo` resolves too, whenever a
model with that id is on disk. `_resolveModel` tries it last, after aliases and
the catalog, and only for a value shaped like a repo id, so it can never
shadow a name or swallow a mistyped path. Messages still print the `mlx:`
form, since that is the spelling that also works for a model you have not
downloaded.

`agency local --model-dir <path>` sets `AGENCY_MODELS_DIR` for the process from
a `preSubcommand` hook, which is precedence #1 in `defaultCacheDir()`, so every
subcommand and the pickers follow it without threading a parameter through.
`remove -f` refuses a `hub` model: its files are symlinks into a shared
`blobs/`, so deleting the snapshot would leave the bytes behind.

## Running against the server

`agency run --local <name>` and `agency agent --local <name>` branch on the
backend. For `mlx` they download nothing and register nothing. They set the
provider to `mlx` and the model to `_mlxServedName(resolved)`:

- a repo id for an `mlx:` URI, so `mlx:org/repo@rev` sends `org/repo`;
- the absolute directory path for a model directory.

The server serves whatever model a request names, and loads it if it is not
loaded. So the string Agency sends must be the string the server was started
with, or a run can trigger a load of another model. Start the server with
the repo id or the absolute directory path, whichever `resolve` prints.

The agent's `PROVIDER_CAPABILITIES` table has an `mlx` entry with
`memory: false` only. The server has no embeddings endpoint, so the agent's
memory stays off. The models are large enough for the full prompt.

## The record file and the directory layout

MLX models under the models directory sit one folder per repo:

```
<modelsDir>/
  qwen3.5-2b-Q4_K_M.gguf
  downloads.json
  mlx/
    mlx-community--Qwen3-Coder-Next-4bit/
      .agency-model.json
      config.json
      model-00001-of-00009.safetensors
```

`lib/stdlib/mlxModelRecord.ts` owns `.agency-model.json`: the repo, the commit
it came from, and per-file size, hash, and progress. A directory under `mlx/`
without a valid record is not a model. `list` reads the record to mark a
model downloaded, and to show an incomplete one under OTHER FILES. A pinned
revision in an `mlx:` URI must match the record's commit, by prefix, to get
the tick. `_listDownloadedModels` returns GGUF files and recorded MLX
directories together, each tagged with its backend.

## The serve command

```
agency local serve [model]... [--file <serve.json>] [--port <n>] [--log-prompts]
```

**Names or a file.** Per-model settings used to be flags whose meaning
depended on where they sat (`--draft` after its model, `--lazy` naming a
model, `--vlm a --lazy a` joined into one plan). They are now fields of a
model entry in a JSON serve config (`lib/local/serveConfig.ts`), checked by
one zod schema that the file, `serve()` and the load route all use. The
command line keeps names, `--file`, `--port` and `--log-prompts`.
`configFromCommandLine` turns it into a config: names become bare entries,
`--port` outranks the file's `port`, and 8080 is applied there, not in the
schema, so `serve()` keeps listening on any free port. The serve file is
`--file`, not `--config`, because the whole CLI's `--config` names an
agency.json. The schema is `.strict()`: a misspelt key is an error with its
path. Bare strings in `models` are turned into entries before checking, so
an error points at the field (`models[2].backend`), not at the union. The
Python and the `llama-server` path are machine settings and stay out of the
file (`client.mlx.python`); `serve()` still takes a `python` option.

**With no model named**, `localServe` asks. `serveChoices` in
`lib/cli/localServe.ts` keeps the `mlx` and `diffusers` entries of
`_listDownloadedModels` that are complete and have a known kind, and
offers them as `<backend>:<repo>` in a multiselect, the way
`agency local download` offers the catalog. What "complete" means depends on
the layout: an `agency` model has a record saying every file arrived, while a
`hub` model is complete because the snapshot it points at is a model
directory. The same repo can sit in both layouts, so the choices are keyed by
repo id and only the first is offered; two rows with the same value would let
you pick one model twice, which `serveTargets` refuses. A GGUF model is never a choice, since it runs in the Agency process
instead. Cancelling, or ticking nothing, exits 0 without serving. Off a
terminal — either end not a TTY — it lists the same models and exits 1, so a
script gets an answer rather than a prompt nobody can see. Only models under the models directory are offered. An alias pointing
somewhere else still has to be named.

`serveTargets` in `lib/cli/localServe.ts` does, in order: resolve each name
(a GGUF model is an error), find the directory (an `mlx:` model needs a
complete record under `<modelsDir>/mlx/`; `serve` never downloads), print
the memory warning if the sizes exceed `os.totalmem()` and continue, choose
a Python and check it, start one process per model, then open the front door.

**One description per model.** `serveTargets` takes the config's model
entries (`ServedModel`) themselves; there is no second type for a model to
serve. `planTarget` turns an entry into a plan: `planModel` reads the kind
and checks `backend` against what the name resolves to, `vlm` picks the
mlx-vlm runtime, and `checkEntryFields` refuses a field the planned
runtime does not take, reading `CHAT_RUNTIMES[runtime].flags` (the table
`withDraft` used to read). The reply limits and `prefillStep` live on the
plan and reach the model's own process through `settingsFor`. After
planning, `refuseDuplicates` compares served names, so one model under two
spellings is "named twice". To add a per-model setting, add a field to
`ModelEntrySchema` and read it in `planTarget`.

**One process per model.** `mlx_lm.server` holds one model per process and
loads whatever model a request names. From `ModelProvider.load` in
`mlx_lm/server.py`, the loaded model is keyed on the exact `model` string,
and only the literal `"default_model"` maps to the `--model` flag. So the
server is not exposed directly, because a typo in a model name would load a
second model. `serve` starts one process per model on a free internal port
and puts its own server in front.

**Structured output.** `mlx_lm.server` never reads `response_format`, so
a typed `llm()` call used to get prose back. `lib/cli/mlxChatServer.py`,
shipped next to `localServe.js`, is `mlx_lm.server` with that field
honoured: a request naming a JSON schema gets an `llguidance` logits
processor that masks every token which would break the schema. A thinking
model is left free inside its `<think>` block and held to the schema after
it. A request with tools keeps its schema but is not constrained, because a
tool call is not the JSON the schema describes. The exception is a request
that also sends `tool_choice: "none"`. The caller has ruled a tool call out,
so the schema is enforced. `schema_can_be_enforced` makes the decision.

smoltalk's `mlx` client, from version 0.16.0, sends that as the second of
two requests for a typed `llm()` call with tools. It does not split a
streamed call, so a streamed call with tools is still not constrained.

**Tool-call parameters.** Qwen writes a tool call as text, and
`mlx_lm`'s `qwen3_coder` parser turns each parameter into a value by looking
up one `type` on its schema. A union has no single `type`: zod writes
`number | null` as `anyOf`. `union_param_value` wraps the parser and reads
the text as the first member of the union it fits. It hands each member to
the parser as if the parameter had that one type, so a union member is read
by the same rules as a plain parameter of that type. Text that fits no
member stays text, including the word "None", so the tool can report the
mistake to the model. `lenient_param_value` wraps the same function for the values the
parser raises on. The script's docstring explains the phases and the seams
it patches in `mlx_lm.server`. Those seams are why `MLX_LM_VERSION` in
`localServe.ts` pins mlx-lm, the way `MLX_AUDIO_VERSION` pins mlx-audio,
and why `checkPython` asks for `llguidance` before serving a chat model.
`upstream-workarounds.md` lists the patches that work around mlx_lm bugs,
and what to check before each one comes out.

**The front door** (`lib/cli/mlxServer.ts`) listens on `--port`, reads
the request body, and forwards to the process whose public name matches the
`model` field. It rewrites `model` to the string the process was started
with, the model directory, because that is the key the process holds. A
request for any other model gets a 404 and reaches no process:

```
This server is serving X and Y. It is not serving Z. Start it with: agency local serve mlx:Z
```

`GET /v1/models` answers with the served list. `mlxServerModels` and
`mlxServerRunning` in `std::agency/local` read it. `GET /v1/models/{model}`
answers for one model with `{id, object: "model", ...ModelFacts}`: the
facts a plan's `facts()` gives when asked, today `contextWindow`. It is
matched before the admin rows, since its path has an id in it, and takes
the id raw or percent-encoded (`modelIdOf`). A new fact about a model goes
in `ModelFacts`, not in a route of its own. Replies are piped
through, so streaming works. A client that disconnects mid-reply destroys
the upstream request. Cancellation of generation depends on the runtime;
see the non-streaming limitation under "Chat with pictures".

**The model pool** (`lib/cli/modelPool.ts`) owns the model processes. It
keeps one record per served model, and it is the only code that starts or
stops a process or writes a record. For each request the front door:

1. Looks up the model's `ModelPlan` with `pool.plan`.
2. Applies the plan's request rules. A refused request never holds a
   model.
3. Calls `pool.acquire(model)`, which waits for a load in progress and
   returns the port with the model's count of requests already raised.
4. Forwards, and calls `release` when the request ends, however it ends.

A record's state is one of four shapes, each with the fields that state
has:

| State | Holds |
|---|---|
| `stopped` | nothing |
| `loading` | the process once it is spawned, and a promise that settles when the load ends |
| `ready` | the process and its port |
| `failed` | the error |

Starting a model is two steps. `PoolDeps.spawn` returns as soon as the
process exists, and the pool stores it before `PoolDeps.waitReady` waits
for the model to load. So a model that is still loading has a process the
pool can stop and can watch.

`load` and `unload` run on one queue, one at a time. `unload` of a model
that is loading does not wait its turn: it stops the process at once,
which ends the load, and any request waiting on that load is refused. An
`unload` of a model whose load is queued but has not spawned yet makes
that load give up when it starts.

A process that exits on its own marks its record `failed`. If it had
finished loading, the pool also resolves `failure`, which ends the
`agency local serve` command. It waits `EXIT_GRACE_MS` first. A terminal
Ctrl-C reaches the model processes before it reaches Node, so an exit can
arrive just before the shutdown that explains it.

When the pool will not hand out a model it throws a `PoolRefusal` with a
reason, and `STATUS_FOR_REFUSAL` in the front door turns the reason into a
status. A model that was unloaded gets a 503 that says how to load it.

**Lazy models.** An entry's `lazy: true` carries to the plan. A lazy
model's plan has `lazy: true`, and `acquire` on one that is
`stopped` or `failed` puts a load on the queue and waits for it. Before
the spawn, `makeRoom` runs:

1. Read `deps.availableMemory()`.
2. Return if `fits(needBytes, memory)`: the estimate plus the reserve is
   available. `estimatedNeed` in `availableMemory.ts` is the size on disk,
   the draft's size, and the kind's row in `LOAD_HEADROOM_BYTES`. The
   reserve is the smaller of 2 GiB and 5% of the machine's memory.
3. Otherwise stop `evictionCandidate(records)`, the loaded lazy model with
   no request in progress and the smallest `lastUsedAt`, and go to 1.
4. With no candidate, throw `not-enough-memory`, whose message names each
   loaded model and why it was kept (busy, or not lazy). With
   `AGENCY_ALLOW_MEMORY_OVERCOMMIT=1` it logs the same message and loads
   anyway.

`evictionCandidate` is a pure function over the records, so the rule is
tested without a process. `availableMemory` runs `vm_stat` on macOS and
adds the free, inactive, and speculative pages; on Linux it reads
`MemAvailable` from `/proc/meminfo`; on an error it logs and falls back to
`os.freemem()`, which reads low.

A lazy model whose process dies is marked `failed` and loaded again by
its next request. Its death does not resolve `failure`, since the server
goes on. The memory warning at startup counts only the models that are
not lazy, because those are the ones that load together.

The front door watches for the client closing while its model loads, and
releases the model without forwarding when it has. `res.destroyed` does
not report a closed client until something is written to it.

**When the server dies first.** Every model process gets a pipe as its
standard input that Node never writes to, and `AGENCY_EXIT_WITH_PARENT=1`.
`exit_when_parent_goes` in `localServerCommon.py`, which each server
script calls first, starts a thread that exits the process when the pipe
closes, which is when Node has exited for any reason. The variable is the
switch. Without it a script started by hand as a background job would be
stopped by SIGTTIN when the thread read the terminal, and one with
standard input from `/dev/null` would exit at once. `mlxVlmServer.py`
wraps the upstream `mlx_vlm.server` for the same reason.

**Lazy models, in short.** `acquire` on a lazy model that is not loaded queues a load. Before the
spawn, `makeRoom` reads the available memory and stops idle lazy models,
longest idle first (`evictionCandidate`, a pure function over the
records), until the estimate fits with the reserve left free. With none
left to stop it refuses with `not-enough-memory`, naming each loaded
model and why it was kept. The estimate and the memory reading are in
`availableMemory.ts`: size on disk, the draft, and the kind's headroom,
against `vm_stat` on macOS or `MemAvailable` on Linux. A lazy model that
dies is loaded again by its next request and does not resolve `failure`.

The front door watches for the client closing while its model loads and
releases the model without forwarding. `res.destroyed` does not report a
closed client until something is written to it.

**Cancelling.** `cancelOn` ends every `InProgress` entry of a model,
including one still waiting for a load. Each entry is marked `cancelled`
before its upstream request is destroyed, because destroying it raises
`error`, and the handler in `forward` would otherwise answer the client a
second time, which throws. `stopsOnClose` on the runtime's row in
`CHAT_RUNTIMES` says whether closing the connection stops the process;
its doc comment has the table by kind. When a cancelled request had
reached a process that keeps running, the model is unloaded and, unless
lazy, loaded again.

**Cancelling one request** needs nothing of the door's own. An Agency
run that is cancelled aborts its HTTP request (`llm` passes the run's
abort signal, and smoltalk's `mlx` client honours it). The door sees the
client close and destroys its own request to the process, which stops
that request alone. `POST /v1/agency/cancel` ends every request on a
model, other apps' too, and is for the person running the server. The
gap is mlx-vlm without streaming (see "A reply you gave up on keeps
running").

**Adding a model at run time.** The pool's model list is no longer fixed
at startup. `pool.add(plan)` puts the record straight into `loading`,
with the `loaded` promise requests wait on, and queues its load in the
same call. So a request, or a second load, that arrives before the queued
load runs waits for it instead of being refused as stopped (a pinned
model) or starting a load of its own (a lazy one). If that first load
fails, the same queued job drops the record, before any other job can see
it, and `loadRecord` refuses a record that is no longer in the pool, so a
load queued behind the failed add starts nothing. The front door reads
`pool.models()` on every request and makes a model's `inProgress` list on
its first request.

`createLoader` in `loadModel.ts` is what the load route and the handle's
`load` share. It looks the name up with `servedNameOf` (a listed name, or
what a catalog name resolves to; requests themselves keep using
`servedModelFor`), loads a served model with `pool.load`, and adds a new
one with `pool.add` after planning it as `serve` would and checking its
kind's Python modules. It keeps how each model is served (`ServedAs`: the
entry, and the kind, backend and runtime as planned). A load that sets a
field the served model has another way is a `conflict` (409); a field it
leaves out matches, and the kind, backend and `vlm` are compared with the
plan because the entry may have left them to the files. Every failure is a
`PoolRefusal`; `invalid` (400) and `conflict` (409) joined the reasons for
this. The route takes `checkLoadEntry`'s subset of the entry and forces
`lazy`; the handle honours every field, so the app that owns the server
can pin a model. `loaderFor` in `localServe.ts` records a new plan in
`plannedByName`, which the pool's `spawn` reads, but never replaces the
plan of a model that is served.

**Unloading over HTTP.** The unload route refuses (409) while the door has
a request for the model in `inProgress` or the model is `loading`.
`inProgress` counts a request from the moment it arrives, including one
queued behind another model's load; the pool's `requestsInProgress` counts
it only once it holds the model, so it cannot be the test. The handle's
`unload` keeps no such check: the app that owns the server decides.

**Shutting down.** `close` refuses new requests, signals every process at
once, waits `STOP_GRACE_MS`, sends SIGKILL to the rest and waits for
their exits, then closes the port. The signal goes out before the wait is
queued, because a load in progress holds the queue and the signal is what
ends it; the queued wait signals again, for a process whose spawn
finished in between. `close` is one promise however many times it is
called. `POST /v1/agency/shutdown` resolves `shutdownRequested`, which is
chained to `close`; `localServe` waits on it beside `failure` and exits 0.

**Routes the door answers itself** are rows of `adminRoutes`:
`GET /v1/models`, `GET /v1/agency/status`, `POST /v1/agency/load` (when
the door is given a loader), `POST /v1/agency/unload`,
`POST /v1/agency/cancel`, and `POST /v1/agency/shutdown`. `adminRefusal` holds the two rules for the
`/v1/agency/` routes. The `Host` header must be `127.0.0.1:<port>` or
`localhost:<port>`: a web page can reach 127.0.0.1 under a hostname of
its own, and then the browser treats the page and the server as one
site. A POST must carry `content-type: application/json`, which a page
cannot send across sites without a preflight request the door never
answers.

**The body limit.** The door reads each body with `parseJsonBody` from
`lib/serve/util.ts`. For most routes the limit is its default, 10 MiB
(`MAX_BODY_BYTES` in `lib/serve/constants.ts`). A request for
`/v1/images/generations` or `/v1/chat/completions` gets a larger limit, `localBodyBytes()` from
`lib/stdlib/localImageInputs.ts`: 64 KB for the settings plus the base64
of 4 reference images of 20 MB each, about 107 MB. That is the image
server's own body limit, and a test keeps the two equal. The door knows
the path before it reads the body, so it picks the limit per request.
See `local-images.md` for where the image limits come from.

Chat completions also get `localBodyBytes()`, so image attachments fit.
The limit includes images in earlier messages. It applies to both chat runtimes
because the door reads the body before selecting a model. `agency serve` also reads bodies with `parseJsonBody` and
keeps 10 MiB, since its routes take a served agent's JSON arguments and
have no use for a 100 MB body.

A body over the limit gets a 413 with a JSON error. The door used to
close the socket at once, and a client that was still sending saw a
dropped connection. Now it passes `parseJsonBody` a `drainBytes`, so it
answers 413, reads the rest of the body, and throws it away. Nothing of
a refused body is kept in memory. The reading is bounded: once the
client has sent `localBodyBytes()` past the limit, the door closes the
socket.

**The request log.** The door takes a `DoorLogging` — where to print, whether
to include prompts, and a color function — and writes one entry per request as
it ends:

```
POST /v1/chat/completions  mlx-community/Qwen3.5-4B-MLX-4bit  200  2.6s  16→129 tok
```

`lib/cli/serveLog.ts` holds the formatting, so it is all pure functions over a
`LogEntry`. Verbose adds the whole request body (`→`) and the whole reply
(`←`) under that line — indented JSON, or a stream left frame for frame,
since the framing is often what you are debugging. `describeRequest`
replaces each image field named in `LOCAL_IMAGE_FIELDS` with a note of
the image count and decoded size, such as `<1 image, 5.0 MB>` or
`<3 images, 4.2 MB>`. Without the note, one control image would print as
megabytes of base64. The vendored commander
refuses a subcommand option that shadows the CLI's own `--verbose`, so serve
declares `--log-prompts` and the action reads the global flag as well; both
spellings mean the same thing, and `--verbose` is the one to reach for. Color
comes from `lib/utils/termcolors.ts` and is chosen once by `autoUseColor()`,
which honors `NO_COLOR` and `FORCE_COLOR`.

Reading the reply means the door can no longer only `pipe` it. `createCapture`
keeps a copy of up to 1 MiB as the bytes go past; the client's stream is
untouched, and a longer reply is logged with `… (truncated)`. `describeReply`
then keeps that body whole and reads the token counts out of it: from `usage`
in a JSON reply, or from whichever frame of a stream carries `usage`, which is
the last one. An entry is written once,
whether the reply ended, the client went away, or the door itself answered 400,
404 or 502.

**Readiness.** The server prints nothing when a model has loaded. After
each start, `waitUntilLoaded` sends one request to the internal port and
retries every 500 ms while the port is closed. A 2xx reply means the model
is loaded. Any other status is a server that refuses the model, and the
wait fails with the status and body. If any process started so far exits
during the wait, it fails with the exit code and every process is killed.

Which request it sends depends on the kind of process. A chat process gets
a one-token completion naming the model directory, an embedding process an
embeddings request, and a speech process `GET /health`.

**Python.** `serve()`'s `python` option, then `client.mlx.python`, then `AGENCY_MLX_PYTHON`,
then `~/.agency-agent/mlx-env/bin/python`. `serve` imports the modules each
planned kind needs: `mlx_lm` for a chat or embedding model, `mlx_audio` for
a speech model, and torch, torchvision, diffusers, transformers, and
accelerate for an image model. So `mlx-env` holds the image packages
too, and someone who only serves images installs no MLX in it. On failure it prints the venv commands
for the default environment, installing what those kinds need, and exits.
Agency does not install Python.

**Stopping.** Ctrl-C reaches the children before `serve`, since they share
its process group, so a child's exit can arrive before the signal handler
runs. `localServe` waits a moment after an exit and reports it only if it is
not already stopping. A process that dies on its own after it was ready
makes the command print why, kill the rest, and exit 1. Closing the front
door closes its open connections too, or a reply still streaming from a
killed process would keep it from ever closing.

## GGUF chat models on llama-server

A GGUF chat model is a third chat runtime, `llama-server` in
`CHAT_RUNTIMES`, beside mlx-lm and mlx-vlm. `planGguf` in `localServe.ts`
plans it: `ggufFileOf` in `llamaServer.ts` finds the file to load (an
`hf:` URI's folder record names its `entry`; a path is the file), and
never downloads, so `_registerLocalModel` is not used. A URL is refused,
since it has no name that matches across machines. Its kind must be chat.
The runtime's `flags` is `[]`, so `checkEntryFields` refuses the reply
limits, `prefillStep` and `draft` for it, and `planUndrafted` refuses
`vlm` for anything but an MLX model.

**Served name.** `_mlxServedName` gives `org/repo:QUANT` (or
`org/repo/file.gguf`) for an `hf:` URI through `hfGgufServedName` in
`modelBackend.ts`, and the absolute path for a loose file.
`localSamplingFor`'s `servesAs` matches the same name, so a served GGUF
model gets its card's sampling.

**Finding llama-server.** `llamaServerLocator` (in `llamaServer.ts`) asks
`chooseLlamaServer`: `client.llamaCpp.server`, `AGENCY_LLAMA_SERVER`,
then PATH. `serveTargets` asks only when a planned model uses the
runtime, and the loader asks when one is added. A found path is kept; a
missing one is looked for again, so installing it mid-run works. The
runtime's `modules` is `[]`, so `checkPython` runs no Python for it, and a
server with only GGUF models needs none.

**The wrapper.** The pool spawns `node llamaServerWrapper.mjs
<llama-server> <args>` (`ChatRuntimeSpec.llamaServer`). `llama-server`
does not watch its standard input the way the Python servers do
(`exit_when_parent_goes`), and Node's default on SIGTERM is to exit at
once, which would leave `llama-server` running while the pool counted its
memory as free. So the wrapper passes SIGTERM and SIGINT on and exits only
after `llama-server` has, and with `AGENCY_EXIT_WITH_PARENT=1` stops it
when its standard input closes. A SIGKILL to the wrapper (`stopAll` sends
one after `STOP_GRACE_MS`) cannot be caught and leaves `llama-server`
running. That is known and not handled. When `llama-server` dies from a
signal (SIGABRT when Metal runs out of memory), the wrapper removes its
own handlers and kills itself with the same signal, so the pool reports
"was killed by SIGABRT" as it does for a Python server. The Makefile
copies the wrapper into `dist/lib/cli/`.

**Finding the file.** `ggufFileOf` asks `downloadedGgufFile`, the lookup
`agency local download` uses: the entry the model's folder's record
names, or, for a download from before those folders, the loose file
`downloads.json` names. The two must agree. Otherwise `serve` calls a
model missing that the download command then reports as already there.

**The picker.** `_listDownloadedModels` calls every GGUF model chat, so
`serveChoices` asks `_catalogKind` first, and leaves out a GGUF model the
catalog says is something else, such as `nomic-embed-text`.

**Readiness.** `ChatRuntimeSpec.readiness` is carried on `ModelPlan` and
given to `waitUntilLoaded` as `probe`: `GET /health`, with 503 in
`retryStatuses`, which `llama-server` answers while it loads.

**Arguments.** `-m <file> --host 127.0.0.1 --port <n> --jinja [-c <maxContext>]
--fit on --fit-target <MiB> -np 1 -n <max tokens> --reasoning-budget <half of it>`.
`--jinja` uses the model's own chat template, which tool calls need. One
slot, because `llama-server`'s default splits the context across several
and shrinks one request's context without a word; requests to one GGUF
model run one at a time, waiting in `llama-server`'s queue, as in-process
GGUF does.

**The context.** llama.cpp allocates the cache for the whole context at
load, so a fixed size is either too small (32,768 used to be fixed, and a
coding agent's first turn passed it) or, at the model's trained length,
more than memory. `--fit on` starts from the length in the GGUF file and
lowers it until weights, cache and compute buffers fit, keeping
`--fit-target` MiB free. It works the per-token cost out for every
architecture (a Qwen3-Next-style model keeps a cache in 12 of 48 layers,
24 KB a token; a dense 8B, 128 KB), which Agency could not.

Things that are easy to get wrong:

- **llama.cpp's "free" on Metal is its whole GPU limit,** about 75% of
  memory, with nothing subtracted for other processes (measured: 18,185
  MiB "free" of an 18,186 MiB limit with apps open). So `fitTargetMiB`
  makes the margin `deviceFree - (available - reserve)`: llama.cpp may use
  what `availableMemory()` (vm_stat) says is free, less `memoryReserve`,
  the same room `makeRoom` gives a lazy load. That covers other apps,
  other models and their caches. `deviceFree` comes from `llama-server
  --list-devices`, read once by the locator's probe: it is the same for
  every new process. Off macOS, a GPU has memory of its own that llama.cpp
  measures itself, and the margin is its default 1,024 MiB.
- **The room is not all for this model.** `stillToLoad` in `poolFor`
  takes out `estimatedNeed` of every other model in the pool that is
  `stopped`: lazy models not loaded yet, eager ones after it. Without
  that, an eager GGUF model loaded first took the room of the config's
  other models: a lazy one was then refused, and an eager one loaded with
  no check at all (`makeRoom` runs only before a lazy load) and the
  machine swapped. A model added later through the load route isn't in
  the pool yet, so nothing is kept for it.
- **Never below 32,768: `--fit-ctx`.** `available` leaves out memory
  macOS could compress, so on a small or busy Mac fit alone gave a model
  less than the fixed 32,768 it had before, and a request that used to
  work failed. Below the minimum, fit moves layers to the CPU: slower, but
  it runs. llama.cpp caps the minimum at the model's own context (8,192
  for SmolLM2), and keeps it under pressure (a margin that cut SmolLM2 to
  5,120 left it at a 6,144 minimum).
- **`-c` turns fit off for the context.** Fit adjusts only arguments that
  are not set; with `-c N` too big it moves layers to the CPU instead,
  which on a Mac frees nothing and runs slower, with no error. So
  `maxContext` is documented as a way to ask for less. It is per model
  (an entry's `maxContext`, else the config's, else `--max-context`), and
  is the way to keep room for a model the load route adds later.
- **`--fit` is passed although recent builds default it on.** The probe
  refuses a `llama-server` whose `--help` lacks it, with "update
  llama.cpp", rather than start one with no size, which would reserve the
  model's whole trained context. A program that cannot run fails the same
  probe.
- **The context a model got is read once, when it is ready,** from
  `/props` (`default_generation_settings.n_ctx`, build 12774) into the
  serve's `learned` record, logged, and reported by `GET
  /v1/models/{model}` through the plan's `facts`. Null until the first
  load. It is the context of the latest load, which another load may size
  differently.
- **In-process GGUF still gets 32,768** (smoltalk-llama-cpp's own
  maximum). The same model now gets more served than in process.

Most requests name no reply length: smoltalk sends one only when a call
sets `maxTokens`. The front door gives such a request `max_tokens` equal
to `--max-tokens` before the rules run (`capMaxTokens`), so the thinking
budget is always sized by a real length. Without that, a call with
`reasoningEffort: "high"` and no `maxTokens` would send a budget of 16384
with no length, the budget would go through unchecked, and the model
could spend the whole reply thinking. `-n` and `--reasoning-budget` are a
backstop for a request that reaches `llama-server` without that length,
such as one with a length that is not a number. `llama-server`'s default
for both is -1, no limit. The budget is `thinkingBudgetWithin(maxTokens,
null)`, the same rule the request rule applies.

**The request rule.** `LLAMA_SERVER_RULES` in `llamaServerRules.ts`:
the chat route only, text parts only, and `dropped` (a field of
`RequestRules` added for this) for `hedge_limit`, `repeat_limit` and
`limit_answers`. Apps reach the model through the `mlx` provider, so
`withLocalDefaults` shapes requests for mlx_lm; the loop limits are
dropped rather than refused so an app whose settings serve both kinds does
not fail, and in-process GGUF drops `replyLimits` too.

Two renames, as in mlx-vlm's rules: `max_completion_tokens` to
`max_tokens`, so the budget and `llama-server` read one length, and
`reasoning_budget` to `thinking_budget_tokens`, `llama-server`'s name for
it. Then five `reshape` steps (a field of `RequestRules` for changes to
the body). The first three are each a copy of something `mlxChatServer.py`
does:

- `withThinkingBudget` sets `thinking_budget_tokens` from the reply's
  length: its own budget, else half the reply, always leaving the answer
  an eighth of it and at least 256 tokens (`thinkingBudgetWithin`, copied
  from `limits_for`). The front door caps the length to `--max-tokens`,
  or fills it in when the request names none, before the rules run. So
  the budget is sized by the reply the model will really get. Without a budget, Flash Next spent all
  3,000 tokens of a reply thinking and returned an empty answer.
- `withOneSystemMessage` folds every system message into one at the
  front (`one_system_message`). The Qwen 3.8 and Ternary Bonsai templates
  refuse a system message anywhere else, and Agency sends one there when
  an agent's persona or memory's recalled context joins a conversation
  under way. The cost: memory's message is different on each call, and
  after the merge it sits at the start of the prompt, so `llama-server`
  re-reads the whole conversation each turn instead of reusing its prompt
  cache. The MLX server pays the same.
- `withoutSchemaWhenToolsAllowed` drops `response_format` while a tool
  may be called (`schema_can_be_enforced`). `llama-server` holds the whole
  reply to a schema, so with tools and a schema together the model could
  not call a tool. smoltalk's usual shape, tools first and then the schema
  with `tool_choice: "none"`, keeps its schema; only a streamed typed call
  with tools, or `separateFromTools: false`, sends both at once.

The last two are for `llama-server` alone. It holds a tool call to a
grammar built from the request's tool list, and the grammar changes some
calls into different ones. Both steps change the tool list so the call the
model meant gets through. `docs/dev/llm/upstream-workarounds.md` says what
has to change in `llama-server` before they can come out.

- `withNamesOfMissingTools` adds a tool for each name the conversation
  called earlier that the request no longer offers. The grammar lets a
  model write only the names in the list. Agency's coordinator shares a
  conversation with its coding subagent, and only the subagent has `bash`.
  Back in the coordinator, Mistral 5 Nano asked to run `make test` reached
  for `bash` and was made to write this:

      agencyAgent {"filename": "make test"}

  Agency ran that call, and the model never heard that `bash` was gone. In
  the evals Nano repeated one `grep` 40 times and gave up. With `bash` in
  the list the call arrives under its own name, and the tool loop refuses
  it with the names of the tools the model has ("A tool the request did
  not offer" in `docs/dev/agents/tool-loop-guards.md`). The added tool
  takes no arguments and its description is "Not available right now. Do
  not call it." A request with no tools gets none added: the grammar is
  not used there, and an added tool would let the model call tools in a
  reply that was to be text.
- `withClosedArgumentLists` replaces `additionalProperties: true` with
  `false` on each tool that names at least one argument. smoltalk sends
  `true` on every tool. The grammar takes a tool's arguments only in the
  order the tool lists them, and reads `true` as: any other name may
  follow, except a listed one. `grep` lists `maxResults` before
  `filesOnly`. A model that wrote `filesOnly` first could start the name
  `maxResults` and never finish it, so the name ran on into the next call:

      grep {"pattern": "x", "filesOnly": true, "maxResults\": 20}[TOOL_CALLS]bash[ARGS]{": {}}

  All 10 broken calls of this kind in the Nano logs had an argument out of
  order. With `false`, only an argument listed after the last one written
  may follow. When there is none, the call ends and loses the late
  argument. When there is one, the model may write it in place of the
  argument it wanted, so the call can carry an argument the model did not
  mean. A tool with no named arguments keeps its `true`, because that may
  be how it takes an object of any shape. A missing `additionalProperties`
  is left alone: `llama-server` already reads it as `false` when the tool
  names arguments.

  Closing the list has a second cost. A model can no longer write a name
  the tool does not list. `grep` declares `path | dir`, so `dir` is a
  parameter alias. Here are two calls, before and after the step:

      grep {"pattern": "x", "dir": "src"}       before: accepted    after: stopped at the "r"
      grep {"pattern": "x", "include": "*.ts"}  before: accepted    after: stopped at the "c"

  Before, the tool loop corrected `dir` to `path`, and answered `include`
  with "Unknown named argument" and the valid names. After, the model
  cannot finish either name. Once it has written `"di`, the names left are
  `disallowedDirs` and `disallowedFiles`, so a model that meant "search in
  `src`" can be pushed towards excluding it. No model has been seen doing
  this. It is what the grammar allows. So parameter aliases do not work
  for a GGUF model behind `agency local serve`
  (`docs/dev/language/parameter-aliases.md`). The same goes for an MCP
  tool that names some arguments and accepts others: smoltalk sends `true`
  for every tool, so the step cannot tell which tools meant it. The step
  stays because a call that swallows the next one is worse.

Neither step reaches someone who points Agency at their own
`llama-server`, or an in-process GGUF model (`agency run --local`), which
uses node-llama-cpp and has not been checked for the same limits.

**Checked.** Against `llama-server` build 12359 (commit b1b770d90) with
Qwen 3.8 Flash Next (`unsloth/Qwen3.8-Flash-Next-GGUF:UD-Q4_K_XL`), behind
the front door, on 2026-12-01:

- it stops generating when a client that is not streaming leaves: its
  one slot was idle three seconds after the client gave up;
- it honours `tool_choice: "none"` with `response_format`, and enforces
  `response_format` even when tools are sent (hence the step above);
- it reads `thinking_budget_tokens` per request, and `max_tokens` and
  `max_completion_tokens` both;
- tool calls come back parsed, two in one reply, with a parameter typed
  `number | null` arriving as a number.

And through `agency local serve` from this branch's build, with Ternary
Bonsai 2.5 27B (whose template also refuses a late system message), the
same day:

- a late system message is merged and answered;
- tools and a schema together still give a tool call;
- a request's `thinking_budget_tokens` wins over the startup
  `--reasoning-budget`: `reasoning_budget: 32` left 84 characters of
  thinking where the default left 2,334.

**Not checked yet.** `llamaServer.live.test.ts` (with
`AGENCY_LLAMA_SERVER_LIVE=1`) covers some of these; record the version
and results here when it has run:

- the two tool-call steps, with Mistral 5 Nano
  (`AGENCY_LLAMA_SERVER_MODEL`): a call to `bash` keeps its name when the
  request no longer offers `bash`, and a `grep` call with its arguments
  out of order comes back as one call. The first step works in the
  benchmark proxy. The second has only been read in llama.cpp's source
  (`common/json-schema.cpp` and `common/json-schema-to-grammar.cpp`, at
  commit 8142a9c76);
- whether it stops generating when a streaming client leaves;
- whether it accepts any `model` string when it runs one model;
- whether more slots (with a shared cache) can run requests together
  without shrinking each one's context, and how much it logs.

## Embeddings

`mlx_lm.server` has no embeddings route, so `serve` starts a different
program for an embedding model:

    agency local serve qwen3-coder-next-mlx qwen3-embedding-4b-mlx

The program is `lib/cli/mlxEmbedServer.py`, shipped next to
`localServe.js`. It loads the model with `mlx_lm.load` and, for each
input, runs the inner transformer (`model.model(tokens)`, the final hidden
states) and takes the last token's vector, L2-normalized: the Qwen3
Embedding recipe. It answers `POST /v1/embeddings` in the OpenAI shape,
plus `/v1/models` and `/health`, one request at a time. It binds its port
only after the model has loaded, because readiness treats a refused
connection as "still loading" and any reply as "ready". The script uses
mlx-lm alone; `mlx-embeddings`, the library other MLX servers use, is GPL
v3, which Agency cannot ship.

An embedding model is one whose kind is `embedding` (`local-models.md`,
"Kinds"): the catalog says so for its entries, and an encoder's
`config.json` says so for the rest. `serve` starts the embedding server
for it with no setting. A config entry's `"kind": "embedding"` gives the
kind yourself, for an embedding model whose `config.json` names a
`ForCausalLM` class and so reads as chat. A catalog chat model given that
kind is refused before anything loads. The front door needs no
change, since it forwards by the `model` field at whatever path the
request used. Readiness probes an embedding process with an embeddings
request.

Memory never derives an embedding model for a local provider. It needs
`memory.embeddings` in `agency.json` with the served name and
`"provider": "mlx"`, or in `agency agent`, `--model embedding=mlx/<name>`
(on the command line or in `/model`). A catalog name resolves to the
served name; a repo id passes through. Naming an embedding model turns
memory on even though the `mlx` capability profile has it off: in
`memoryEnablePlan`, a provider-level off yields to a ready embedding
override, and a user-level off wins. The resolved capability then reads
`memory: true` from the source `embedding-override`, which `/settings`
shows.

## Speech

A speech model runs in `lib/cli/mlxSpeechServer.py`, which answers
`POST /v1/audio/speech`:

    agency local serve qwen3-tts-mlx

A Qwen3-TTS config says `speech`; an Orpheus config says `llama`, so only
the catalog knows it is speech, which is why the catalog is consulted
first. `"kind": "speech"` gives the kind the way `"embedding"` does. A speech
process needs `mlx_audio` rather than `mlx_lm`,
and it speaks once before opening its port, so readiness only probes
`GET /health`. See `local-speech.md` for the script and its request rules.

## Images

A `diffusers` model runs in `lib/cli/diffusersImageServer.py`, which
answers `POST /v1/images/generations`:

    agency local serve z-image-turbo

Any diffusers directory is an image model, so `serve` starts the image
server for it with no setting, and the picker
offers downloaded image models. An image process needs torch,
torchvision, diffusers, transformers, and accelerate. It generates once
before opening its port, so readiness probes `GET /health`.
See `local-images.md`.

## `remove` and `-f`

`agency local remove <name>` removes the alias and keeps the files. It prints
where they are and says to run again with `-f` to delete them. `-f` removes
the alias and deletes the `.gguf` file or the whole MLX directory. A directory
outside the models directory is never deleted. An alias whose directory has
gone can still be removed. This holds for GGUF models too.

## Downloading

`agency local download mlx:<org>/<repo>[@<rev>]` fetches the repo with
direct HTTPS requests into `<modelsDir>/mlx/<org>--<repo>/`. The files land under
their own names, so the directory is a normal model directory that
`mlx_lm.load` and `agency local serve` take as it is. Beside them,
`.agency-model.json` records the commit sha and, per file, its size, its
sha256 when the Hub publishes one, and which chunks are on disk.

Two files split the work:

- `lib/stdlib/hubClient.ts` talks to the Hub: the model API for the
  commit sha and the gated flag, the tree API for the file list (paged
  through a `Link` header), `resolve/` for the URL a file's bytes come
  from, and one byte range of a file. Every request goes through one
  method that refuses http and sends `HF_TOKEN` to the hub host only. A range that delivers no bytes for a minute is
  abandoned so a dead connection cannot hang a download.
- `lib/stdlib/hubDownload.ts` plans the chunks (64 MiB each), runs a pool
  of `client.mlx.downloadConcurrency` workers over them, writes each
  piece at its offset through `openForWrite` from `nodeFiles.ts`, and
  keeps the record current. A chunk gets several attempts with growing
  waits. An expired CDN URL is resolved again and does not count as an
  attempt.

**Resume.** A second run reads the record and plans only the chunks it
does not list. A record from another revision is refused with a message
naming both shas and the `@<rev>` pin. A directory with files but no
record adopts the ones whose size and hash match. A file with no chunks
recorded is truncated before its first chunk, so a stale copy cannot
leave bytes behind. An empty file is created without a request.

**Verification.** When a file's last chunk lands, an LFS file is hashed
and a plain one is checked by size. A bad LFS file goes to
`<file>.invalidSha` through `verifyModelFile`; either kind resets the
file's record entry, fails the run, and is fetched whole next time.

The tests run against `lib/stdlib/__tests__/fakeHub.ts`, a `node:http`
server that answers the same routes and redirect shapes as the Hub.

## Catalog entries

The built-in catalog lives in `lib/stdlib/modelCatalog.ts` (moved out of
`localModels.ts` for the line limit) and is mirrored in
`data/model-catalog.json`. MLX entries use an `mlx:` URI, carry no
`sha256` because the downloader verifies each file from the Hub's own
hashes, and end in `-mlx` when a GGUF entry of the same model exists.
Sizes are the whole repo, read from the Hub API. Each entry has a `kind`
(what it returns; `local-models.md`, "Kinds") and `tags` (what a chat
model is good for: `coding`, `reasoning`, `writing`, `science`,
`uncensored`; empty for a general model). Both replaced the one
`category` field, which a remote catalog or an alias from before the
split may still carry; `kindOfCategory` and `tagsOfCategory` read it as
both.


## Chat with pictures

A serve config entry with `"vlm": true` launches `mlx_vlm.server`
directly. The model remains kind `chat` and backend `mlx`. `vlm` selects
its chat runtime. Without it, Qwen3.5 keeps using `mlxChatServer.py`,
including its reply limits and drafting support. `vlm` must remain
required until the two runtimes have text-feature parity.

| Table | Consumer |
|---|---|
| `CHAT_RUNTIMES` in `localServe.ts` | Launch arguments, modules, labels, banner examples, the entry fields each runtime takes (`checkEntryFields`), and route rules |
| `MLX_VLM_RULES` in `vlmChat.ts` | `applyRequestRules` in `requestRules.ts` |

The validated architecture list is `VLM_ARCHITECTURES` in `modelKind.ts`.
A `vlm` model must be chat and match that list. Its alias or URI resolves
through the existing code, and the public name does not change.

### Python and readiness

The runtime imports `mlx_vlm`. Install it with
`python -m pip install mlx-vlm==0.7.0 mlx-audio==0.5.4` in the configured
environment. The audio pin keeps the existing speech runtime compatible.
After checking imports, `checkPython` checks installed distribution
metadata against `MLX_VLM_VERSION`. A different version is refused because
the request rules depend on that release.

Every child receives `HF_HUB_OFFLINE=1` and
`HF_HUB_DISABLE_TELEMETRY=1`. The vision runtime loads the model in its
startup hook before listening. The existing one-token chat probe checks
readiness. Child ownership and cleanup use the existing serve lifecycle.

### Request rules

The upstream server has administrative and file-access endpoints that Agency
does not expose. Its route accepts only `POST /v1/chat/completions`.
The front door still answers `GET /v1/models` itself.

Message parts are limited to `text` and `image_url`. An image URL must
start with `data:image/`; otherwise the upstream library could fetch a URL
or open a file. Other parts, including alternate image and audio inputs,
are refused. Image bytes remain the client's responsibility; the front
door neither decodes nor opens them.

The thinking field moves translate Agency's existing mlx client:
`chat_template_kwargs.enable_thinking` becomes `enable_thinking`,
`chat_template_kwargs.reasoning_effort` becomes `reasoning_effort`,
and `reasoning_budget` becomes `thinking_budget`. Conflicting source and
destination values are refused. An emptied template object is removed.

The token-limit alias `max_completion_tokens` becomes `max_tokens` before
applying the server's token cap. Conflicting values are refused.

Client-supplied `adapter_path` is refused, including explicit null. The
upstream runtime can load local adapter files and replace its cached model
based on this field; requests cannot select or reset an adapter.

Remaining `chat_template_kwargs`, `hedge_limit`, `repeat_limit`, and
`limit_answers` fields are refused because this release would ignore them.
Schemas and tools are forwarded to its existing implementations.
Verbose logs replace nested image data URIs with size notes.

To add a chat runtime, add its row and request rules, then exercise its
launch and transport tests. Before moving the version pin, check the new
release's routes, content-part parsing, and option handling, and repeat the
real-model checks. Keep deterministic tests tied to the fields emitted by
`mlxThinkingAttributes` and `mlxReplyLimitAttributes`.


### A reply you gave up on keeps running

With mlx-vlm 0.7.0, closing a streamed reply cancelled generation in the
real-model check. Closing a non-streaming reply did not. The abandoned
request finished before the next request generated its answer. A client
timeout therefore does not guarantee that GPU work stops.

Agency starts mlx-vlm with its upstream log level set to `CRITICAL`.
Upstream error messages can contain an invalid image's entire data URI.
Agency's front door still logs request status and timings, and redacts
image data from verbose request and response logs.
