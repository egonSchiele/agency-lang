# @agency-lang/kokoro

Turn text into speech on your own machine with the Kokoro model. You don't need an API key, and your text never leaves your machine.

## Installation

```sh
npm install @agency-lang/kokoro
```

The model runs on your CPU through ONNX Runtime. ONNX Runtime ships prebuilt binaries for macOS, Linux, and Windows, so nothing needs to compile.

Two dependencies ask to run an install script. You can leave both scripts blocked, and pnpm 10 and later blocks them by default.

1. `onnxruntime-node` already bundles its CPU binaries. Its script downloads GPU binaries, which this package does not use.
2. `sharp` installs its binary as an optional dependency. Its script only checks that the binary is there.

## Usage

```ts
import { speak } from "pkg::@agency-lang/kokoro"

node main() {
  handle {
    const path = speak("The build finished. Three tests failed.", "build-report.wav")
    print("Wrote ${path}")
  } with (intr) {
    if (intr.effect == "kokoro::download") {
      return approve()
    }
    if (intr.effect == "kokoro::speak") {
      return approve()
    }
    return reject()
  }
}
```

`speak` writes an audio file and returns its path. If you leave out the output file, `speak` writes a new file in the temp directory. It never overwrites a file that already exists.

## Formats

`speak` writes wav, mp3, or m4a. The format comes from the `format` argument when you pass one, otherwise from the output file's extension, otherwise it is wav:

```ts
speak(text, "report.mp3")                   // mp3, from the extension
speak(text, "report.wav", format: "m4a")    // m4a, because format wins
speak(text)                                 // wav, in a temp file
```

A four-minute wav is about 11 MB. The same audio is about 3 MB as mp3 or m4a, and both play in a browser's audio element.

mp3 and m4a are encoded by `ffmpeg`, which must be on your PATH. `speak` checks for it before asking any question, and tells you how to install it when it is missing. wav needs nothing.

| Platform | Install ffmpeg |
|---|---|
| macOS | `brew install ffmpeg` |
| Debian/Ubuntu | `sudo apt install ffmpeg` |
| Fedora | `sudo dnf install ffmpeg` |
| Windows | [ffmpeg.org/download.html](https://ffmpeg.org/download.html), then add it to PATH |

## Interrupts

| Effect | When | Payload |
|---|---|---|
| `kokoro::download` | A call that needs a model this machine does not have | `model`, `sizeBytes`, `source`, `dir` |
| `kokoro::speak` | Every `speak` call, before the file is written | `textLength`, `voice`, `outputFile`, `format` |

## Downloading ahead of time

`speak` downloads a missing model on its first call. To fetch it earlier, call `download`, which raises the same `kokoro::download` interrupt and returns the model's directory. It does nothing when the model is already there.

```ts
import { download, speak } from "pkg::@agency-lang/kokoro"

node main() {
  const dir = download("fp32") with approve
  print("Model in ${dir}")
}
```

From a shell:

```sh
npx -p @agency-lang/kokoro agency-kokoro pull fp32
```

## Downloading from TypeScript

The package also exports two TypeScript functions. These raise no interrupts, so your program decides when to ask.

```ts
import { downloadModel, ModelDownloadError, modelStatus } from "@agency-lang/kokoro";

const cancel = new AbortController();

if (!modelStatus("fp32").installed) {
  try {
    await downloadModel("fp32", null, {
      signal: cancel.signal,
      onEvent: (event) => {
        if (event.kind === "bytes") {
          console.log(`${event.done} of ${event.total} bytes`);
        }
      },
    });
  } catch (err) {
    if (err instanceof ModelDownloadError && err.problem === "disk-full") {
      console.log("Free some space and try again.");
    }
    throw err;
  }
}
```

The second argument of both functions is the models directory. `null` means the default.

**`modelStatus(model, modelsDir?)`** returns `{ installed, sizeBytes, source, dir }`. A model is installed when the download finished and every file still has the size it should. It doesn't read the model files or use the network. Each call after the first takes about a tenth of a millisecond, so you can call it as often as you like.

**`downloadModel(model, modelsDir?, options?)`** fetches a missing model and checks every file against its pinned hash.

- For a progress bar, use the `bytes` events. `done` and `total` count all the files together. The last one comes before the files are checked, so wait for `downloadModel` to finish before you say it worked.
- When you abort `signal`, it rejects with the signal's reason.
- When a download is cancelled or the connection is lost, call `downloadModel` again to carry on from where it stopped.
- When your `onEvent` throws, the download stops and rejects with your own error.
- An unknown model name throws an ordinary `Error` that lists the choices. `modelStatus` does the same.
- A download that fails rejects with a `ModelDownloadError`. Its `message` is ready to show to a person, and its `problem` is one of these:

| `problem` | What happened | What is kept |
|---|---|---|
| `connection` | The server couldn't be reached, or the connection was lost | What had arrived |
| `disk-full` | There was no room for the files | Nothing, so the space is free again |
| `wrong-hash` | A file arrived whole but isn't the pinned one | Nothing |
| `other` | Anything else, such as a directory that can't be written to | What had arrived |

A lost connection is tried again for about 15 seconds before `downloadModel` rejects. Aborting during one of those waits can take up to 8 seconds. A server that stops sending part way is given up on after about 5 minutes. One that never answers at all takes about 25, so give people a way to cancel.

A cancelled download leaves what had arrived in `<model>/onnx-community/Kokoro-82M-v1.0-ONNX.download`, in the models directory. Delete that folder if you don't want to carry on. When the program was killed part way, the folder's name has more after `.download`.

Importing the package loads ONNX Runtime, which takes about a quarter of a second.

## Models

| Model | Download | Speed on an Apple Silicon CPU |
|---|---|---|
| `fp32` (default) | 326 MB | 4 minutes of audio in about 60 seconds |
| `q8` | 92 MB | 4 minutes of audio in about 100 seconds |

Both models come from the Hugging Face repo `onnx-community/Kokoro-82M-v1.0-ONNX`. `models.lock.json` pins that repo to one commit and lists a SHA-256 hash for every file. The download checks each file against its hash.

Models are saved under a models directory, one subdirectory per model. `speak` and `download` pick the directory from the first of these that is set:

1. Their `modelsDir` argument, for example `speak(text, "out.mp3", modelsDir: "/data/models")`.
2. The `AGENCY_KOKORO_MODELS_DIR` environment variable.
3. `~/.agency/models/kokoro/`.

The `kokoro::download` interrupt names the directory in its `dir` field, so a handler can see where the files will go.

You can also copy a model's files into place yourself, for example into `fp32/onnx-community/Kokoro-82M-v1.0-ONNX/` in the models directory. Then run `agency-kokoro pull`, or approve the download that `speak` asks for. Files whose hashes match are kept, and only the others are downloaded. Other files in that directory are left alone.

To check the files on disk against their hashes again, run:

```sh
npx -p @agency-lang/kokoro agency-kokoro verify fp32
```

## Voices

`voices()` lists all 28 voices. Each voice speaks American or British English and has a grade from A to F. The grade comes from the [Kokoro model card](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md). It rates the quality of the audio the voice was trained on, and how much of that audio there was.

These four voices have the best grades:

| Voice | Grade |
|---|---|
| `af_heart` | A |
| `af_bella` | A- |
| `af_nicole` | B- |
| `bf_emma` | B- |

## Limits

- `text` can be at most 50,000 characters. For longer text, call `speak` several times.
- Lines with no letters or digits, such as `* * *`, are not spoken. Text with nothing else in it gives half a second of silence.
- Speed ranges from 0.5 to 2.
- Output is 16-bit mono WAV at 24,000 Hz.
- This package changes two transformers.js settings for the whole process. It turns off downloading models from the network, and it sets the directory that local models load from. Other code in the same process that uses transformers.js gets these settings too.

## License

ISC. The Kokoro model weights are Apache-2.0.
