# One local server for several apps

Written 2026-12-01.

## Why

A person who runs several apps that use local models can't let each app
load its own copy of a model. Three or four copies of a 20 GB model don't
fit in memory. Instead they run one `agency local serve`, and every app
sends its requests there.

Each app running its own model stays the simple default, and the right one
for most people. Nobody should need a terminal to use a local model. This
spec adds to the shared server. It takes nothing away from an app running
its own model, inside its process (GGUF) or through `serve()` from
`agency-lang/local` (MLX).

## What already works

`agency local serve` was built as a server for one person's programs. Most
of what a shared server needs is there:

- **Many models behind one port.** One process per model, and a front door
  (`lib/cli/mlxServer.ts`) that sends each request to the model its body
  names. The pool (`lib/cli/modelPool.ts`) starts and stops the processes.
- **What it serves.** `GET /v1/models` lists the models.
  `GET /v1/agency/status` gives each model's state, its error, its count of
  requests in progress, and when it was last used.
- **Memory.** `--lazy` models load on their first request. When one doesn't
  fit, the idle lazy model unused for longest is stopped first.
- **Many requests at once.** `mlx_lm.server` 0.31.3 puts every request on
  one queue that a single thread serves. Requests that can be batched are
  batched: 32 decoding at once and 8 prompts read at once by default
  (`--decode-concurrency`, `--prompt-concurrency`). Others, such as any
  request to a model served with `--draft`, run one at a time.
- **Cancelling one request.** An Agency run that is cancelled closes its
  HTTP request. `llm` passes the run's abort signal (`promptRequest.ts`),
  and smoltalk's `mlx` client is the OpenAI client, which honours it. The
  front door then closes its own request to the model process, and that
  request stops (`ChatRuntimeSpec.stopsOnClose`). Other requests on the
  model carry on.

## What's missing

1. **The models are fixed at startup.** The front door keeps the list it
   was given (`served`, `inProgress` in `startFrontDoor`). A request for any
   other model gets a 404. A shared server has to take models it wasn't
   started with, and has to free memory without restarting.
2. **GGUF models can't be served.** `serve` refuses them
   (`localServe.ts`, "is a GGUF model"). An app that uses a GGUF model
   always loads its own copy.
3. **The command line can't say it clearly.** Per-model options are flags
   whose meaning depends on where they sit, and the backend a model runs
   on is implied by its name. Adding GGUF and load-time options as more flags
   would make that worse.
4. **Cancelling is undocumented.** Nothing says that closing a request is
   how to cancel it. The one route named "cancel" ends every request on a
   model, other apps' requests included.

## Goals

- Replace the per-model flags of `agency local serve` with a JSON config
  file checked by a zod schema. The same model entry is used by the file,
  by `serve()`, and by the load route.
- Load a model into a running server, and stop one, over HTTP and from
  `serve()`'s handle.
- Serve GGUF chat models next to MLX ones, behind the same port.
- Document how one app cancels one request, and pin it with a test.

## Non-goals

- **A background service.** Starting the server at login, or "use the
  running server, or start one", is for later. `agency local serve` still
  runs in a terminal, or in the app that calls `serve()`.
- **Our own queue.** `mlx_lm.server` and `llama-server` each queue
  requests themselves.
- **GGUF embedding models, GGUF drafts, `--vlm` for GGUF.** Chat only.
- **Removing a model from the list.** A loaded model stays listed until the
  server stops.
- **Reaching the admin routes from another machine.** They stay
  `127.0.0.1`/`localhost` only. That is wanted: a laptop on the tailnet can
  use a Studio's models but can't load or stop them.
- **Perry.** Perry's screens for servers are a separate spec. Perry's own
  GGUF keeps running inside Perry.
- **A switch that sends `--local <gguf>` to a server.** See Approaches.

## Anti-goals

- **One app stopping another app's reply.** No new route may end or stop
  requests the caller didn't make. This is why unload refuses a busy
  model.
- **An install for people who don't serve GGUF.** `llama-server` is looked
  for only when a GGUF model is served.

## Approaches

### Running a GGUF model on the server

- **(A) llama.cpp's own `llama-server`, one process per model, behind the
  front door.** It's what `mlx_lm.server` already is for MLX. It speaks
  the OpenAI format, does tool calls and JSON schemas, runs several
  requests at once, and stops a request whose client leaves. The cost is
  an install (`brew install llama.cpp`), like the Python that MLX needs.
- **(B) A small Node server over node-llama-cpp,** which Agency already
  uses in-process. Nothing new to install, and replies match today's
  in-process GGUF. But Agency would write the OpenAI format, tool calls,
  streaming and queueing itself.

**Chosen: (A).** Serving GGUF is for people running a shared server, and
they can install one program. (B) is a lot of new code to get what
`llama-server` already does. node-llama-cpp ships only a library
(`@node-llama-cpp/mac-arm64-metal` has dylibs and no `llama-server`), so
(A) needs the separate install.

### How an app asks for a GGUF model on the server

- **(1) No change on the app side.** A served GGUF model is called the way
  a served MLX model is: provider `mlx`, the server's address
  (`client.baseUrl.mlx`), and the name in `/v1/models`. "mlx" then means
  "the local server", whatever runs behind it.
- **(2) A switch** (`client.local.useServer`, or `--local <name> --server`)
  that sends a GGUF model to the server instead of loading it in-process.

**Chosen: (1).** No new code, and each app already chooses its model.
`--local <gguf>` keeps loading the model in-process. Renaming the `mlx`
provider would touch smoltalk and the `agency.json` key that `agency agent`
shares, which costs more than the odd name. The docs say plainly that the
`mlx` provider reaches any model on the server.

### How a person says what to serve

- **(i) Keep flags for everything,** and add `--backend` and the GGUF
  options. `serveArgv.ts` is already 234 lines of rules about which flag
  belongs to which model: `--draft` applies to the model before it,
  `--lazy` names a model itself, `--vlm a --lazy a` gets merged. You can't
  see any of that by reading the command, and each new option makes it
  worse.
- **(ii) Names on the command line, everything else in a JSON file.**

**Chosen: (ii).** The person who decided it is the only user, so this
breaking change is acceptable. Agreed on 2026-12-01: a top-level object
(server settings plus `models`) rather than a bare array. The entry says
which backend runs a model with the existing words, `backend` and `vlm`,
rather than a new `engine` (the architecture review, same day).

## Design

### 1. The serve config

**The command:**

```
agency local serve gemma-4 qwen3.5-2b      # serve these, all loaded at startup
agency local serve --file serve.json       # anything more
agency local serve                         # the picker, as today
```

The command line keeps only these:
- the model names;
- `--file <path>`;
- `--port`, which overrides the file's `port`;
- `--log-prompts` and the CLI's `--verbose`.

The flag is `--file`, not `--config` as first written: the whole CLI
already has `-c, --config <path>` for an agency.json, and commander refuses
a second `--config` on `serve` (found while building).

Names and `--file` together are refused (my call): one place says what
is served.

**Removed from the command line:** `--lazy`, `--draft`, `--draft-tokens`,
`--vlm`, `--embedding`, `--speech`, `--image`, `--max-tokens`,
`--reasoning-budget`, `--hedge-limit`, `--repeat-limit`,
`--limit-answers`, `--prefill-step`, `--python`. The Python to use is set
where it already can be, `client.mlx.python` in `agency.json` or
`AGENCY_MLX_PYTHON`, not in the serve file. `serveArgv.ts`'s grouping
(`groupServeArgv`, `optionsByModel`, `NAMING_FLAGS`, `valueFlagsOf`,
`argvAfterServe`) goes away with them. A name on the command line is a
model entry with nothing but `model`.

**The file:**

```json
{
  "port": 8080,
  "maxTokens": 16384,
  "models": [
    "qwen3.5-2b",
    { "model": "qwen3-coder-30b-a3b-mlx", "reasoningBudget": 8000 },
    { "model": "unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M", "backend": "llama-cpp", "lazy": true },
    { "model": "some-vision-chat-mlx", "vlm": true },
    { "model": "mlx:org/embedder", "kind": "embedding" },
    { "model": "big-model-mlx", "draft": "small-model-mlx", "draftTokens": 3 }
  ]
}
```

**The schema** (zod 4, in its own file under `lib/local/`; `.strict()`, so
a misspelt key is an error, not ignored):

| Server field | Type | Default |
|---|---|---|
| `port` | int 0–65535 | none in the schema: the command line uses 8080, and `serve()` any free port, as today |
| `maxTokens` | int > 0 | 16384 |
| `logPrompts` | bool | false |
| `models` | array of a name or a model entry, at least one | — |

| Model field | Type | Means |
|---|---|---|
| `model` | string | any name `agency local` takes |
| `kind` | `chat` `embedding` `speech` `image` `vision` | only when the files don't say |
| `backend` | `mlx` `llama-cpp` `diffusers` | optional; see below |
| `vlm` | bool | a chat model on mlx-vlm, so it reads images, as `--vlm` was |
| `lazy` | bool | load on first request, stop when idle and memory is short |
| `draft`, `draftTokens` | string, int > 0 | as `--draft` and `--draft-tokens` were |
| `reasoningBudget`, `hedgeLimit`, `repeatLimit` | int ≥ 0 | as the flags were, now per model |
| `limitAnswers` | bool | as the flag was, now per model |
| `prefillStep` | int > 0 | as the flag was, now per model |

The field is `model`, not `name` as in the first sketch (my call). It's the
word the OpenAI request, `/v1/models`, the status list and every route use.

The settings that were server-wide (the reply limits, `prefillStep`) are
now per model. They only ever applied to mlx-lm chat models, and they go
to each model's own process (`ChatServerSettings`).

**`backend`** is the word `agency local list` already shows, with the
existing `Backend` type's values (`lib/stdlib/modelBackend.ts`). It's
optional and is read from the model when left out. Writing it says in the
file which backend runs a model. A backend that contradicts the files
(`llama-cpp` for an MLX repo, `mlx` for a `.gguf`) is refused, naming the
backend the files need. With `vlm`, a chat model runs on mlx-vlm instead of
mlx_lm, the one real choice; `vlm` needs backend `mlx`. The startup banner
shows each model's backend, as `agency local list` already does. Catalog
names stay one set of files each. A name that means "this model on
whichever backend" is a bigger catalog change and out of scope.

**Checks beyond the schema**, each with a message naming the model:
- a field the model's backend or kind doesn't take (`draft` on a GGUF or
  non-chat model, `vlm` on anything but an MLX chat model, reply limits on
  anything but an mlx_lm chat model);
- the same model twice;
- `draftTokens` without `draft`.

Today's `flagsNobodyTakes` and `joinLazyPairs` go away: the first because
a setting now sits on the model it's for, the second because a model is
named once.

**Errors** print the zod path: `models[2].backend: Invalid option:
expected one of "llama-cpp"|"mlx"|"diffusers"`. A model given as a relative
path is taken from the file's folder, as `adaptersDir` is from
`agency.json`'s.

**Messages that print a command.** About ten messages in `lib/` tell the
person to run `agency local serve --embedding X` and the like, and the 404
prints `Start it with: agency local serve …`. Each one changes:
- to a plain `agency local serve X`, now that the kind is read from the
  model; or
- to the config entry that does it, such as `{"model": "X", "kind":
  "embedding"}`, when a plain name can't.

**`serve()`** takes the same thing: `serve(config, options)`, where
`config` is the file's shape (`z.input` of the schema, so a bare string in
`models` type-checks), parsed at run time. Its options keep `log` and
`python`. An app that calls `serve()` may have no `agency.json`, so it can
still name its Python. Only the serve file leaves `python` out. `ServedModel`
becomes the model entry's type, inferred from the schema. The
`ServeTarget` type goes: `serveTargets` takes the entries themselves, so
there's one type for a model to serve and still one way into the server.
`ServeSettings` keeps its name and loses the fields that moved to the
entry.

### 2. Loading a model

**Route.** `POST /v1/agency/load`, admin rules (local host,
`content-type: application/json`).

```json
{ "model": "qwen3-coder-30b-a3b-mlx" }
{ "model": "mlx:org/repo", "kind": "embedding" }
{ "model": "some-vision-chat-mlx", "vlm": true }
{ "model": "qwen3-coder-30b-a3b-mlx", "reasoningBudget": 4000 }
```

The body is a chosen subset of the model entry, picked from the same
schema (`.pick`, still `.strict()`): `model`, `kind`, `backend`, `vlm`,
`reasoningBudget`, `hedgeLimit`, `repeatLimit`, `limitAnswers`,
`prefillStep`. Anything else, `lazy` and `draft` included, is a 400. A new
field added to the entry later reaches HTTP only when someone adds it to
this list on purpose. A model loaded over HTTP is always lazy, and a draft
is only for the app that owns the server.

**Names.** Every route and handle method that takes a model (load,
unload, cancel) takes either of two names (my call):
- a name `/v1/models` lists, matched first, as it is;
- any name `serve` takes, resolved to its served name.

So `unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M`, which `_resolveModel` can't
resolve, works because it is listed. And `z-image-turbo` works because it
resolves to `Tongyi-MAI/Z-Image-Turbo`. Every answer names the served name.
This also makes the example in `docs/site/guide/using-local-models.md`
(around line 684) true: today `server.load("z-image-turbo")` throws "not
served". Fix that example's `status()` output, which shows the catalog
name where the served name appears.

**What it does:**

1. Look the name up (see Names). A name `serve` would refuse gets a 400
   with `serve`'s message.
2. If it is served already, load it (`pool.load`). A model that is ready
   answers at once. Only the fields the load sets are compared. A field it
   leaves out matches whatever the model is served with, so `{"model":
   "x"}` always matches. `kind`, `backend` and `vlm` are compared with
   what the model was served as (its planned kind and runtime), since the
   served entry may have left them to the files. The other fields are
   compared with the served entry. A mismatch (say `"vlm": true` for a
   model served on mlx_lm, or another reasoning budget) is a 409 naming how
   it is served (my call). Load never changes how a model is served.
3. Otherwise add it: plan it, add the plan to the pool and to the front
   door's list, then load it.
4. Answer when the load ends: `200 {"model": "<served name>", "state":
   "ready"}`, or the failure with the status the pool's refusal maps to.
   Loading takes from seconds to minutes. The caller sets its own timeout.

Every failure is a `PoolRefusal`. `RefusalReason` gains `invalid` (400: a
bad entry, or a name `serve` refuses) and `conflict` (409), and
`STATUS_FOR_REFUSAL` maps them. There's no separate result type for loads.
The route answers with the mapped status, and the handle lets the refusal
throw.

A request for the model that arrives while it loads waits for the load, as
it does for a lazy model today.

**An add is a load from its first moment.** This has to be built. The
pool's queue runs loads one after the other. A model that is listed but
`stopped` while its load waits in the queue would be refused, if pinned,
or loaded twice, if lazy. So `pool.add` puts the record straight into
`loading`, with its `loaded` promise, and queues the load in the same
call. A request or a second load then waits on `loaded`, as for any
loading model. A first load that fails removes the record inside the same
queued job, before any other job sees it. `loadRecord` checks that its
record is still in the pool before it spawns. `add` refuses with
`stopping` while the server shuts down, as `load` does.

**A model added by the route is lazy.** It's loaded now, and like any lazy
model it can be stopped while idle when another lazy model needs the
memory. Its next request then loads it again. So no app can pin memory
that other apps need.

**A first load that fails takes the model back off the list.** A typo or a
broken download shouldn't leave a dead name in `/v1/models`. A model that
loaded once and failed later stays listed, as any model does today.

**Runtime checks happen at load time.** `serve` checks Python's modules
for the kinds it plans, at startup. A model added later needs the same
check for its kind before it starts: `mlx_lm` for an MLX chat model,
`llama-server` for a GGUF one, and so on.

**`default_model` keeps its rule** (my call): it names the one served model
while exactly one is served, and nothing once there are more. On a shared
server, loading a second model therefore ends `default_model` for clients
that use it. Document this. A client of a shared server names its model.

**Memory.** The same `makeRoom` as a lazy model's first request. If it
still doesn't fit, the answer is the `not-enough-memory` refusal (503),
and the model goes back off the list.

**The 404 for a model that isn't served** keeps the `serve` command and
adds the load route as a second way.

**The handle.** `ServeHandle.load` takes a name or a model entry, adds a
model it doesn't serve through the same code as the route, and resolves
with the served name. It honours every field of the entry, `lazy`, `draft`
and `draftTokens` included (my call). The app that owns the server
may pin a model, so Perry's own server can keep the model it loaded. A
model added with no `lazy` is pinned, as at startup. `models` becomes a
getter, so it is always current and no caller changes.

### 3. Unloading a model

**Route.** `POST /v1/agency/unload`, admin rules.

```json
{ "model": "qwen3-coder-30b-a3b-mlx" }
```

- Not served: 404, with the same message as a request for it.
- Busy: 409, saying how many requests. The caller tries again later. This
  route never ends someone's request. Busy means the front door has a
  request for the model in `inProgress`, or the model is `loading`.
  `inProgress` counts a request from the moment it arrives, including one
  waiting in the pool's queue behind another model's load. The pool's
  `requestsInProgress` counts it only once it holds the model, so it isn't
  enough.
- Otherwise `pool.unload`, then `200 {"model": "...", "state":
  "stopped"}`.

The model stays listed. What happens next is today's pool behaviour:
- a lazy model, including every model added by load, loads again on its
  next request;
- a model named at startup without `--lazy` is refused (503, "not loaded")
  until something loads it.

A request can arrive between the busy check and the stop. It then fails as
a cancelled request does. Making the check and the stop one step isn't
worth the work: this route is for freeing memory, not for running under
load.

Every load and unload runs on the pool's one queue. So an unload, or
another app's lazy load, waits behind a load of a large model in progress.
That is today's behaviour, and the load route makes it common. The docs
say so: an unload can take as long as a load in progress.

`ServeHandle.unload` keeps its behaviour, with no busy check. The app that
owns the server decides.

### 4. Cancelling one request

No new code. Closing a request already cancels it alone (see "What already
works").

- Document it in `docs/site/cli/local.md`: to cancel one request, close
  it. Agency runs do this when they are cancelled. `POST
  /v1/agency/cancel` ends every request on a model and is for the person
  running the server.
- Add a front-door test: two requests on one model, the first client
  closes, and the second request finishes. No test covers this today. The
  closest, "closes upstream when the stream client disconnects" in
  `mlxServer.test.ts`, has one request.
- Known gap, documented and not fixed: a vision chat on mlx-vlm that isn't
  streamed keeps generating after its client leaves ("A reply you gave up
  on keeps running" in `docs/dev/llm/mlx-local-models.md`).

### 5. GGUF models on the server

**What is accepted.** A GGUF chat model, named any way `agency local`
names one: a catalog name, an alias, an `hf:` URI, or a `.gguf` path. It
can be named on the command line, in the config file, in `serve()`, or to
the load route. Its backend is `llama-cpp`. The picker (`serveChoices`)
offers downloaded GGUF chat models too. `serve` never downloads: a GGUF
model that isn't downloaded is refused with the download command. Watch
for `_registerLocalModel`, which downloads. Resolving for `serve` must use
a lookup that doesn't.

**What is refused** (the checks in part 1), each with a message: a GGUF
model of another kind, and `draft`, `vlm`, `backend: "mlx"`, the reply
limits or `prefillStep` on a GGUF entry. `maxTokens` applies, because the
front door enforces it.

**The process.** A third chat runtime beside `mlx-lm` and `mlx-vlm`: the
program `llama-server`, started as

```
llama-server -m <file> --host 127.0.0.1 --port <internal> --jinja
```

plus a context size and a number of parallel slots. `--jinja` uses the
model's own chat template, which tool calls need. The runtime's `flags`
in `CHAT_RUNTIMES` is `[]`, so it takes no reply limits, `prefillStep` or
`draft`. The entry checks read that table.

**Finding `llama-server`.** `client.llamaCpp.server` in `agency.json`,
then `AGENCY_LLAMA_SERVER`, then `llama-server` on `PATH`. It's a setting
for the machine, so it lives with `client.mlx.python` and not in the serve
file. If none is found,
the message says `brew install llama.cpp`. Agency doesn't install it.
Record the version it was tested with in the dev doc, as for mlx-lm.

**Readiness.** `GET /health` on the internal port: 200 once the model is
loaded, 503 while it loads. `waitUntilLoaded` fails on any non-2xx answer
today, so for this runtime it must retry on 503 as it does on a closed
port.

**Fields only mlx-lm reads.** Apps reach a served GGUF model through the
`mlx` provider, so `withLocalDefaults` shapes their requests for mlx-lm.
A request rule for the llama-server runtime (a `RequestRules`, as
`MLX_VLM_RULES` is for mlx-vlm) handles each field (my call):

- `temperature`, `top_p`, `top_k`, and `chat_template_kwargs`
  (`enable_thinking`): `llama-server` reads these. Pass them through.
- `hedge_limit`, `repeat_limit`, `limit_answers`: drop them. They are
  sent only when an app sets `replyLimits`. In-process GGUF already drops
  `replyLimits` (`withLocalDefaults`'s llama-cpp branch), so a served GGUF
  model behaves the same. Refusing them, as mlx-vlm does, would break an
  app whose one setting serves both MLX and GGUF models.
- `reasoning_budget`: pass it through if `llama-server` reads it per
  request (see Not checked yet), otherwise drop it.
- `reasoning_effort`: pass it through. The chat template reads it.

**The model card's sampling.** `localSamplingFor` finds a catalog entry
by served name. For an `hf:` entry it must also match `org/repo:QUANT`, or
a served GGUF model gets the default sampling instead of its card's.

**Stopping with the server.** Each Python model server watches a pipe and
exits when Node goes (`exit_when_parent_goes`). `llama-server` doesn't.
Start it through a small Node wrapper. Node is always there; Python may
not be. The pool stops a model by signalling the process it spawned, which
is now the wrapper. So the wrapper:
- kills `llama-server` when its own standard input closes (Agency died);
- on SIGTERM or SIGINT, sends the same signal to `llama-server`, and exits
  only after `llama-server` exits, with its code. Otherwise the pool would
  count the memory as free while `llama-server` still holds it.

SIGKILL can't be caught. `stopAll` sends it after a 5-second grace, and
then `llama-server` keeps running. The dev doc records this as known.

**Python stays one check at startup.** `ChatRuntimeSpec.modules` stays,
and is `[]` for llama-server. `checkPython` with no modules runs no
Python, so a server with only GGUF models needs none. `llama-server` is
looked for separately, when any planned model uses it.

**The readiness probe is the runtime's.** It goes on `ChatRuntimeSpec`, as
`rules` and `stopsOnClose` are, and is carried on `ModelPlan`, so
`waitUntilLoaded` can use `GET /health` with a retry on 503 for
llama-server.

**The served name.** A model found through Hugging Face is served as its
`hf:` URI without the prefix: `org/repo:QUANT`, or for a file-form URI
`org/repo/file.gguf` (the catalog has one,
`hf:prism-ml/Ternary-Bonsai-2.5-27B-GGUF/Ternary-Bonsai-2.5-27B-Q2_0.gguf`).
So the name is the same on every machine, as an MLX repo id is. A loose
`.gguf` file is served by its absolute path. An `https:` URL is refused,
with a message saying to download it and serve the file (my call): it has
no name that would match across machines. `_mlxServedName` (and `mlxServedName` in
`std::agency/local`) gives this name for a GGUF model too. `default_model`
works as it does for MLX.

**Memory.** The existing estimate: size on disk plus 1 GB. A long context
can need more for its cache. Write that down as known, and don't
estimate it.

**What doesn't carry over from in-process GGUF.**
`client.llamaCpp.chatWrapper` and `client.llamaCpp.draftModel` are
node-llama-cpp settings and don't apply. The served model uses its own
template.

### 6. Apps calling the server

Nothing changes in smoltalk or in `resolveLocalRunFlag`. An app calls a
served model, MLX or GGUF, with provider `mlx`, the server's address, and
the served name. `docs/site/guide/using-local-models.md` shows this for a
GGUF model and explains the name.

## Docs to update

- `docs/site/cli/local.md`: the new command line, the config file and
  its fields, the load and unload routes, GGUF in `serve`, how to cancel
  one request. Every example that uses a removed flag moves to a config
  file.
- Every other page that shows `agency local serve` with a removed flag:
  `guide/image-generation.md`, `packages/lora/index.md`. The stdlib pages
  are generated: change the doc comments in `stdlib/image.agency` (the only
  one that uses a removed flag) and regenerate.
- `docs/site/guide/using-local-models.md`: sharing one server between apps,
  and a served GGUF model. Put these in the guide's serve section, not near
  the top: most readers use one model in one app.
- `docs/dev/llm/mlx-local-models.md`: a section on adding a model at run
  time (pool and front door), the llama-server runtime, the wrapper.
- The doc comments on `ServeHandle`, `ServedModel` and `serve()`.
- `agency.json`'s schema and docs: `client.llamaCpp.server`.
- The changelog is written at release. Each PR's description states its
  breaking changes.

## Tests

Unit tests with the existing fakes (`PoolDeps`, `ServeDeps`):

- Config: a good file parses; a misspelt key, a wrong type and an unknown
  backend each fail with their path; a string in `models` is an entry; a
  relative path is taken from the file's folder; `--port` overrides;
  names with `--file` are refused; the checks beyond the schema; the
  backend is read from the files, and a contradicting one is refused.
  The tests of `serveArgv.ts` go with it.

- Load: a new model is added and served; an already-served one loads; a
  ready one answers at once; a served name and a catalog name both work; a
  name `serve` would refuse gets a 400; another runtime for a served model
  gets a 409; two loads of one new model make one process; a first load
  that fails removes the model; `not-enough-memory` gives a 503 and
  removes it; admin rules apply. The handle honours `lazy` and `draft`.
- The llama-server request rule: what passes through and what is
  dropped. A served GGUF model gets its card's sampling.
- The front door serves an added model, and `/v1/models` and the status
  list it.
- Unload: 404, 409 while busy, 200; afterwards a lazy model loads on its
  next request and a startup model is refused.
- Cancel: closing one request leaves another on the same model running.
- GGUF: the served name; the order for finding `llama-server`; its
  arguments; the refusals; the picker includes GGUF chat models.

One live test, skipped without `llama-server` on the machine, that serves
a small catalog GGUF model and makes one chat request, one with tools, and
one with a JSON schema.

## Not checked yet

The builder checks these against `llama-server` before relying on them:

- It stops generating when its client leaves, both streamed and not. If
  not streamed doesn't, `stopsOnClose` says so, as for mlx-vlm.
- It accepts any `model` string in a request when it runs one model.
- Whether it reads `reasoning_budget` per request, or only as a startup
  flag.
- It honours `tool_choice: "none"` together with `response_format`. That
  is the second request smoltalk's `mlx` client makes when a call has both
  tools and a format.
- Its default parallel slots, and how they split the context. Pick
  defaults that don't shrink one request's context to a quarter without
  saying so.
- How much it logs, and whether that needs filtering for the request log.

## Left to the builder

- Where the pool's "add a plan" lives, and how the front door reads the
  list each time instead of keeping a copy.
- The exact status codes for the load route's failures, within the
  existing `STATUS_FOR_REFUSAL` table.
- The context size and slot count passed to `llama-server`.
- The wrapper's file name and where it lives.
- Splitting this into PRs. The order: the config (it defines the model
  entry the rest reuses), then load/unload with the cancel test and
  docs, then GGUF.

## For Perry, later

Not part of this work, recorded so the Perry spec can build on it:

- Perry's server list reads `/v1/models` from any server, and
  `/v1/agency/status` only from This Mac.
- A served GGUF model's name (`org/repo:QUANT`) maps to a catalog entry
  the way an MLX repo id does.
- Load and Unload buttons are possible for This Mac only.
- Perry starting its own server (ADI-393) can use `serve()` and its
  handle's `load`. Perry's engine doesn't call `serve()` today, so the
  breaking change to `serve()` costs Perry nothing.
