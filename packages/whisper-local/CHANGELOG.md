## Unreleased
Run `agency-whisper build` again after you upgrade.

**Voice detection now keeps more of what is said next to a pause.** The old settings cut off words that start softly, and dropped words shorter than a quarter of a second. You don't need to change anything. You may notice three things:

- Transcripts have a few more words in them.
- `large-v3` leaves out full stops and capitals more often, mainly in short files. The new `example` option fixes that.
- A loud buzz or a very short noise is a little more likely to be written down as words.

`transcribe` has a new option, `example`. Give it a few sentences in the style you want, and Whisper copies their punctuation and capitals. It is off by default. The README says what can go wrong.

`transcribe` no longer needs `ffmpeg` for WAV files that hold 16 kHz mono sound with 16-bit samples. It still uses `ffmpeg` for every other file.

Fixed a memory error in whisper.cpp that could crash the program when speech ran close to the end of the file.

## Dec 3 2026 — v0.0.5
Voice detection and beam search, on by default. These will help reduce repetition in the transcription.