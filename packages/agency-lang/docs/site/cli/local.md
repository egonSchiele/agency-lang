---
title: local
description: Documents the `agency local` command, which downloads, lists, aliases, and removes local models. GGUF models run through the `llama-cpp` provider; MLX models run in a server through the `mlx` provider.
---

# local

Use this to manage and run local models. There are two kinds:

- **GGUF models** run inside the Agency process through llama.cpp. Install `smoltalk-llama-cpp` once with `npm i -g smoltalk-llama-cpp` before downloading or running one. A GGUF chat model can also be served by `agency local serve`, so several apps share one copy: see "GGUF models on the server".
- **MLX models** run in a server on a Mac with Apple Silicon. `agency local serve` starts that server for you and puts one port in front of it. You need a Python 3.11 or newer with `mlx-lm` installed, and `mlx-audio` as well for speech models. Agency does not install Python.

Every model has a **backend**, `llama-cpp` or `mlx`. The name you type says which it is:

| You type | Backend |
|---|---|
| a curated name such as `qwen3.5-2b` | from the catalog entry |
| `hf:org/repo:Q4_K_M` or a `.gguf` path | `llama-cpp` |
| `mlx:org/repo` or `mlx:org/repo@revision` | `mlx` |
| a directory holding `config.json` and `.safetensors` files | `mlx` |

```bash
agency local download                     # pick a model from the catalog interactively
agency local download qwen3.5-2b          # curated name, alias, hf: URI, or .gguf path
agency local list                         # the catalog, with each model's kind and backend, downloaded models marked
agency local list -l                      # ...and each model's description
agency local list --kind image            # one kind: chat, embedding, speech, image, vision, or controlnet
agency local remove my7b                  # remove the alias, keep the files
agency local remove my7b -f               # remove the alias and delete the files
agency local resolve my7b                 # show the backend and what a name/alias maps to

agency local alias add my7b hf:Qwen/Qwen2.5-7B-Instruct-GGUF:Q4_K_M
agency local alias add coder /models/mlx-community--Qwen3-Coder-Next-4bit   # an MLX model directory
agency local alias list                   # curated + your aliases, with descriptions
agency local alias remove my7b
```

The agent and `agency run` have shortcuts for the common case:

```bash
agency agent --local qwen3.5-2b           # download (if needed) + run the agent locally
agency run --local qwen3.5-2b my.agency   # download (if needed) + run a program locally
agency run --local coder my.agency        # an MLX model: needs `agency local serve coder` running
```

The agent's `--local` runs the local model as the chat model, so every subagent stays local too; it ignores `--model`. On `agency run`, `--local` and `--model` are mutually exclusive. See the [local models guide](/guide/using-local-models) for a walkthrough.

### Running an MLX model

An MLX model is a Hugging Face repo of `.safetensors` files, such as `mlx-community/Qwen3-Coder-Next-4bit`. Agency runs it in a separate process, which `agency local serve` starts:

```bash
# Terminal 1.
agency local download mlx:mlx-community/Qwen3-Coder-Next-4bit
agency local serve mlx:mlx-community/Qwen3-Coder-Next-4bit

# Terminal 2.
agency run --local mlx:mlx-community/Qwen3-Coder-Next-4bit my.agency
```

Serving needs a Python with `mlx-lm` installed. Agency looks for it at `client.mlx.python` in `agency.json`, then `AGENCY_MLX_PYTHON`, then `~/.agency-agent/mlx-env/bin/python`. (`serve()` from `agency-lang/local` also takes a `python` option.) When it cannot find one, it prints the commands to create that environment:

```bash
python3.12 -m venv ~/.agency-agent/mlx-env
~/.agency-agent/mlx-env/bin/pip install mlx-lm==0.31.3 llguidance==1.8.0
```

Serve and run must name the model the same way, which is the string `agency local resolve` prints: the repo id for an `mlx:` URI, or the directory path for a directory alias. A request naming a model the server was not started with gets a 404 that says how to start it.

The server listens on `http://127.0.0.1:8080/v1` by default. For another port, pass `--port` and set `MLX_BASE_URL` or `client.baseUrl.mlx` in `agency.json` to match.

A Hugging Face cache directory works as is, and you can name either the repo folder or one snapshot inside it:

```bash
agency local serve /Volumes/models/hf/hub/models--mlx-community--Qwen3.8-27B-4bit
agency local serve /Volumes/models/hf/hub/models--mlx-community--Qwen3.8-27B-4bit/snapshots/3e6447f0
```

The repo folder resolves through its `refs/main` to the snapshot that ref names; with no ref and one snapshot, that snapshot is used; with several and no ref, Agency lists them and asks you to name one. A snapshot's entries are symlinks into `blobs/`, and Agency follows them for this one check.

Use `--model-dir` to point the whole `local` command at another directory for one run — your own models directory, or somebody else's Hugging Face cache:

```bash
agency local --model-dir /Volumes/models/hf/hub list
agency local --model-dir /Volumes/models/hf/hub serve      # a picker over everything there
```

It takes precedence over `AGENCY_MODELS_DIR` and `client.modelsDir`, and applies to `list`, `download`, `serve` and `remove` alike. Agency reads a Hugging Face cache but never writes one: `agency local download --model-dir <hub>` puts the model in Agency's own layout beside it, and `agency local remove -f` refuses a cache model, since deleting a snapshot of symlinks would leave the bytes in `blobs/` behind.

### Naming a model

The `mlx:` prefix names a model by its Hugging Face repo id, wherever its files are — Agency's models directory, or a Hugging Face cache. `agency local serve mlx:mlx-community/Qwen3.8-27B-4bit` serves it under that repo id, whichever layout holds it, and `agency run --local mlx:mlx-community/Qwen3.8-27B-4bit` sends the same name. If you already have the model, the prefix is optional: a bare `mlx-community/Qwen3.8-27B-4bit` works too. It is required only for a model you have not downloaded yet, which is why messages print that spelling.

To download one, use its `mlx:` URI. The download runs as parallel byte-range requests, resumes if interrupted, and verifies each file: against the SHA-256 Hugging Face publishes for large (LFS) files, and by size for small plain files such as `config.json`:

```bash
agency local download mlx:mlx-community/Qwen3-Coder-Next-4bit
agency local download mlx:mlx-community/Qwen3-Coder-Next-4bit@7b9321e   # a pinned commit
```

### Serving models

`agency local serve` starts the servers for you and puts one port in front of them:

```bash
agency local serve                                     # pick from what you have downloaded
agency local serve mlx:mlx-community/Qwen3-Coder-Next-4bit coder
agency local serve --port 8080 --verbose coder         # ...and log every request and reply in full
agency local serve --file serve.json                   # anything more: see "The serve config"
```

The command line takes model names, `--file`, `--port`, `--max-context`, and `--log-prompts` (or the CLI's `--verbose`). Each model named on it is loaded at startup. Everything else about a model, such as loading it on demand, a draft, or its reply limits, goes in a serve config file. Names and `--file` cannot be given together.

Models that are not chat models answer a different route and run a different program. `serve` reads each model's kind from the catalog, the download's record, or its files, so they are named like any other:

```bash
agency local serve coder qwen3-embedding-4b-mlx   # chat, and /v1/embeddings
agency local serve qwen3-tts-mlx orpheus-3b-mlx   # /v1/audio/speech
```

A speech model needs `mlx-audio` in the same Python:

```bash
~/.agency-agent/mlx-env/bin/pip install mlx-audio==0.5.4
```

Speech answers `POST /v1/audio/speech` in the OpenAI shape, returning WAV or raw PCM:

```bash
curl -s http://127.0.0.1:8080/v1/audio/speech -H 'content-type: application/json' \
  -d '{"model": "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit", "input": "Hello there.", "instructions": "Calm."}' \
  -o hello.wav
```

The catalog knows which models are which, so a config entry that gives `qwen3-tts-mlx` the kind `embedding` is refused before anything loads, naming the command that works. Some models load a second repo by name: `agency local download orpheus-3b-mlx` fetches its audio decoder as well, which is what lets it start with no network.

A model that does not fit in memory beside the others can be served on demand with `"lazy": true`:

```json
{
  "models": [
    "florence-2",
    { "model": "z-image-turbo", "lazy": true },
    { "model": "flux2-klein-9b", "lazy": true }
  ]
}
```

This serves three models. `florence-2` loads before the port opens and stays loaded, as every model does unless it is lazy. The two image models load on the first request that names each of them, and that request waits for the load. When a lazy model does not fit, the server stops the lazy model that has been idle longest to make room. A model that is not lazy is never stopped for one that is. All three names appear in `GET /v1/models` as soon as the port opens, and `GET /v1/agency/status` says which are loaded.

### The serve config

`agency local serve --file serve.json` reads what to serve from a JSON file, and `serve()` in `agency-lang/local` takes the same object. Unknown keys are errors, each reported with its path, such as `models[2].backend`.

```json
{
  "port": 8080,
  "maxTokens": 16384,
  "models": [
    "qwen3.5-2b",
    { "model": "qwen3-coder-30b-a3b-mlx", "reasoningBudget": 8000 },
    { "model": "some-vision-chat-mlx", "vlm": true },
    { "model": "mlx:org/embedder", "kind": "embedding" },
    { "model": "big-model-mlx", "draft": "small-model-mlx", "draftTokens": 3 }
  ]
}
```

| Server field | Type | Default |
|---|---|---|
| `port` | int 0–65535 | `--port`, else 8080 on the command line; any free port from `serve()` |
| `maxTokens` | int > 0 | 16384: the longest reply the server allows |
| `maxContext` | int > 0 | `--max-context`; none: each GGUF model gets as much context as fits in memory |
| `logPrompts` | bool | false |
| `models` | names or model entries, at least one | — |

| Model field | Type | Means |
|---|---|---|
| `model` | string | any name `agency local` takes; a path starting with `./` or `../` is taken from the file's folder |
| `kind` | `chat` `embedding` `speech` `image` `vision` | only when the files don't say |
| `backend` | `mlx` `llama-cpp` `diffusers` | optional; read from the model when left out, and refused when it contradicts the files |
| `vlm` | bool | a chat model on mlx-vlm, so it reads images |
| `lazy` | bool | load on its first request, and stop it when idle and memory is short |
| `draft`, `draftTokens` | string, int > 0 | a smaller model of the same family that drafts tokens for this one, and how many it guesses at a time (default 4) |
| `reasoningBudget`, `hedgeLimit`, `repeatLimit` | int ≥ 0 | the reply limits for this model; 0 turns one off |
| `limitAnswers` | bool | watch answers for loops too, not only thinking |
| `prefillStep` | int > 0 | tokens of prompt read per pass (default: 2048, 4096, or 8192 by the machine's memory) |
| `maxContext` | int > 0 | the most context this GGUF model gets, over the server's `maxContext` |

A field the model's program does not take is refused, naming the model: `draft` and the reply limits are for a chat model on mlx_lm, `vlm` for an MLX chat model, and `maxContext` for a GGUF model. A model named twice, even under two spellings, is refused. The Python to serve with is a setting for the machine, so it is `client.mlx.python` in `agency.json`, not a field here.

The decision whether a model fits is an estimate: its size on disk, plus 4 GB for an image model or 1 GB for any other kind, against the memory available now less a small reserve. `AGENCY_ALLOW_MEMORY_OVERCOMMIT=1` loads a lazy model even when the estimate says no, for a machine where it is too cautious.

Five routes under `/v1/agency/` are about the server itself. Each POST takes `content-type: application/json`, and all five answer requests made to `127.0.0.1` or `localhost` only, so an app on another machine can use the models but not manage them. A route that takes a model takes the name the server lists it under or any name `serve` takes, such as a catalog name.

| Route | What it does |
|---|---|
| `GET /v1/agency/status` | each model's state, error, requests in progress, and when it was last used |
| `POST /v1/agency/load` | loads a model, adding it when it is not served, and answers `{"model": "<served name>", "state": "ready"}` once it is ready |
| `POST /v1/agency/unload` | stops a model's process to free its memory, and answers `{"model": ..., "state": "stopped"}` |
| `POST /v1/agency/cancel` | ends every request running on a model, other apps' requests included |
| `POST /v1/agency/shutdown` | stops the server, which then exits as it does on Ctrl-C |

The body of a load is one model entry of the serve config, with only `model`, `kind`, `backend`, `vlm`, the reply limits, and `prefillStep`; `lazy` and `draft` are refused. A model loaded this way is lazy, so when memory runs short and it is idle, another lazy model can stop it, and its next request loads it again. A load of a model the server already serves answers once it is ready, and a load that asks for it another way than it is served (`"vlm": true` for a model on mlx_lm, another reasoning budget) gets a 409. A model whose first load fails is not listed. The load goes on if the caller hangs up. Loading takes from seconds to minutes, so give the request a long timeout.

An unload never ends a request. While the server has a request for the model, even one waiting for another model to load, or while the model loads, it answers 409 and the caller tries again later. The model stays listed: a lazy one loads again on its next request, and one named at startup is refused (503) until something loads it. A request that arrives while an accepted unload waits its turn is not handed the model it is about to stop: for a lazy model it waits and gets a fresh load, and for one named at startup it is refused (503).

Every load and unload runs one at a time, so an unload, or another app's lazy load, waits behind a large model that is loading.

**Cancelling one request.** Close it. A request whose client goes away is stopped at its next token, and the others on the same model carry on. An Agency run does this when it is cancelled. The one exception is a vision chat (`vlm`) request that is not streamed, which runs to the end. `POST /v1/agency/cancel` is for the person running the server: it ends every request on the model.

**`default_model`** names the one served model while exactly one is served. On a server several apps share, loading a second model ends it, so a client of a shared server names its model.

### GGUF models on the server

A downloaded GGUF chat model is served like any other, by llama.cpp's own `llama-server`, one process per model behind the same port:

```bash
brew install llama.cpp                 # once: Agency does not install it
agency local download smollm2-135m
agency local serve smollm2-135m qwen3.5-27b-mlx
```

Agency finds `llama-server` at `client.llamaCpp.server` in `agency.json`, then `AGENCY_LLAMA_SERVER`, then on `PATH`, and looks for it only when a GGUF model is served. `serve` never downloads one: a GGUF model that is not downloaded is refused with the command that downloads it, and so is an `https:` URL. Only chat models are served this way. A GGUF entry takes no `draft`, `vlm`, reply limits or `prefillStep`, which are mlx_lm's own; `maxTokens` applies to it as to any model.

A GGUF model from Hugging Face is served under its `hf:` URI without the prefix, `unsloth/SmolLM2-135M-Instruct-GGUF:Q4_K_M` (or `org/repo/file.gguf` for a URI that names a file), so the name is the same on every machine. A loose `.gguf` file is served under its absolute path. An app calls it the way it calls an MLX model on the server: provider `mlx` and that name. `agency run --local <gguf>` still runs the model inside the program; it does not use a server.

Requests reach it shaped for mlx_lm. The sampling, `chat_template_kwargs` and `reasoning_effort` go through; mlx_lm's loop limits (`hedge_limit`, `repeat_limit`, `limit_answers`) and `reasoning_budget` are dropped, as in-process GGUF drops them. The model card's sampling is found by the served name, as for a GGUF model run in-process. A served GGUF model takes text only, and answers one request at a time; the others wait their turn.

**Its context.** llama.cpp reserves memory for a model's whole context when it loads. So `llama-server` starts with `--fit on`, which begins at the context in the model's file and lowers it until the model fits, `--fit-ctx 32768`, below which it moves layers to the CPU instead (the fixed context served GGUF models had before), and `--fit-target`, the memory to leave free. On a Mac, where the GPU shares memory with everything else, that margin is what llama.cpp counts as free on its GPU (`llama-server --list-devices`) less the memory actually available now, less the reserve the fit check above keeps, less what the config's models that have not loaded are estimated to need; elsewhere, llama.cpp's own 1,024 MiB. The server prints the context each model got, and `GET /v1/models/{model}` reports it as `contextWindow` (null until the model has loaded). A `maxContext` becomes `-c` and is used as given, even when it does not fit; then llama.cpp moves part of the model off the GPU, which on a Mac frees no memory. Use one to ask for less. A model added later through `POST /v1/agency/load` is not in the config, so nothing was kept for it; a ceiling on the GGUF model keeps its room. A `llama-server` without `--fit` is refused with a message to update llama.cpp.

`GET /v1/models/{model}` answers for any served model, on any address, as `/v1/models` does: `{"id": ..., "object": "model", "contextWindow": ...}`, or a 404 naming the served models. The id is the rest of the path, sent as it is or encoded, so `org/repo:QUANT` and an absolute path both work. For an MLX chat model, `contextWindow` is the `contextWindow` Agency knows for it (the catalog, or an alias in `agency.json`), and null when it knows none.

Image models run on diffusers rather than MLX. Any diffusers model is served as an image model:

```bash
agency local download z-image-turbo
agency local serve z-image-turbo                              # /v1/images/generations
```

An image model is named by a catalog name, a `diffusers:` URI such as `diffusers:Tongyi-MAI/Z-Image-Turbo`, or a directory holding `model_index.json`. It needs torch and diffusers in the same Python, and no MLX packages:

```bash
~/.agency-agent/mlx-env/bin/pip install torch==2.14.0 torchvision==0.29.2 diffusers==0.40.0 transformers==5.17.0 accelerate==1.15.0 sentencepiece==0.2.2 protobuf==7.36.2
```

Agency code calls it with `generateImageLocal` from `std::image`. On an M5 Ultra, `z-image-turbo` makes a 1024×1024 image in about 8 seconds and `chroma1-hd` in about 90. The catalog also has `qwen-image-2512`, for legible text inside an image, and `flux2-klein-4b`, a small model for Macs with less memory; neither has been timed yet.

An SDXL model, such as the illustration finetune NoobAI-XL, is named by its repo, and takes LoRA adapters you trained or downloaded. Put the `.safetensors` files in a folder and name the folder in `agency.json`:

```bash
agency local download diffusers:Laxhar/noobai-XL-1.1
agency local serve diffusers:Laxhar/noobai-XL-1.1
```

```json
{ "client": { "adaptersDir": "./adapters" } }
```

A request then asks for an adapter by its file name without the extension: `generateImageLocal("sketch, a cat on a chair", "diffusers:Laxhar/noobai-XL-1.1", lora: "sketch")` loads `./adapters/sketch.safetensors` the first time and keeps it. Only a request that names an adapter gets one. A file dropped into the folder is usable with no restart, and a file trained again is read again the next time a request names it. A relative `adaptersDir` is taken from the folder `agency.json` is in.

A ControlNet is downloaded into `client.controlnetsDir` rather than the models directory, since an image server loads it from there when a call names it: `agency local download controlnet-scribble-sdxl`, then `generateImageLocal(..., controlnet: "controlnet-scribble-sdxl", controlImage: "./pose.png")`. It is never served on its own.

Vision models find things in images rather than making them. Two are in the catalog: `wd14-tagger` describes a picture as booru tags, and `florence-2` finds the objects you name, tags, and captions. They are served the same way and called from `std::vision`:

```bash
agency local download wd14-tagger florence-2
agency local serve wd14-tagger florence-2
```

```ts
import { detectObjects, tagImage } from "std::vision"
const found = detectObjects("page.png", ["person", "desk"], "florence-2") with approve
const tags = tagImage("page.png", "wd14-tagger") with approve
```

The image is read on this machine and never sent anywhere; each call raises one `std::vision` effect naming the file, the task, and the model.

Two more vision models find a particular thing rather than any thing of its kind. `owlv2-base` finds the objects you name in one pass, and `findRegions` asks it for a box around every thing in a picture. `dinov2-base` answers `embedImage`, which turns a picture, or boxes in it, into embeddings you can compare. The guide's "Find your own things" section shows the two together.

It prints a line for every request that reaches it:

```
POST /v1/chat/completions  mlx-community/Qwen3.5-4B-MLX-4bit  200  2.6s  16→129 tok
```

That is the method and path, the model the request named, the status, how long
it took, and the prompt and completion tokens the server reported. With
`--verbose` (or `--log-prompts`, the same thing), the whole request body (`→`)
and the reply (`←`) follow underneath: indented JSON for a normal reply, and
the `data:` frames as they came for a streamed one. The server keeps the first
1 MiB of a reply for the log and marks a longer one `… (truncated)`. What the
client receives is never changed. Color is on
when the output is a terminal; `NO_COLOR` turns it off and `FORCE_COLOR` turns
it on for a log file.

A gated repo needs `HF_TOKEN` set to a token that has accepted its terms. The token is sent to huggingface.co only and never stored. `client.mlx.downloadConcurrency` in `agency.json` sets the number of parallel requests (default 8).

### Subcommands

| command | purpose |
|---|---|
| `agency local --model-dir <path> <subcommand>` | Use `<path>` as the models directory for this run, ahead of `AGENCY_MODELS_DIR` and `client.modelsDir`. A Hugging Face cache under it is read too, so pointing at `hf/hub` lists and serves what another tool downloaded. |
| `agency local list [--kind <kind>]` | Show the full catalog with each model's kind and backend, and a checkmark and on-disk size for downloaded models, in kind order: chat, embedding, speech, image. `--kind` shows one kind. The first line names the models directory. Files that match no catalog entry appear under `OTHER FILES` with their kind. Add `-l` / `--long` to print each model's description on its own line below its row. Works without `smoltalk-llama-cpp` installed. |
| `agency local download [value] [--kind <kind>]` | Download a model if not already cached; prints the source it resolved to and the local path. The download records what kind of model it is (chat, embedding, speech, or image) from the catalog or from its files, so `serve` needs no flag; `--kind` says it for a repo whose files do not. `--kind` is refused for a directory or a `.gguf` file, which keep no record; name the kind when serving a directory instead. `<value>` may be a curated short name, an alias, an `hf:` URI, or an existing `.gguf` path. With no value, opens an interactive picker (in scripts it prints the catalog and exits 1 instead). An `mlx:` URI downloads the whole repo into `<modelsDir>/mlx/<org>--<repo>`, resuming if interrupted. A `diffusers:` URI downloads into `<modelsDir>/diffusers/<org>--<repo>`, keeping only the files the image pipeline reads. A model directory is returned as is. |
| `agency local serve [model]... [--file <path>] [--port <n>] [--log-prompts]` | Serve one or more MLX, diffusers, or GGUF chat models in this terminal. Starts one process per model, waits until each has loaded, then listens on `--port` (else the file's `port`, else 8080). Each model named is loaded at startup; anything more goes in a serve config passed with `--file` (see "The serve config"), and names and `--file` are refused together. `serve` reads each model's kind (chat, embedding, speech, image, or vision) from the catalog, the download's record, or its files, and starts the right server for it, so an embedding model named alone serves `/v1/embeddings`, a speech model `/v1/audio/speech`, and an image model `/v1/images/generations`. A config entry's `kind` says it when the files say nothing, or say the wrong thing; a kind the catalog disagrees with is refused before anything loads. A model whose kind nothing gives is refused with the config entries to use. With no model and no file, opens a picker over the models you have downloaded whose kind is known (in scripts it lists them and exits 1 instead). A request for a model you did not name gets a 404 naming the command to start it. It never downloads. An `mlx:` model must be downloaded first, and a directory works as is. The startup banner shows each model's backend. Every request is logged as one line, with audio and image replies logged by size; `--verbose` (or `--log-prompts`) adds the whole request and reply bodies. `maxTokens` is a ceiling: a request asking for a longer reply gets one no longer than that. A chat server may spend a sixteenth of the machine's memory holding the attention state of its recent prompts, and a reply whose client has gone is stopped at its next token. A reply that goes in circles is cut short: thinking past a budget of half `max_tokens`, or, in its thinking, twelve "But wait" style second thoughts or a sentence repeated three times within the last two thousand tokens; `limitAnswers` watches answers the same way (see the guide on local models). Ctrl-C stops everything. |
| `agency local remove <name> [-f]` | Remove the alias for a model and keep its files, printing where they are. With `-f`, delete the files too: the `.gguf` file, or the whole MLX or diffusers model directory. Files outside the models directory are never deleted. |
| `agency local resolve <value>` | Show the backend and what a name/alias maps to, without downloading. |
| `agency local refresh [url]` | Fetch the remote model catalog and update the `source:"remote"` aliases in `agency.json`. Adds/updates models from the catalog, removes ones it dropped, and skips any name you've aliased yourself (printing what it would have set). |
| `agency local alias list` | List usable short names. Curated entries show params, tags, size, context window, and license (with the description on the next line); your aliases show their target. |
| `agency local alias add <name> <target>` | Add a short-name alias. The target is an `hf:` URI, a `.gguf` path, an `mlx:` or `diffusers:` URI, or a model directory. Prints the `agency.json` path that was edited. |
| `agency local alias remove <name>` | Remove a short-name alias. Prints the `agency.json` path that was inspected (the file is left untouched if the alias wasn't present). |

### Refreshing the catalog

`agency local refresh` pulls a JSON catalog of recommended models and writes them
into `client.modelAliases` as rich, `source:"remote"`-tagged entries, so new model
recommendations arrive without upgrading agency. Your own hand-added aliases are
never overwritten — on a name clash the command keeps yours and prints the remote
value it skipped.

URL resolution (first wins): the `[url]` argument, `AGENCY_MODEL_CATALOG_URL`,
`client.modelCatalogUrl` in `agency.json`, then the built-in default
(`raw.githubusercontent.com/egonSchiele/agency-lang/main/packages/agency-lang/data/model-catalog.json`).
A remote URL must be `https://` (an `http://` source is rejected). The source
may also be a **local file path** or `file://` URL — e.g.
`agency local refresh ./my-catalog.json` — which reads the catalog from disk
without any network call.

> **Heads-up:** the first refresh writes one tagged entry per catalog model
> into `client.modelAliases`, so a freshly-refreshed `agency.json` will be
> noticeably larger than before. The entries are tagged with `"source": "remote"`
> — anything *without* that tag (your own aliases) is never touched. Re-running
> `agency local refresh` overwrites only the `source:"remote"` entries.

### Where things live

- **Cache dir**: `AGENCY_MODELS_DIR` env var, else `client.modelsDir` in the nearest `agency.json`, else `~/.agency-agent/models`. `agency local list` prints the resolved directory on its first line. The default is shared with `agency agent --local` and `agency run --local`, so a `local download` pre-populates what both reuse.
- **Aliases**: written to the nearest `agency.json` walking up from the current directory; if none is found, `~/agency.json` is used. The CLI prints which file it edited on every add/remove.
- **Curated catalog licenses**: the catalog includes models under any license, and `agency local alias list` shows each one. Most are apache-2.0 or mit. When a license restricts who may use a model, the model's description says who needs the maker's permission. For example, `mistral-5-nano` is under the Mistral 5 Ecosystem Open-Weight license: a company with more than $1 billion a year in revenue, or one offering the model as a hosted service, needs Mistral's permission.

### Config

Aliases, the models cache dir, and the catalog URL live under `client` and are
read at runtime, so edits take effect on the next call:

```jsonc
{
  "client": {
    "modelAliases": {
      "my7b": "hf:Qwen/Qwen2.5-7B-Instruct-GGUF:Q4_K_M",
      "coder": "mlx:mlx-community/Qwen3-Coder-Next-4bit",
      // The object form needs a "backend" that matches the uri.
      "big": { "backend": "mlx", "uri": "mlx:mlx-community/DeepSeek-V4-Flash-4bit", "params": "300B" },
      // "kind" says what the model takes and returns, and "tags" says what it is good for.
      "embedder": { "backend": "mlx", "uri": "mlx:mlx-community/Qwen3-Embedding-4B-4bit-DWQ", "kind": "embedding" },
      "thinker": { "backend": "mlx", "uri": "mlx:org/some-model", "kind": "chat", "tags": ["reasoning", "coding"] }
    },
    "modelsDir": "/data/agency-models",
    // Override the URL `agency local refresh` fetches the model catalog from.
    // Defaults to the catalog committed in the agency repo.
    "modelCatalogUrl": "https://example.com/my-model-catalog.json"
  }
}
```

An object alias can also say what kind of model it is. `kind` is one of
`chat`, `embedding`, `speech`, or `image`, and `agency local serve` uses it to
pick the server, so an alias for an embedding model should say
`"kind": "embedding"`. `tags` is a list of words for what the model is good
at, such as `["reasoning", "coding"]`, and shows in the TAGS column of
`agency local list`. The catalog tags an image model by the pictures it takes
in `generateImageLocal`: `edits` for one that follows an instruction about the
pictures in `images`, and `redraws` for one that draws over a `startImage`.
Both fields are optional. A kind that is not one of the four, or
tags that are not a list of strings, is an error when the config is read. A
catalog you host through `modelCatalogUrl` uses the same two fields.

### See also

- [Using local models guide](../guide/using-local-models) — the walkthrough, from install to `llm()` calls in code.
- [`agency agent --local`](./agent) — the easy button that composes the local-model primitives.
- [Custom providers guide](../guide/custom-providers) — for using any other provider.


### Chat with images

A serve config entry `{"model": "qwen3.5-9b-mlx", "vlm": true}` starts the
model with `mlx-vlm==0.7.0`. `vlm` is required for image-input chat.
Without it, the model uses the text runtime. See
[chat with pictures](../guide/using-local-models.md#chat-with-pictures-on-a-mac)
for installation and an Agency example.

A model served with `vlm` takes no reply limits, `prefillStep`, or
`draft`; an entry that gives one is refused.
