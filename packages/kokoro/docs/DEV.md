# @agency-lang/kokoro: developer notes

The code map, and the things that are easy to break.

## Files

| File | What it holds |
|---|---|
| `index.agency` | `speak`, `download`, and `voices`, and the two interrupts |
| `src/agency.ts` | The functions `index.agency` calls. `_download` and `_speak` read the abort signal from the runtime. `_validateSpeakArgs` returns the format `speak` will write |
| `src/speak.ts` | `speakWith`: pick the output file, refuse an existing one, synthesize, encode, publish |
| `src/audioFormat.ts` | The three formats, and `resolveFormat`, which picks one from the argument or the extension |
| `src/ffmpeg.ts` | `encodeWithFfmpeg`, which turns WAV bytes into mp3 or m4a through an `ffmpeg` process, and `assertFfmpegAvailable` |
| `src/kokoroModel.ts` | Loading the model, keeping one loaded, running calls one at a time, synthesizing a sentence at a time |
| `src/textChunks.ts` | `sentenceWindows` and `splitToFit`, which cut text into pieces that kokoro-js and the model can handle. `joinClosers`, `blankWordlessLines` and `hasWords`, which fix what kokoro-js's splitter gets wrong |
| `src/wav.ts` | `toPcm16` and `encodeWav`, 16-bit PCM |
| `src/modelStore.ts` | `resolveModelsDir`, whether a model is installed, and downloading one |
| `src/pinnedDownload.ts` | The working folder of a download, and `ModelDownloadError`. whisper-local has the same file |
| `src/lockfile.ts` | The pinned lockfile, and the download snapshot for a model |
| `src/argumentChecks.ts` | The checks that run before any interrupt |
| `src/voices.ts` | The voice table |
| `src/processListeners.ts`, `src/listenersBefore.ts`, `src/listenersAfter.ts` | Removing phonemizer's process listeners |
| `src/cli.ts` | `agency-kokoro pull` and `verify` |

## Interrupts

`speak` raises `kokoro::download` only when the model is missing, and calls `_download` on the next line. Approval resumes on that line, so the download runs only after a yes. Cancelling the run stops the download. `_speak` never downloads. It refuses to run when the model is missing.

`speak` then raises `kokoro::speak`, whose payload names the real output path and the format. `_speak` checks that path again with `outputPath` and `pathExists` from `agency-lang/stdlib-lib/speech.js`. Those two refuse a symlink that appeared while the prompt was open.

`download` raises `kokoro::download` the same way and returns at once when the model is installed. That interrupt carries `dir`, the model's directory, because `modelsDir` is a tool argument a model can set. A handler that wants downloads kept under one root can check that field.

## Output formats

`resolveFormat` picks the format: the `format` argument, else the output file's extension, else wav. An explicit `format` wins over the extension, so `speak(text, "a.wav", format: "mp3")` writes mp3 bytes into `a.wav`. The wrapper's docs say so.

wav is written by `encodeWav`. mp3 and m4a go through `encodeWithFfmpeg`: the WAV bytes are piped to an `ffmpeg` process on stdin, which writes a temp file under the OS temp directory, and the bytes of that file are published with the same create-only write wav uses. ffmpeg writes a file rather than stdout because the m4a container needs a seekable output. The temp file is removed in a `finally`, through the contained `remove`.

`_validateSpeakArgs` calls `assertFfmpegAvailable` for mp3 and m4a before any interrupt, so a missing encoder is reported before anyone is asked to approve a download or a write.

## Where models live

`resolveModelsDir(override)` decides: the `modelsDir` argument when it is a non-empty string, then `AGENCY_KOKORO_MODELS_DIR`, then `~/.agency/models/kokoro`. Every function below it takes the resolved directory as a parameter, so nothing reads the environment except `resolveModelsDir`. The CLI passes `resolveModelsDir(null)`.

## Six problems in kokoro-js 1.2.1

`kokoro-js` is pinned exactly, because the code below depends on how 1.2.1 behaves.

1. **`generate()` silently truncates.** Kokoro reads at most 510 phoneme tokens. `splitToFit` cuts every sentence to at most 250 characters. The integration test fails if a 40-sentence passage comes out under 200 seconds.
2. **`stream()` with a string never finishes.** It never closes its splitter. The package does not use `stream()`. It iterates the splitter synchronously and calls `generate()` once per piece.
3. **`RawAudio.save()` writes float samples.** `encodeWav` writes 16-bit PCM instead.
4. **Importing kokoro-js adds process listeners.** phonemizer's WebAssembly build adds `uncaughtException` and `unhandledRejection` listeners that rethrow. They crash a host program that handles those events itself. `kokoroModel.ts` imports `listenersBefore.js`, then kokoro-js, then `listenersAfter.js`, which removes whatever was added. Keep that order, and keep `kokoroModel.ts` the only module that imports kokoro-js. `tests/kokoroModel.test.ts` fails if a listener survives.
5. **`TextSplitterStream` is slow on long text.** Its work grows with the square of the text it holds. `sentenceWindows` cuts text between sentences into windows of at most 1,000 characters, and `textPieces` gives each window its own splitter. `tests/kokoroModel.test.ts` fails if splitting a long run of punctuation takes more than a few seconds.
6. **`TextSplitterStream` cuts before some closing marks.** It doesn't know curly quotes, so it splits `“What?!” she said.` into `“What?!` and `” she said.` `joinClosers` puts a piece that starts with a closing mark back on the piece before it. A curly quote or a bracket counts as closing unless a letter or digit follows it, as in `’Twas late.` A straight quote may also open a sentence, as in `"...what?" he said.` So it counts only when a space, the end of the text, a comma, a colon, a semicolon or a full stop follows it.

The model makes a noise for text with no letters or digits. `blankWordlessLines` empties a line such as `* * *` before the splitter can put it at the start of the next sentence. `textPieces` then drops any piece that has no words, and `synthesize` returns silence when none are left.

## Memory

`synthesize` converts each sentence's audio to 16-bit samples as soon as the model returns it, and `encodeWav` copies those samples into the file's bytes once. The whole file is in memory before it is written, so `speak` refuses text over 50,000 characters.

## Models on disk

Each model has its own directory: `<modelsDir>/<model>/onnx-community/Kokoro-82M-v1.0-ONNX/`. The downloader's record, `.agency-model.json`, lists only the files of the last snapshot fetched into a directory. Two models sharing a directory would each erase the other from the record.

`downloadHubSnapshot` from agency-lang does the download, from a snapshot built from `models.lock.json`. It never asks the Hub for the file list. Every lockfile entry has a `sha256`, so the downloader hashes every file, including the small JSON files.

`downloadPinned` in `src/pinnedDownload.ts` gives each download a working folder of its own, beside the model's folder:

```
Kokoro-82M-v1.0-ONNX.download.my-mac.4242-0.<uuid>/   a download running on my-mac, in process 4242, thread 0
Kokoro-82M-v1.0-ONNX.download/                        one that stopped, waiting to be carried on
Kokoro-82M-v1.0-ONNX/                                 the finished model
```

`downloadSnapshot` first hashes the files that are in the model's folder already, and fetches only the ones that are missing or wrong. When every new file has passed its check, it moves them into place one at a time and writes the record last. Without the record, the model doesn't count as installed. It never replaces the folder itself, because people keep files of their own in there. When another download finished first, its copy stays. whisper-local's `docs/DEV.md` says how the working folders work, under "How a download works". A test in each package fails when the two copies of `pinnedDownload.ts` differ.

`modelStatus` checks the record and the size of each file on disk. It does not hash the files. `agency-kokoro verify` does.

The package imports `env` from `@huggingface/transformers` directly, because kokoro-js's own `env` export only wraps `wasmPaths`. Keep `@huggingface/transformers` pinned to the version kokoro-js resolves, so both load the same copy.

## Tests

| File | Needs |
|---|---|
| `wav`, `textChunks`, `argumentChecks`, `audioFormat`, `lockfile`, `modelStore` | Nothing |
| `downloadSnapshot` | A small server on this machine, `tests/fakeHub.ts` in whisper-local. No internet |
| `ffmpeg`, and the format cases in `speak` | ffmpeg on the PATH. They are skipped without it |
| `kokoroModel` | kokoro-js installed. No model |
| `speak` | A fake `KokoroTTS`. No model |
| `reject`, `download` | `make`, because they run the programs in `tests/agency/` with the agency CLI |
| `integration` | `AGENCY_RUN_SLOW=1` and the `fp32` model, from `agency-kokoro pull fp32` |

Tests delete temp directories only through `tests/tempDir.ts`, which refuses anything not directly under the temp directory.

The `reject` and `download` tests run Agency programs that import `../../index.agency`, and the CLI recompiles that import into `index.js` with module ids relative to the test's temp working directory. After running them, regenerate the committed file from the package directory with `pnpm run build` before committing, or `index.js` carries a path from your machine.

## Updating kokoro-js

1. Check whether problems 2, 4, 5, and 6 above still exist. The tests catch problems 4 and 5. For problem 6, take out `joinClosers` and run `tests/kokoroModel.test.ts`.
2. Compare the voice table. The integration test compares `VOICES` with the loaded model's table.
3. Pin `@huggingface/transformers` to the version the new kokoro-js resolves.
