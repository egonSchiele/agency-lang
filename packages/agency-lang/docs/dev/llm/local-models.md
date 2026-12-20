# Local models

How `agency`'s local-model support is wired, end to end. This page covers
the `llama-cpp` backend, which runs GGUF files inside the Agency process.
MLX models, which run in a server, are in `mlx-local-models.md`.

## Provider

Local inference runs through `smoltalk`'s `llama-cpp` provider. Since
smoltalk 0.11, smoltalk itself owns loading it: smoltalk-llama-cpp is
smoltalk's *optional peer dependency*. smoltalk's `loadLlamaCpp()`
imports the package, validates its shape, and registers the provider. It
re-registers from its cached module whenever the name is absent, so a
later `unregisterProvider` is undone by the next load call. `text()` calls
with `provider: "llama-cpp"` auto-load it. Agency pins `smoltalk` at
`^0.12.0`.

Agency's half is `lib/runtime/localProvider.ts`, which owns finding the
package in layouts smoltalk cannot see:

- `loadLocalProvider()` calls smoltalk's `loadLlamaCpp`, picking the entry
  path via the pure `chooseEntryPath`: the `AGENCY_LLAMA_PROVIDER_MODULE`
  override first, then nothing when the package resolves locally (smoltalk
  bare-imports it), then the global npm/pnpm roots probe
  (`resolveSmoltalkLlamaCppFromRoots`) for `npm i -g` installs.
- `ensureConfiguredLocalProvider(execCtx)` runs at both bootstrap sites
  (`runtime/node.ts` fresh runs, `runtime/interrupts.ts` resumes) right
  after `loadProviderModules`: when the baked config's
  `smoltalkDefaults.provider` is `llama-cpp`, it pre-loads the provider so
  a compiled child process works even for global installs.

`AGENCY_LLAMA_PROVIDER_MODULE` is the test/advanced escape hatch: an entry
path to a *plugin-shaped* module. It must export a `LlamaCPP` class and
`resolveModel(uriOrPath, cacheDir)`, the same shape smoltalk validates on
the real package. (Before smoltalk 0.11 it pointed at a `register()`-shaped
wrapper; the bundled `lib/stdlib/providers/llama-cpp.mjs` wrapper, the
`AGENCY_SMOLTALK_LLAMA_CPP_PATH` relay, and the path-splitting
`llamaModelConfig.ts` are all gone. `LlamaCPP` itself accepts a `.gguf`
path as the model now.)

Registration is lazy either way; nothing loads `node-llama-cpp` until a
local model is actually used.

Observability: loading emits a `localModelLoaded` statelog event carrying
the pinned model and the `chooseEntryPath` decision, which is one of
override, local, or global. The event comes from the bootstrap hook on the
run path, and from `_registerLocalProvider` via `__ctx()` on the agent
path. The plain CLI has no runtime frame, so it emits nothing.

## `agency run --local`

`--local <model>` on `agency run` (and the `agency <file>` shorthand) pins the
whole run to a local model. The value's domain is `_resolveModelName`'s:
curated name, alias, `hf:` URI, or `.gguf` path. `--local` with `--model` is
an error (exit 2), checked before any other work. The value is required — an
optional-valued flag would swallow the input filename, the same commander
behavior that split `--trace` in two.

Flow: `runWithOptions` calls `resolveLocalRunFlag` (`lib/cli/localFlag.ts`)
in the PARENT CLI, so download progress and SHA-256 verification happen in
the terminal before the program starts. The result is
`{ model: <absolute .gguf path>, explicitProvider: "llama-cpp" }`, folded
into the ordinary `CliFlags.model` slot, so `applyCliFlags` stays the single
owner of flag→config meaning. The path is absolutized because `LlamaCPP`
rejects a bare separator-less filename (ambiguous with a model name), which
is what `--local model.gguf` would otherwise arrive as. The child process
picks the provider up from baked config via the bootstrap hook above.
End-to-end coverage: `lib/cli/runLocal.spawn.test.ts` (fake plugin, no
network).

## The downloads manifest

`downloads.json` in the models cache dir maps a resolved model URI to the
`.gguf` basename node-llama-cpp stored it under
(`lib/stdlib/localModelManifest.ts`). `_downloadModel` records after
verification succeeds (an invalid-hash file is never recorded); writes go
through temp-file + rename so an interrupted write keeps the previous valid
manifest. It is display metadata only. Resolution, downloading, and
verification never read it, so a corrupt or deleted manifest can mislabel
the `agency local list` view and nothing else. Concurrent downloaders race
on the whole file, and the last writer wins, which is acceptable for
display metadata.

## Kinds

Every local model has a kind: what it takes and returns. `ModelKind` in
`lib/stdlib/modelKind.ts` is `chat`, `embedding`, `speech`, or `image`.
The kind decides which server script `serve` starts, which route serves
it, and which stdlib function calls it. What a model is good for
(coding, reasoning) is a tag on its catalog entry, not a kind. An entry
has both, `kind` and `tags`. A remote catalog or an alias written before
the split has one `category` field instead; `kindOfCategory` and
`tagsOfCategory` in `localModels.ts` read it as both, so nothing needs
regenerating.

A kind comes from three places, tried in this order by `_modelKind(value,
dir)` in `localModels.ts`, the one function every reader calls:

1. The catalog or alias entry for `value`, because the catalog knows the
   models whose files are ambiguous. An Orpheus speech model has a Llama
   chat config.
2. The `kind` field of the download's `.agency-model.json`, written by
   `_downloadModel` when the download finishes, from `--kind` when the
   user gave one, else from the catalog or the files. `--kind` is refused
   for a directory or a GGUF model, since neither keeps a record.
3. The files, through `kindOfModelDir` in `modelDirKind.ts`, which reads
   the directory and hands what it found to the rule table in
   `modelKind.ts`, the one place a kind is decided from files. The rules,
   first match wins:

   | Files | Kind |
   |---|---|
   | a diffusers directory (`isDiffusersDir`: `model_index.json` with weights one folder down), whatever its pipeline | `image` |
   | `config.json` whose `model_type` is `qwen3_tts` | `speech` |
   | a `.gguf` file | `chat` |
   | `config.json` whose `architectures[0]` ends in `ForCausalLM` or `ForConditionalGeneration` | `chat` |
   | `config.json` whose `architectures[0]` ends in `Model` | `embedding` |

   The image rule does not check the pipeline class. Which families the
   image server runs is decided in `diffusersImageRules.py`, and the server
   refuses any other with a message naming the ones it serves. Keeping a
   copy of that list here would go stale each time a family is added.

   The files are read through `readModelJson` in `modelBackend.ts`. It
   reads only a regular file of at most 1 MB, so a `config.json` that is
   huge or links to a device cannot hang `list`, which reads every
   model's. It refuses a symlink, except in a Hub cache snapshot, which
   links every file into `blobs/`; there it follows a link only when the
   target stays inside the repo's cache folder.

A record whose `kind` names a kind this build does not know is read as
if it had none.

`serve` plans every model with its kind and starts the script for it; no
setting is needed. A serve config entry's `kind` gives the kind for its
model. It outranks the record and the files, because the file rules can be
wrong: an embedding model whose `config.json` names a `ForCausalLM` class
reads as chat. Only the catalog outranks it, and a kind the catalog
disagrees with is
refused, naming the command that works. When nothing gives a kind and no
flag was passed, `serve` refuses and lists the flags.

The picker offers every complete downloaded model whose kind is known,
with the kind in the title. A model of no known kind is left out, since
the picker cannot pass the flag it would need. `list` prints a `KIND`
column, orders rows by kind, and takes `--kind` to show one. A plain
alias with no `kind` field takes its kind from its downloaded files.

## The `agency local` CLI surface

- `list` (`runList` → `formatLocalList`) is UNGATED — browsing needs no
  provider package. First line names the resolved models directory; catalog
  rows get a `✓` + on-disk size when a model folder's record names their
  target URI, or the old manifest maps it to a file that still exists; files
  no catalog row claims (raw-URI downloads, pre-manifest downloads) appear
  under `OTHER FILES` with their kind.
  Rows are in kind order, and `--kind` keeps one kind.
- `download` with no argument opens a `prompts` picker over
  `downloadChoices(_listModelNames())`, with a trailing custom choice for an
  `hf:` URI / `.gguf` path. Non-TTY prints the catalog plus a
  `Pass a model:` hint and exits 1. Cancel exits 0. `download`/`remove` keep
  the install gate.

## Name resolution

`_resolveModelName(value)` maps a value to a model URI/path:

1. A `.gguf` path or an `hf:`/`https:` URI passes through unchanged.
2. An alias in `client.modelAliases`, read from the nearest `agency.json`,
   wins next. Its value is either a bare URI string or an object
   `{ uri, …metadata, source?, sha256? }`.

   **Both forms must validate against `ModelAliasSchema` in `lib/config/config.ts`.**
   That schema is a separate copy of the same contract as `AliasObject` here,
   and the two have drifted before: the object form was added for
   `agency local refresh` while `config.ts` still required a plain string, so a
   refresh wrote a config that the next `agency run` refused to load. If you add
   a field to `AliasObject`, add it there too.
   `lib/config.modelAliases.test.ts` round-trips a fully-populated entry to
   catch exactly this.
3. Otherwise a curated short name in `CURATED_LOCAL_MODELS`.

`_listModelNames` merges curated + aliases (alias wins on a name clash) for the
`agency local alias list` table and the agent's `--local-model` discovery output.

## Catalog refresh

`agency local refresh [url]` (`_refreshCatalog`) fetches a JSON catalog and
writes its models into `client.modelAliases` as `source:"remote"` aliases,
preserving the user's own aliases. The seed catalog lives at
`data/model-catalog.json` and is served from `main`. See `docs/site/cli/local.md`.

## Download + verification

`_downloadModel(value)` resolves the URI and calls the provider's
`resolveModel`, which downloads via `node-llama-cpp`. The download is a single
file, or split into parts, as described below. Every load goes through
`_downloadModel` too, and it downloads nothing when the model is already on
disk.

### Progress

A GGUF download reports to `_downloadModel`'s `onEvent` with the events an
MLX download sends (`DownloadEvent` in `hubDownload.ts`): `file-start`,
`bytes` as it goes, `file-done`, and `verify` when the model has a pinned
hash. Each event names the download by its URI, as an MLX download names
a file by the same path in each. `ggufProgressEvents` turns
smoltalk-llama-cpp's `onProgress` into them. So `agency local download`
prints one kind of progress for both backends, and an app can show a GGUF
download in its own window. A model already on disk sends nothing.
`resumedBytes` is always 0: `onProgress` gives only the bytes so far and
the total, so it can't say whether a download picked up a partial file.

With an `onEvent`, node-llama-cpp draws no bar. With none, as for a model
downloaded when a session starts, smoltalk-llama-cpp draws its bar only
when stdout is a terminal, because the bar is written to stdout.
smoltalk-llama-cpp reads `onProgress` from 0.10.0. An older one ignores it
and draws its bar, so the events don't come, but the download still works.

### A tag or a file

A catalog URI usually names a quant tag, `hf:unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M`,
and Hugging Face picks the file. That pick can be wrong. In
`prism-ml/Ternary-Bonsai-2.5-27B-GGUF` the tag `Q2_0` resolves to the
`PQ2_0` file, which stock llama.cpp cannot load. When a tag is ambiguous
like that, the URI names the file instead:
`hf:prism-ml/Ternary-Bonsai-2.5-27B-GGUF/Ternary-Bonsai-2.5-27B-Q2_0.gguf`.
Both forms download, verify, and find their sampling the same way, and
`scripts/genModelHashes.ts` mints a pin for both.

### One folder per model

Each URI downloads into a folder of its own, named by `ggufModelDirName` in
`lib/stdlib/ggufModelDir.ts`:

```
<modelsDir>/
  gguf/
    unsloth--GLM-5.3-Flash-GGUF--UD-Q4_K_XL/
      .agency-model.json
      hf_unsloth_GLM-5.3-Flash.UD-Q4_K_XL-00001-of-00006.gguf
      ...
      hf_unsloth_GLM-5.3-Flash.UD-Q4_K_XL-00006-of-00006.gguf
```

The record, `.agency-model.json` (`lib/stdlib/ggufModelRecord.ts`), holds the
URI, the file to load (`entry`, the path node-llama-cpp returned), and every
`.gguf` file in the folder with its size. It is written last, after the hash
check, so a folder without one is a download that never finished, and is not
a model. Everything else reads the record, never a file name:

- **Load:** the record's `entry`, with no call to node-llama-cpp.
- **List:** one row per folder, sized by summing the record's files.
- **Remove:** `_removeGgufModel` deletes the whole folder.
- **Sampling:** `localSamplingFor` matches any file inside the folder a
  catalog URI names.

The record names its URI because two URIs can share a folder name:
`hf:org/repo:Q4` and `hf:org/repo/Q4` both become `org--repo--Q4`. Loading
one when the folder holds the other is refused, naming both.

Downloads from before these folders are loose `.gguf` files in the models
directory, found through `downloads.json` (`lib/stdlib/localModelManifest.ts`),
which maps a URI to a file name. Nothing writes it any more. It is still read,
so those files load, list, and remove without a second download.

### Hash checks

We then verify integrity:

- A known-good SHA-256 is **pinned** per curated/catalog model (in
  `CURATED_LOCAL_MODELS` and `data/model-catalog.json`), minted by
  `scripts/genModelHashes.ts` from Hugging Face's `X-Linked-ETag` header, which
  equals the file's content sha256. We verified that end to end against a real
  download.
- Before writing a folder's record, we stream-hash the file and compare it to
  the pin (`verifyModelFile`). That includes a file already in a folder with
  no record, such as one a run left when it was interrupted during the hash
  check: only the record says a file was verified. A folder with a record is
  never hashed again.
- On a mismatch the file is renamed to `<file>.gguf.invalidSha` (kept for
  inspection, not loaded) and an error is thrown.
- Verification is **opportunistic**. Models with no pin, meaning user aliases
  and raw URIs, are simply not verified. A user alias may opt in by setting its
  own `sha256` on the alias object. It never borrows a curated model's hash.

Because a recorded model is never hashed again, a pin change (e.g. via
`agency local refresh`) does **not** retroactively re-check a file you already
have. Run `agency local remove <name> -f` to delete it and force a fresh,
verified re-download. Files from before the model folders are never checked
either.

### Updating the pins

**When you add a curated model, change a model's `uri`/quant, or an upstream
repo re-uploads its GGUF, re-run the minting script** so the pinned hash matches
the file users will download:

```bash
cd packages/agency-lang
make build && node ./dist/scripts/genModelHashes.js
```

It HEADs each model's HF resolve URL, rewrites `data/model-catalog.json` with
the fresh `sha256` values, and prints the lines to paste into
`CURATED_LOCAL_MODELS`. A stale pin makes a legitimate file fail verification,
so treat the script as the source of truth and the committed hashes as a
snapshot.

For a single-file model whose repo keeps replacing the file, name the commit
at the end of the URI: `hf:org/repo/file.gguf#<commit>`. The download and the
script then both use that commit, so a new upload cannot break the pin.
`mistral-5-nano` does this.

### Sharded models are NOT verified yet

`node-llama-cpp` handles two multi-part layouts: GGUF-split keeps the parts as
separate files; binary-split splices them into one combined file. Our pin is a
single content sha256, which only applies to **single-file** models. The
curated models of 100 GB or more (`glm-5.3-flash` and its 3-bit and 2-bit
builds, `qwen3.8-flash-next`, `deepseek-v4-flash`, `mistral-5-flash-2bit`) are split, so they carry no
pin and verification **skips** them. Extending coverage (per-part hashes for
GGUF-split; compute-and-pin for binary-split) is tracked in
[issue #348](https://github.com/egonSchiele/agency-lang/issues/348). The
record already lists every part, so per-part hashes would go there.

## Embeddings

`nomic-embed-text` in the catalog is a GGUF embedding model. Since
smoltalk 0.14.0 and smoltalk-llama-cpp 0.5.0, `smoltalk.embed` with
`provider: "llama-cpp"` and a `.gguf` path returns vectors computed in
process; the plugin keeps one embedding context per model file, like its
chat contexts.

Agency's part is names. Memory never derives an embedding model for a
local provider. `memory.embeddings` in `agency.json` names one, with
`"provider": "llama-cpp"`; the model may be the catalog name, an alias,
or a `.gguf` path. `_resolveLocalEmbeddingModel` in
`lib/stdlib/localModels.ts` turns the name into the downloaded path,
verified against the catalog's pinned hash, and `std::embedding` and
memory both resolve through it. Memory resolves once, when it is
enabled, so the download happens at startup and not inside the first
recall. Resolving also registers the provider, which is how a globally
installed plugin is found when the chat model is hosted.

In `agency agent`, `--model embedding=llama-cpp/nomic-embed-text` (with
`--local <chat model>`, or from `/model`) downloads the model and turns
memory on despite the `llama-cpp` profile's `memory: false`; see
`memoryEnablePlan` in `shared.agency`. The profile's other three lines
still apply.

Known limitation: nomic-embed-text v1.5 wants `search_document: ` and
`search_query: ` prefixes, and memory sends none, because `EmbedConfig`
has no field for one. Recall on it is a little weaker than the model can
do. Adding the field is a smoltalk change.

## Tests

See [`local-model-integration.md`](./local-model-integration.md) for the
real-download integration suite. The deterministic unit tests live in
`lib/stdlib/localModels.test.ts`, `lib/cli/local.test.ts`,
`lib/cli/runLocal.spawn.test.ts`, and `tests/agency-js/local-model/`.
