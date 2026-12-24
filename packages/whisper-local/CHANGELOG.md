## Unreleased
Run `agency-whisper build` again after you upgrade.

A download that version 0.0.5 left half finished stays in the models folder as `ggml-<name>.bin.partial`. Nothing uses that file any more, so you can delete it.

### Breaking: `transcribe` asks before it downloads

`transcribe` used to download a missing model without asking. It now raises `whisper::download` first. The question gives the model, the size in bytes, the web page the files come from, and the folder they go in.

**In Agency code,** approve the question in a handler:

```ts
handle {
  const text = transcribe("interview.m4a", "en", "base.en")
  print(text)
} with (intr) {
  if (intr.effect == "whisper::download") {
    return approve()
  }
  return pass()
}
```

Or add it to your policy file:

```json
{
  "whisper::download": [{ "action": "approve" }]
}
```

A program that does neither pauses at the question when the model is missing. The type checker warns about each call that has no handler. Nothing changes for a model that is already on your disk.

**In TypeScript,** `transcribe` no longer downloads at all. When the model is missing it rejects with an error that starts "whisper-local: the base.en model is not installed". Download it first:

```ts
import { downloadModel, modelStatus, transcribe } from "@agency-lang/whisper-local";

if (!modelStatus("base.en").installed) {
  await downloadModel("base.en");
}
const text = await transcribe("interview.m4a", "en", "base.en");
```

**A model file must now have the exact size of the pinned one.** A file that was cut short used to count as installed. If you put a model in the folder yourself and its size is different, `transcribe` asks to replace it.

### New: download a model ahead of time

- `download` is a new Agency function. It fetches a model before the first `transcribe` call needs it, and returns the folder.
- `modelStatus` says whether a model is on disk. It never uses the network.
- `downloadModel` reports its progress, and you can cancel it. The next download carries on from where the last one stopped.
- Two downloads of one model at the same time no longer damage each other. That includes two computers or containers that share a models folder, as long as their host names differ.
- A download that fails rejects with a `ModelDownloadError`. Its `problem` says whether the connection, the disk or the file was at fault.
- `transcribe` and `download` take a `modelsDir` argument, for a folder other than the default.

### New: stop a transcription

Pass a `signal` to `transcribe` in TypeScript and abort it to stop Whisper. An Agency program stops Whisper when its run is cancelled. The model stays loaded, so the next call is as fast as before.

### Fixed

- `transcribe` checks that the audio file is there before it asks to download a model.
- Ending a Node worker thread during a transcription no longer ends the whole program.

### Better transcripts

**Voice detection now keeps more of what is said next to a pause.** The old settings cut off words that start softly, and dropped words shorter than a quarter of a second. You don't need to change anything. You may notice three things:

- Transcripts have a few more words in them.
- `large-v3` leaves out full stops and capitals more often, mainly in short files. The new `example` option fixes that.
- A loud buzz or a very short noise is a little more likely to be written down as words.

`transcribe` has a new option, `example`. Give it a few sentences in the style you want, and Whisper copies their punctuation and capitals. It is off by default. The README says what can go wrong.

`transcribe` no longer needs `ffmpeg` for WAV files that hold 16 kHz mono sound with 16-bit samples. It still uses `ffmpeg` for every other file.

Fixed a memory error in whisper.cpp that could crash the program when speech ran close to the end of the file.

## Dec 3 2026 — v0.0.5
Voice detection and beam search, on by default. These will help reduce repetition in the transcription.