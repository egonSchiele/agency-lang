# whisper-local — Developer Documentation

This document captures architecture, design rationale, and gotchas for
maintainers of `@agency-lang/whisper-local`. Read it before making non-trivial
changes to the package.

## 1. Architecture overview

```diagram
╭──────────────────────────╮
│  Caller's .agency code   │
│  transcribe("audio.m4a") │
╰────────────┬─────────────╯
             │
             ▼
╭──────────────────────────╮     ╭──────────────────────────╮
│      index.agency        │────▶│    transcribe.ts (TS)    │
│  (asks, then calls TS)   │     │ - decodeToPcm (ffmpeg.ts)│
╰──────────────────────────╯     │ - missingFiles (modelMgr)│
                                  │ - per-path handle cache  │
                                  ╰────────────┬─────────────╯
                                               │
                                               ▼
                                  ╭──────────────────────────╮
                                  │     addon.cc (C++17)     │
                                  │  N-API ↔ whisper.cpp     │
                                  │  AsyncWorker + mutex     │
                                  ╰────────────┬─────────────╯
                                               │
                                               ▼
                                  ╭──────────────────────────╮
                                  │  vendor/whisper.cpp +    │
                                  │  ggml (static libs)      │
                                  ╰──────────────────────────╯
```

Three layers, each with a clear single responsibility:

1. **Agency wrapper (`index.agency`).** Public surface for Agency callers.
   It raises `whisper::download` when a file is missing, and calls the
   functions in `src/agency.ts`. See §8.

2. **TypeScript orchestrator (`src/`).** Resolves model paths, downloads
   models and checks their hashes, decodes audio to 16 kHz mono float
   PCM, and calls into the addon. A WAV file already in that format is read
   directly; `ffmpeg` decodes the rest. Caches addon
   handles by model path so subsequent calls don't re-load weights.

3. **C++ N-API addon (`src/addon.cc`).** Wraps four whisper.cpp functions
   (`whisper_init_from_file_with_params`, `whisper_full`,
   `whisper_full_n_segments`, `whisper_full_get_segment_text`, `whisper_free`)
   behind a `WhisperModel` JS class. Runs inference on a libuv worker thread
   so it doesn't block the Node event loop.

The vendored `whisper.cpp` + `ggml` source lives under `vendor/whisper.cpp/`
and is compiled as static libraries via the upstream's own CMakeLists, then
linked into the addon `.node` file.

## 2. Trust model and security posture

This package's security boundary is small and explicit:

**The package does not run any code at install time.** There is no
`install`, `postinstall`, or `prepare` script in `package.json`. `npm install
@agency-lang/whisper-local` only copies files to disk. To compile the native
addon, the user must explicitly run `npx -p @agency-lang/whisper-local
agency-whisper build`. Rationale:
  - Postinstall scripts are the most common npm supply-chain attack vector.
  - Many CI environments and security-conscious users run `pnpm install
    --ignore-scripts` by default, which would silently leave a broken package.
  - Pulling this package as a transitive dep should never invoke a compiler.
  - Build failures (missing cmake / ffmpeg / Xcode CLT) shouldn't break
    unrelated `pnpm install` runs in the monorepo and CI.

**Nothing is downloaded without a yes.** `index.agency` raises
`whisper::download` first. The TypeScript `transcribe` has no way to ask, so
it never downloads. A TypeScript caller calls `downloadModel` itself.

**Models are downloaded over HTTPS only.** agency-lang's downloader refuses
a plain HTTP address, except when a test passes `allowHttp`. This is defense
in depth on top of SHA-256 verification.

**Models are SHA-256 verified against a committed lockfile.**
`models.lock.json` contains `{ url, sha256, sizeBytes }` per model, with URLs
pinned to a specific HuggingFace commit SHA so the bytes can never change
under us. A download goes into a working folder, and is moved into place only
after its hash matches. A file with the wrong hash is deleted. See §4.

**Manually-placed models are trusted.** If `~/.agency/models/whisper/ggml-X.bin`
exists at its pinned size, we use it as-is — no re-hashing on every load (which
would add seconds to every cold start for large models). Users who pre-stage models
from a non-HuggingFace source can run `agency-whisper verify <name>` to
confirm against the lockfile. This is a deliberate convenience tradeoff:
the alternative (hash-on-every-load) is too slow.

**The vendored whisper.cpp source is reviewable.** It lives in `vendor/` in
the same repository, copyrights preserved, MIT LICENSE shipped. The
`UPSTREAM_SHA256` file records the SHA-256 of the upstream tarball at the
time of vendoring; it should be re-verified against the GitHub release page
before bumping.

**Third-party CI actions are pinned to commit SHA** in
`.github/workflows/whisper-local.yml`, mirroring the policy in the main
`test.yml`.

## 3. C++ memory model in the addon

This is the highest-risk part of the package. Read the comments at the top
of `src/addon.cc` — they document the failure modes and the design that
prevents each one.

### Three latent failure modes

1. **Use-after-free via JS GC.** Without a Persistent reference, the JS
   `WhisperModel` object can be GC'd while a `transcribe()` call is in
   flight on a libuv worker thread. The destructor would then run on the JS
   thread, calling `whisper_free(ctx_)`, leaving the worker holding a
   dangling pointer. This is a hard segfault (or worse — silent heap
   corruption).

2. **Use-after-free via explicit `model.free()`.** Same scenario, but
   triggered by user code calling `model.free()` between starting and
   awaiting `transcribe()`.

3. **Data race on concurrent calls to `whisper_full`.** The `whisper_context`
   is mutated by `whisper_full`. Two concurrent calls on the same context
   are undefined behavior. Because `transcribe.ts` reuses the same
   `WhisperModel` instance per model path (via the handle cache), this can
   happen if user code fires off two `transcribe()` calls without awaiting
   the first.

### The three-part fix

- **`Napi::ObjectReference modelRef_` in `TranscribeWorker`.** Created via
  `Napi::Persistent(info.This())`, this pins the JS WhisperModel object
  alive across the async boundary. JS GC cannot collect the model while a
  worker is queued. The reference is dropped in the worker's destructor on
  the JS thread.

- **`std::atomic<int> inflight_` on `WhisperModel`.** Incremented in the
  worker constructor, decremented in the destructor. `Free()` checks this
  counter and throws a JS error if non-zero, instead of freeing the context
  out from under a running worker. The `~WhisperModel` destructor is a
  safety net that skips the free if `inflight_ != 0` (which should never
  happen given the Persistent ref) — leaking the ctx is preferable to a
  use-after-free.

- **`std::timed_mutex mu_` on `WhisperModel`.** `TranscribeWorker::Execute()`
  locks this mutex before calling `whisper_full`.
  Two concurrent transcribe calls serialize cleanly. It is a timed mutex so
  that a call waiting for its turn can check for a stop every 20 ms. Callers who want
  concurrency should create separate `WhisperModel` instances (one per
  thread of work).

### Stopping a transcription

`transcribe(pcm, opts)` takes an `onStart` option. The addon calls it once,
before the work is queued, with a function that stops this transcription:

```ts
const done = model.transcribe(pcm, { onStart: (stop) => { stopWhisper = stop; } });
stopWhisper();
await done; // rejects with "transcription stopped"
```

- The stop function only sets a flag, a `std::atomic<bool>`. It never touches
  the context. The worker ends on its own thread, drops its lock and its
  `inflight_` count as usual, and then the promise settles.
- The worker and the stop function share the flag through a
  `std::shared_ptr`. Calling `stop` after the transcription has ended, or
  after `model.free()`, is harmless.
- whisper.cpp reads the flag through `params.abort_callback`, after each run
  of the encoder and each run of the decoder. The context keeps no pointer to
  the flag once `whisper_full` returns.
- A stop therefore waits for the run in progress. One encoder run covers 30
  seconds of sound. On an Apple Silicon GPU, `large-v3` was never slower to
  stop than 0.7 seconds. On a CPU it can take several seconds.
- Voice detection inside `whisper_full` doesn't check the flag. It takes a
  small part of the whole run.

`transcribe.ts` waits for the promise before it frees a model that isn't in
the cache. Don't race the promise against the signal: the caller would then
free a context that Whisper is still using, or be told "busy".

### PCM ownership

The Float32Array passed to `transcribe(pcm)` is JS-managed. We immediately
copy its contents into a `std::vector<float> pcm_` member on the worker so
the JS-managed buffer can be GC'd before `Execute()` runs. The vector is
moved into the worker, never copied again.

**Watch out for `ElementLength` vs `ByteLength`.** `Float32Array.ElementLength()`
returns the count of `float`s. `Float32Array.ByteLength()` returns 4× that.
We use the former in `addon.cc`. Using the latter would over-read by 4×
into adjacent memory.

### Decoding options

`transcribe(pcm, opts)` reads `language`, `translate`, `vadModelPath`,
`beamSize`, and `initialPrompt` from `opts` on the JS thread and copies them
into the worker:

- `vadModelPath` turns on `params.vad`. The worker owns the `std::string`,
  so the `c_str()` handed to `whisper_full` stays valid for the whole call.
  whisper.cpp keeps the first VAD model that loads on a context
  (`state->vad_context`) and ignores `vad_model_path` after that, for the
  life of the handle. Until one has loaded, a path that does not load makes
  `whisper_full` return non-zero, so the promise rejects. Today there is
  only one VAD file, so this does not matter; a second one would need its
  own handle, or a change to how handles are cached.
- `beamSize` 1 means greedy decoding; 2 to 8 means beam search. whisper.cpp
  runs at most 8 decoders (`WHISPER_MAX_DECODERS`, not in the public
  header). Out-of-range values throw a `TypeError` before the worker is
  queued. The range is checked before the value is converted to `int`,
  because converting NaN or a huge double is undefined behavior.
- `initialPrompt` is text that Whisper reads as if it came just before the
  recording, so it copies the style. Callers of `transcribe` know it as
  `example`. An empty string means none.

The defaults (VAD on, 5 beams) live in `transcribe.ts`, not here: with no
options the addon still decodes greedily without VAD, which keeps the
lifecycle tests in `addon-memory.test.ts` independent of the VAD model.

The numbers that tell speech from silence are the `VAD_` constants in
`addon.cc`. They differ from whisper.cpp's own:

| | whisper.cpp | Here | Why |
| --- | --- | --- | --- |
| Threshold | 0.5 | 0.35 | Keeps a softly spoken first word |
| Padding | 30 ms | 300 ms | Keeps the start and end of a word next to a pause |
| Shortest speech | 250 ms | 100 ms | Keeps a short word on its own |

A threshold of 0.3 lets a loud mains hum through as speech, and Whisper then
writes words for it. Try a change on noise as well as on speech.
`integration.test.ts` checks a soft first word and a short word.

### Ending a worker thread

Node waits for a running transcription when its worker thread is ended, and
then tells the addon that the work is done. JavaScript can't run any more at
that point, so the promise can't settle. By default node-addon-api ends the
whole program there. `NODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS` in
`CMakeLists.txt` turns that off. Errors that JavaScript can still receive are
not affected.

### Errors in `Execute()`

`Napi::AsyncWorker::Execute()` runs off the JS thread. C++ `throw` there is
undefined. Always call `SetError(std::string)` instead; `OnError` translates
it into a JS Promise rejection on the JS thread.

## 4. Model lockfile and download path

`models.lock.json` is the trust anchor. It has the shape:

```json
{
  "schemaVersion": 1,
  "models": {
    "tiny": {
      "url": "https://huggingface.co/ggerganov/whisper.cpp/resolve/<HF_COMMIT>/ggml-tiny.bin",
      "sha256": "be07e048...",
      "sizeBytes": 77691713
    },
    ...
  },
  "vad": {
    "url": "https://huggingface.co/ggml-org/whisper-vad/resolve/<HF_COMMIT>/ggml-silero-v5.1.2.bin",
    "sha256": "29940d98...",
    "sizeBytes": 885098
  }
}
```

`vad` is the Silero voice-detection model. It sits apart from `models`
because it is not a model a caller picks: `models` is what `KNOWN_MODELS`,
`list`, and the `model` argument offer. It is v5.1.2, the version
whisper.cpp 1.7.6 shipped with; check the newer ones against the vendored
whisper.cpp before moving to them. `generate-lockfile.sh` only downloads
Whisper models and carries `vad` over unchanged.

URLs are pinned to a HuggingFace commit SHA, not `main`, so the byte
contents can never change under us. The current commit at vendoring time
was `5359861c739e955e79d9a303bcbc70fb988958b1` (Oct 2024).

`modelStatus` and `downloadModel` are the public API. Both work on the list
from `neededFiles`: the voice-detection file, then the Whisper model. A file
is installed when it has its pinned size. Nothing hashes a file that is
already there, except `agency-whisper verify`.

### How a download works

`downloadPinned` in `src/pinnedDownload.ts` does it, on top of agency-lang's
`downloadHubSnapshot`. This is what the models folder holds on the way:

```
ggml-base.en.bin.download.my-mac.4242-0.<uuid>/   a download running on my-mac, in process 4242, thread 0
ggml-base.en.bin.download/                        one that stopped, waiting to be carried on
ggml-base.en.bin                                  the finished model
```

1. Each call makes a working folder of its own. When a stopped download is
   there, the call renames that folder to its own name and carries on in it.
   A rename succeeds for one caller only, so two downloads never share a
   folder.
2. `downloadHubSnapshot` fetches the file in chunks of 4 MB, eight at a time,
   and checks its hash.
3. `rename` moves the finished file into place.
4. A cancelled or failed download goes back to `<file>.download`. After a full
   disk or a wrong hash, the folder is deleted.

**Don't let two downloads share a folder.** `downloadHubSnapshot` can't
handle it. Two that start close together damage each other's file, and one of
them can still report success.

**A folder can keep its working name**, when a process is killed or something
else is already called `<file>.download`. The next download takes it over when
nothing can still be using it:

- The process in its name has ended, on this host. The name of the host is
  there because a process ID means nothing on another one.
- Or nothing in the folder has changed for an hour. That covers another host,
  and a process ID that a new process has been given. A running download is
  never quiet for that long.

Two containers that share a models folder and have the same host name can
still take each other's download. The one that loses its folder fails, and
nothing with a wrong hash is ever installed.

**Everything else beside the model belongs to someone else.** A browser keeps
its own half of a file in `<file>.download`, for one. The code claims or
deletes a working folder only when its name has the whole form above, and
`<file>.download` only when it is a folder with `.agency-model.json` in it.

**The chunk size and the `.download` suffix go together.** The downloader
records which chunks it has by number, and not how big they are. Change
`PARTIAL_SUFFIX` whenever you change `CHUNK_BYTES`.

**Kokoro has a copy of `pinnedDownload.ts`.** Neither package can depend on
the other. A test in each package fails when the two differ.

### Populating the lockfile

`scripts/generate-lockfile.sh` downloads each model and computes its SHA.
Usage:

```sh
HF_COMMIT=<40-char-sha> bash scripts/generate-lockfile.sh
# Or just specific models (others retain existing entries):
HF_COMMIT=<sha> MODELS="tiny tiny.en base.en" bash scripts/generate-lockfile.sh
```

<a id="adding-a-model"></a>
### Adding a model

The shipped lockfile and `KNOWN_MODELS` list (in `src/types.ts`) carry all
ten upstream whisper.cpp models, pinned to the HuggingFace commit recorded
in `models.lock.json`. To add a model that ships in a newer upstream
release (e.g. a hypothetical `large-v4`):

1. Identify the new HuggingFace commit that includes the model.
2. Run `HF_COMMIT=<sha> MODELS="large-v4" bash scripts/generate-lockfile.sh`.
   The script downloads the file once to compute its SHA-256 and size.
   Alternatively — much faster — fetch the LFS pointer directly:
   `curl https://huggingface.co/ggerganov/whisper.cpp/raw/<sha>/ggml-large-v4.bin`
   returns the `oid sha256:…` and `size` without downloading the model.
3. Confirm the SHA against the HuggingFace UI (a separate browser session
   guards against a compromised mirror).
4. Add the model name to `KNOWN_MODELS` in `src/types.ts`.
5. Add a row to the Models table in `README.md`.

## 5. Vendoring procedure

`scripts/vendor-whisper.sh <tag>` downloads the upstream release tarball,
extracts it, copies `src/`, `include/`, `ggml/`, `cmake/`, `CMakeLists.txt`,
and `LICENSE` into `vendor/whisper.cpp/`, and writes `VERSION` +
`UPSTREAM_SHA256`.

**To bump whisper.cpp:**

1. Pick a new tag from https://github.com/ggml-org/whisper.cpp/releases.
2. Run `bash scripts/vendor-whisper.sh vX.Y.Z`.
3. Verify the printed SHA-256 against the GitHub release page (ideally from
   a separate network) — this is the moment to catch tarball tampering.
4. Re-run `pnpm run build:native` to confirm the upstream API hasn't broken
   our addon.
5. Re-run `AGENCY_RUN_SLOW=1 pnpm test:run tests/integration.test.ts` to
   confirm transcription still works.
6. Check that the change listed below is still there. If the new release
   doesn't have it, make it again. If it does, remove it from the list.
7. Commit `vendor/whisper.cpp/`, `VERSION`, and `UPSTREAM_SHA256`.

**What differs from the release.** The vendored copy is 1.7.6 with one line
changed, in `whisper_vad` in `src/whisper.cpp`. The loop that copies speech
into a buffer now stops at `n_samples - 1`, as the loop that sizes the buffer
does. Without it, speech that runs close to the end of the file makes the copy
write 4 bytes past the end of the buffer. Our 300 ms of padding makes that
common. The change is upstream's own fix,
[a88b93f85](https://github.com/ggml-org/whisper.cpp/commit/a88b93f85).
`UPSTREAM_SHA256` is the hash of the release, before this change.

**Why we copy source instead of using a git submodule:** vendoring keeps
the repo self-contained — `git clone && pnpm install && agency-whisper
build` works without any submodule dance. It also pins the exact bytes
under our review, with no possibility of an upstream rewriting history.

**Why `examples/`, `tests/`, `bindings/`, `models/` are excluded:** they
add ~100 MB of unrelated code (and pre-trained binary models in `models/`)
that we don't link against and don't want to ship.

## 6. The CMake build

`CMakeLists.txt` at the package root:
- Sets C++17 and PIC.
- Forces `WHISPER_BUILD_TESTS=OFF`, `WHISPER_BUILD_EXAMPLES=OFF`,
  `WHISPER_BUILD_SERVER=OFF` to suppress upstream's other targets.
- Forces `BUILD_SHARED_LIBS=OFF` so whisper + ggml link as static libs into
  our addon `.node` file (otherwise we'd need to ship `.dylib`/`.so` files).
- On macOS: enables `GGML_METAL` and `GGML_METAL_EMBED_LIBRARY` for free
  Apple Silicon GPU acceleration, with no Metal API surface in our code.
- `add_subdirectory(vendor/whisper.cpp)` pulls in the upstream's own
  CMakeLists, which transitively builds `ggml`, `ggml-cpu`, `ggml-metal`
  (on macOS), and `whisper`.
- Adds the addon target, links `whisper`, includes node-addon-api headers
  found via `node -p "require('node-addon-api').include"`.

`cmake-js` injects `${CMAKE_JS_INC}`, `${CMAKE_JS_SRC}`, and `${CMAKE_JS_LIB}`
which point at Node's headers and the import library. The output is
`build/Release/whisper_addon.node`.

### Common build failures

- **`cmake: command not found`** — install cmake (`brew install cmake`).
- **`File vendor/whisper.cpp/cmake/whisper-config.cmake.in does not exist`** —
  the vendoring script forgot to copy `cmake/`. Re-run it (the script was
  fixed during initial implementation; older clones may need a re-vendor).
- **C++ standard errors** — Apple clang ≥ 14 / gcc ≥ 11 required for C++17.
- **Metal/Foundation errors on macOS** — Xcode CLT not installed
  (`xcode-select --install`).

## 7. The handle cache in transcribe.ts

`handleCache: Record<string, { instance: WhisperModelInstance }>` keyed by
absolute model path. The first call to `transcribe(model)` constructs a
`new WhisperModel(modelPath)` (which loads the weights — slow); subsequent
calls reuse the cached instance.

The cache is an **LRU with a default cap of 2 entries**. When the cap is
exceeded, the least-recently-used entry is evicted and `instance.free()` is
called on it. Override the cap via `AGENCY_WHISPER_HANDLE_CACHE_MAX`
(set to `0` to disable caching entirely — every `transcribe()` loads + frees).

**Why a cap?** A `large-v3` whisper context is ~3 GB; an unbounded cache
in a long-running web server that switches models on user input is a
straightforward OOM vector.

**Why default 2?** Most Agency programs use one model. Two leaves headroom
for "switch from base.en to large-v3 mid-program" without thrashing.

**Implications:**
- A long-running process holds at most `cap` model contexts in memory at
  any time. Use `_clearHandleCache()` (exported for tests and explicit
  teardown) to reclaim everything.
- LRU promotion is implemented as `delete + reinsert`, which is O(1) on
  V8's hash map and preserves insertion order for `Object.keys()`.
- Eviction respects the in-flight counter: if `free()` throws "WhisperModel
  busy" we log a warning and drop the cache entry; the C++ Persistent ref
  keeps the model alive until the worker thread finishes, then JS GC
  reclaims it.
- Concurrent `transcribe()` calls on the same model serialize via the
  per-context mutex in C++ (see §3). Callers who want true concurrency
  should use multiple distinct model paths (each on its own libuv worker
  thread) — see the README's "Operational notes" for `UV_THREADPOOL_SIZE`.
- The cache uses `Record` (not `Map`) per the project convention from
  `AGENTS.md` ("Use objects instead of maps").

## 7a. Reading WAV files without ffmpeg (`whisperWav.ts`)

`decodeToPcm` first checks for a WAV file with 16 kHz mono sound and 16-bit
samples. Whisper takes the same sound with each sample as a float, so
`readWhisperWav` reads the samples and divides them by 32768. It returns
`null` for any other file, or when the header makes no sense. ffmpeg then
decodes the file or reports what is wrong with it.

The samples have to match what ffmpeg gives for the same file, bit for bit.
`tests/whisperWav.test.ts` compares the two. That is why the reader follows
ffmpeg in these cases:

- A length of 0 or 0xFFFFFFFF means the sound runs to the end of the file. A
  program that is stopped while recording leaves one of these in the header.
- A length past the end of the file is cut to what is there.
- Half a sample at the end is dropped.

The path checks and the decoded-output cap below apply to these files too.

## 7b. ffmpeg pipeline hardening (`ffmpeg.ts`)

For every other file, the decode step shells out to ffmpeg. Several hardening
guards exist because `transcribe(filepath)` is commonly called with an
LLM-driven tool argument in Agency programs — i.e. attacker-influenceable
input.

- **Protocol whitelist.** `buildFfmpegArgs` includes
  `-protocol_whitelist file` so ffmpeg refuses any non-`file:` URL. Without
  this, a `filepath` of `http://evil/x` would make ffmpeg perform an
  outbound HTTP request (SSRF), and `concat:` / `subfile:` could read
  arbitrary local files via ffmpeg's input demuxers.
- **Path validation.** `decodeToPcm` rejects any `filepath` starting with
  `-` (defense in depth against argument-position confusion if the command
  line is ever reordered) and `fs.stat`'s the path to confirm it is a
  regular file before spawning. Directories, FIFOs, devices, and missing
  files are rejected with a clear error.
- **Timeout.** Each invocation has a 10-minute wall clock cap (override via
  `decodeToPcm({ timeoutMs })`). On expiry the child is `SIGKILL`-ed
  (intentionally not `SIGTERM`: a stuck ffmpeg may ignore TERM, and we'd
  rather strand a partial decode than hold a worker forever). The kill
  handler synthesizes a tagged rejection so the caller sees a clear
  "exceeded timeout of N ms" message rather than a generic "exit code null".
- **Decoded-output cap.** A running byte counter on stdout kills ffmpeg if
  the decoded PCM exceeds 2 GB (override via `decodeToPcm({ maxPcmBytes })`).
  This is mid-stream — we don't accumulate the whole buffer first and then
  check. ffmpeg has no way to know our cap, so the producer keeps writing
  until kill() lands; in the steady state the over-cap window is bounded
  by one stdout chunk (typically tens of KB).
- **Float32 assembly.** After successful decode, we wrap the bytes as
  `Float32Array` via a one-shot `Uint8Array.set(buf)` into a freshly
  allocated `ArrayBuffer`, rather than `for (i...) buf.readFloatLE(i*4)`.
  The loop form is ~100× slower on long audio. The freshly allocated
  buffer is guaranteed 4-byte aligned (Float32Array requires it) and
  byte-equal to ffmpeg's output (Node only ships on little-endian hosts;
  ffmpeg's `f32le` output is also little-endian).

## 8. The Agency wrapper conventions

`index.agency` holds the Agency-side type signatures, default values and
docstrings. The logic lives in TypeScript, in `src/agency.ts`.

**One interrupt, `whisper::download`.** `transcribe` and `download` raise it
when a file is missing, and call `_download` on the next line. Approval
resumes on that line, so nothing is fetched before a yes. Its fields are the
same as those of `kokoro::download`. It carries `dir` because a model can set
the `modelsDir` argument, and a handler may want to keep downloads in one
folder. Transcribing itself raises nothing, because it is local and writes no
file.

`_checkFilepath` runs before the question, so nobody approves a download for
a call that can't work. It also checks that the file is there.

**Cancelling.** `_download` and `_transcribe` read the abort signal from the
run, so cancelling a run stops either one.

**The `pkg::` import** (`import { transcribe } from
"pkg::@agency-lang/whisper-local"`) is resolved by agency-lang's
[`importPaths.ts`](../../agency-lang/lib/importPaths.ts) which reads the
`"agency"` field from `package.json` (set to `./index.agency`).

## 9. The testing pyramid

| Test file | Layer | What it covers |
|-----------|-------|----------------|
| `tests/modelManager.test.ts` | Pure JS | Path resolution, lockfile parsing, SHA computation, and which files count as installed |
| `tests/download.test.ts` | Real downloader, local server | Progress, cancelling, resuming, a lost connection, a wrong hash, a full disk, two downloads at once, and leaving other people's files alone. `tests/fakeHub.ts` is the server. |
| `tests/ask.test.ts` | Agency | Runs `tests/agency/ask.agency` with the agency CLI, and checks what `whisper::download` asks. Needs `make` first. |
| `tests/addon-memory.test.ts` | Native addon | Freeing, garbage collection, option checks, stopping, and ending a worker thread. Skipped unless the addon is built and `tiny.en` is on disk. |
| `tests/ffmpeg.test.ts` | Pure JS | Argument construction, Float32Array decoding from stdout, cancelling, error paths (ENOENT, non-zero exit). Mocks `child_process.spawn` and `whisperWav.ts`. |
| `tests/whisperWav.test.ts` | Pure JS, real files | WAV files read directly give the same samples as ffmpeg, cut-off ones included, and need no ffmpeg on PATH. Other formats and unreadable headers go to ffmpeg. |
| `tests/transcribe.test.ts` | Orchestration | Joins segments, forwards arguments, caches handles, rejects an empty filepath or a missing model, stops when aborted. Mocks the addon and ffmpeg. |
| `tests/integration.test.ts` | End-to-end | Real model, real ffmpeg decode, real native addon transcription. Also a soft word and a short word next to a silence, and the style of an example. Gated `AGENCY_RUN_SLOW=1`. Uses `tests/fixtures/hello.wav`. |

**What is intentionally NOT tested:**
- The C++ code on its own. There is no C++ test harness, so the tests reach
  it through the addon.
- A disk that is really full. `download.test.ts` makes the write fail with
  `ENOSPC` instead.

**Before you commit, run `pnpm run build:ts`.** `ask.test.ts` compiles
`index.agency` from a temp folder and leaves a path from your machine in
`index.js`.

## 10. The CI workflow

`.github/workflows/whisper-local.yml` runs only when files under
`packages/whisper-local/**` or the workflow itself change (path filter).
This is a deliberate split from the main `test.yml`:

- The native build adds 60-90 seconds; the integration test downloads
  ~75 MB and adds 15+ seconds. Running both on every unrelated PR would
  significantly slow CI.
- The path filter means a typo fix in agency-lang's docs doesn't trigger
  a whisper-local build.

The workflow installs `cmake build-essential ffmpeg` via apt on the
`ubuntu-latest` runner, runs `pnpm install` (which does NOT trigger any
native build because there's no install hook), then explicitly runs
`node dist/src/cli.js build` — exactly what the user runs after
installation.

**If the integration test fails in CI**, it's almost always a model
download failure (HuggingFace temporary 5xx, IP rate limit). Re-running
the workflow usually fixes it. If it persists, check whether HuggingFace
moved the file at the pinned commit (shouldn't be possible if the URL is
truly content-addressed by SHA, but worth confirming).

## 11. Lessons learned / gotchas

Surfaced during initial implementation:

- **The `cmake/` directory at the upstream root is required by
  `vendor/whisper.cpp/CMakeLists.txt`** — initial vendoring skipped it
  (only copied `src/`, `include/`, `ggml/`) and CMake configuration failed
  with `cmake/whisper-config.cmake.in does not exist`. The vendoring
  script now explicitly copies `cmake/` too.

- **`BUILD_SHARED_LIBS=OFF` is necessary.** Without it, whisper builds as a
  shared library and you have to ship the `.dylib`/`.so`. We force static.

- **`Float32Array.ElementLength()` is the float count, not bytes.** Using
  `ByteLength()` would have over-read PCM data by 4×.

- **`Napi::ObjectReference` is the right tool to keep a JS object alive
  across an async boundary.** Earlier sketches used a raw pointer with
  `model.free()` discipline, but JS GC could still collect the model and
  destruct the wrapper before the worker finished. Persistent ref is the
  fix.

- **`SetError` not `throw` in `Napi::AsyncWorker::Execute()`.** The latter
  is undefined off the JS thread.

- **macOS `say` does NOT produce a standard WAV.** It emits AIFF
  regardless of the file extension. Earlier draft of the integration test
  tried `say -o hello.wav "..."` then `ffmpeg` to convert, which is
  fragile. We just use the existing `packages/agency-lang/hello.wav`
  (real recorded WAV) instead.

- **Brace expansion (`rm -rf foo/{a,b,c}`) is not POSIX.** The cleanup
  steps in CI and Task 16 use three explicit `rm` commands instead.

- **`pnpm install` succeeds quickly even on systems without cmake/ffmpeg**
  because we have no install hook. This is the security feature of "no
  postinstall" working as designed.
