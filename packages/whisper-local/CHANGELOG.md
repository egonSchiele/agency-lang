## Unreleased
`transcribe` no longer needs `ffmpeg` for WAV files that hold 16 kHz mono sound with 16-bit samples. It still uses `ffmpeg` for every other file.

## Dec 3 2026 — v0.0.5
Voice detection and beam search, on by default. These will help reduce repetition in the transcription.