# whisper-local: voice detection and beam search

**Goal:** `transcribe()` in `@agency-lang/whisper-local` stops writing the
same phrase over and over when the audio has pauses or silence. Two
changes do that: Silero voice detection (VAD) cuts the silence out before
Whisper sees the audio, and beam search replaces greedy decoding.

All paths below are relative to `packages/whisper-local/`.

## Why

Chisel dictates with `transcribe(path, "en", "large-v3")`, and the
transcript often ends in a loop like this:

```
...and then she left. And then she left. And then she left. And then she left.
```

The addon (`src/addon.cc`, `TranscribeWorker::Execute`) runs whisper.cpp
with its defaults and changes only the language:

```cpp
whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
params.language = ...;
```

Three things in that setup let loops through:

1. **No voice detection.** Whisper reads audio in 30-second windows. When a
   window is mostly silence or room noise (a pause to think, the quiet
   before the writer presses stop), the model makes up text, often one
   phrase repeated until the window's token limit (about 224 tokens) runs
   out. The vendored whisper.cpp (1.7.6) has Silero VAD built in
   (`params.vad`, `params.vad_model_path`), but it is off.
2. **Greedy decoding.** whisper.cpp's own CLI defaults to beam search with
   5 beams. Greedy decoding picks one token at a time and locks into a
   repeated phrase more easily.
3. **The repetition check can still output the loop.** whisper.cpp marks a
   low-entropy (repetitive) result as failed and retries at a higher
   temperature. On the last temperature it outputs the best result even
   when every attempt failed (`vendor/whisper.cpp/src/whisper.cpp`, around
   line 7520). VAD and beam search make that last step rarer; this plan
   does not change whisper.cpp itself.

large-v3, which Chisel moved to from `base.en`, is widely reported to
hallucinate on silence more than earlier Whisper models, so Chisel hits
this more often than before.

## What changes

### 1. The VAD model joins the lockfile

Silero VAD needs its own model file: `ggml-silero-v5.1.2.bin`, 885,098
bytes, from `ggml-org/whisper-vad` on HuggingFace. We pin it like the
Whisper models: a URL at a fixed commit and a SHA-256.

- Commit: `9ffd54a1e1ee413ddf265af9913beaf518d1639b`
- SHA-256: `29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf`

(Taken from the HuggingFace API; to be checked against the file once
downloaded, as `generate-lockfile.sh` does for the others.)

We use v5.1.2, not the newer v6.2.0 in the same repo: v5.1.2 is the
version whisper.cpp 1.7.6 shipped with. v6.2.0 came later and may need a
newer whisper.cpp.

`models.lock.json` gets a second section beside `models`:

```json
{
  "schemaVersion": 1,
  "models": { "tiny": { ... }, ... },
  "vad": {
    "url": "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1.../ggml-silero-v5.1.2.bin",
    "sha256": "29940d98...",
    "sizeBytes": 885098
  }
}
```

A separate section, not a new key in `models`, because `models` is the
list of Whisper models a caller can choose (`KNOWN_MODELS`, the `list`
command, the `model` argument). The VAD model is not a choice; there is
one, and every transcription uses it.

- `src/types.ts`: `Lockfile` gets `vad: LockfileEntry`.
- `src/modelManager.ts`: `parseLockfile` checks that `vad` is an object.
  The body of `ensureModel` (return the file if it is there, else refuse a
  placeholder hash, print the size, and `downloadModel`) moves into a
  private `ensureFile(label, entry, target)`. `ensureModel(name)` and a new
  `ensureVadModel()` both call it, so there is one copy of that logic. The
  VAD model goes to `<models dir>/ggml-silero-v5.1.2.bin`, the same
  directory as the Whisper models, so `AGENCY_WHISPER_MODELS_DIR` moves
  both.
- `scripts/generate-lockfile.sh`: keeps the `vad` entry when it rewrites
  the file. (Today it writes only `models`, so running it would drop
  `vad`.)

### 2. The addon takes two new options

`WhisperModel.transcribe(pcm, opts)` already takes `{ language, translate }`.
It gains:

- `vadModelPath?: string`. When set, the worker sets `params.vad = true`
  and `params.vad_model_path` to it. The worker owns the `std::string`, so
  the pointer stays valid through `whisper_full`. VAD thresholds stay at
  whisper.cpp's defaults (speech threshold 0.5, 100 ms minimum silence,
  30 ms padding), the same as `whisper-cli`.
- `beamSize?: number`. 1 means greedy; 2 to 8 means
  `WHISPER_SAMPLING_BEAM_SEARCH` with that beam size. whisper.cpp allows
  at most 8 decoders (`WHISPER_MAX_DECODERS`). `Transcribe` checks the
  value on the JS thread and throws a `TypeError` for anything that is not
  a whole number from 1 to 8, so a bad value never reaches the worker.

`src/addon.ts`: the `WhisperModelInstance.transcribe` type gets both
fields.

When VAD finds no speech at all, `whisper_full` clears its results and
returns 0, so `transcribe()` returns `""`. That is the right answer for a
silent recording, and better than the made-up text it returns today.

### 3. `transcribe()` turns both on by default

```ts
export type TranscribeOptions = {
  vad?: boolean;      // default true
  beamSize?: number;  // default 5
};

export async function transcribe(
  filepath: string,
  language: string = "",
  model: ModelName = "base.en",
  options: TranscribeOptions = {},
): Promise<string>
```

With `vad` on, `transcribe()` calls `ensureVadModel()` and passes the path
to the addon. `index.agency` gets the same two settings as named
parameters with the same defaults:

```
export def transcribe(filepath: string, language: string = "", model: string = "base.en",
                      vad: boolean = true, beamSize: number = 5): string
```

**Why on by default:** both are what whisper.cpp recommends for
transcribing a recording (the CLI uses 5 beams; VAD is the documented fix
for silence). A caller who wants the old behavior passes
`vad: false, beamSize: 1`. Existing calls keep working unchanged, since
the new parameters come last.

### 4. `pull` fetches the VAD model too

`agency-whisper pull large-v3` also downloads the VAD model, so the
one-time setup in Chisel's README still leaves nothing to download at
first use. `transcribe()` still downloads it on first use if `pull` was
never run, as it does for Whisper models. `list` and `verify` stay as
they are: the VAD model is 885 KB and hashed on download, so a separate
command to list or check it is not worth a new CLI argument.

### 5. Version and rebuild

Bump to `0.0.5`. The built addon is stored under a path keyed by the
package version (`addonPaths.ts`), so the bump makes `loadAddon` stop
finding the old 0.0.4 build, which does not know the new options. Users
run `agency-whisper build` again after upgrading, as the README already
says.

### 6. Docs

- `README.md`: the two new parameters with an example, the VAD model and
  its size, and a line on why both are on.
- `docs/DEV.md`: the VAD model in the trust-model section (pinned and
  hashed like the others) and the new addon options in the addon section,
  including the 1 to 8 beam limit.

## Trade-offs

- **Speed.** Beam search with 5 beams makes decoding slower than greedy.
  For large-v3 most of the time goes to the encoder, which beam search
  does not touch, so the total should grow less than 5x. VAD saves time,
  since silence is no longer decoded. Validation measures both.
- **Clipped words.** VAD can cut the quiet end of a word that trails off.
  The 30 ms padding is whisper.cpp's default; if testing shows clipped
  endings, we raise `speech_pad_ms` in the addon. No option for it now.
- **One more download.** 885 KB, pinned and hashed, beside the Whisper
  models.
- **Not fixed here:** whisper.cpp keeping a looping result on its last
  temperature. Changing vendored whisper.cpp code is a bigger step; we
  see whether VAD and beam search are enough first.

## Tests

- `tests/modelManager.test.ts`: `parseLockfile` rejects a lockfile without
  `vad`; `ensureVadModel` downloads, checks the hash, and returns the path
  (with the local HTTP server the existing download tests use).
- `tests/addon-memory.test.ts` (runs when `tiny.en` is on disk, as in CI):
  - `beamSize` of 0, 9, 2.5, and `"5"` each throw a `TypeError`.
  - `hello.wav` gives the same text with `{ beamSize: 5, vadModelPath }`
    as with the defaults.
  - Ten seconds of silence with VAD on returns `""`.
- `tests/integration.test.ts`: `hello.wav` with 20 seconds of silence
  added after it, the kind of input that makes Whisper loop, transcribes
  to the hello text with nothing repeated after it. (Built at test time
  with ffmpeg's `anullsrc`, so no new fixture file.) Also run once by
  hand with VAD off to confirm it really does loop on `tiny.en`; if it
  does not, the test still checks the VAD path but is not a proof of the
  fix, and the PR says so.
- CI: the workflow's "pre-download tiny.en" step also pulls the VAD model,
  so these tests run in CI instead of skipping.

## Validation by hand

On this Mac, with `large-v3` and Metal:

1. Transcribe `hello.wav` plus silence and a few longer recordings of my
   own (made for this, not Chisel's stored audio) with the old settings
   and the new ones. Compare the text and the time.
2. Upgrade Chisel to 0.0.5 on a branch, rebuild the addon, and dictate a
   few passages with long pauses.

## After this ships: Chisel

Release order: agency-lang 0.52.0 first (the regenerated `index.js`
imports `_prepareFileFor`, which 0.51.1 does not export), then
whisper-local 0.0.5, whose `peerDependencies` now ask for `>=0.52.0`.

A separate Chisel PR: bump `agency-lang` to `^0.52.0` and
`@agency-lang/whisper-local` to `^0.0.5`, note in the README that the
build must be run again, and check that dictation works. Chisel's `speech.agency` calls `transcribe(path, "en", model)`, so
it gets the new defaults with no code change.
