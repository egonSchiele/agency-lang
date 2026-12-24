## Dec 3 2026 — v0.0.6
Run `agency-whisper build` again after you upgrade.

### Breaking changes
- In Agency, `transcribe` raises `whisper::download` before it downloads a missing model. Approve it in a handler or in your policy file.
- In TypeScript, `transcribe` no longer downloads models. Call `downloadModel` first, or `transcribe` rejects when the model is missing.
- A model file must have the exact size of the pinned one. If yours differs, `transcribe` treats the model as missing.

### Downloading models
- New `download` function in Agency, to fetch a model before the first `transcribe` call needs it.
- New `modelStatus` function in TypeScript, which says whether a model is on disk without using the network.
- `downloadModel` in TypeScript reports progress, can be cancelled, and resumes where the last download stopped. Failures reject with a `ModelDownloadError` that says what went wrong.
- Two downloads of the same model at the same time no longer damage each other.
- `transcribe` and `download` take a `modelsDir` argument, for a folder other than the default.
- Half-finished downloads from v0.0.5 (`ggml-<name>.bin.partial`) are no longer used. You can delete them.

### Transcription
- Voice detection keeps more of the words next to a pause. Loud buzzes and very short noises are a little more likely to be written down as words.
- `large-v3` leaves out full stops and capitals more often, mainly in short files. To fix that, give the new `example` option a few sentences in the style you want.
- You can stop a transcription by passing a `signal` to `transcribe` in TypeScript, or by cancelling the run in Agency.
- WAV files with 16 kHz mono, 16-bit sound no longer need `ffmpeg`.

### Fixes
- Fixed a memory error in whisper.cpp that could crash the program when speech ran close to the end of the file.
- `transcribe` checks that the audio file exists before it asks to download a model.
- Ending a Node worker thread during a transcription no longer ends the whole program.

## Dec 3 2026 — v0.0.5
Voice detection and beam search, on by default. These will help reduce repetition in the transcription.