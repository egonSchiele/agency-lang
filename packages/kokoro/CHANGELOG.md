## Unreleased

You don't need to change anything to upgrade. Models you have already downloaded still work.

### New: download a model from TypeScript

The package now exports the functions that `download` and `speak` use themselves:

```ts
import { downloadModel, modelStatus } from "@agency-lang/kokoro";

if (!modelStatus("fp32").installed) {
  await downloadModel("fp32", null, {
    onEvent: (event) => {
      if (event.kind === "bytes") {
        console.log(`${event.done} of ${event.total} bytes`);
      }
    },
  });
}
```

- `modelStatus` says whether a model is on disk. It never uses the network.
- `downloadModel` reports its progress, and you can cancel it with a `signal`.
- A download that fails rejects with a `ModelDownloadError`. Its `problem` says whether the connection, the disk or the file was at fault.

`@agency-lang/whisper-local` has the same functions, options and events.

### Better downloads

- Two downloads of one model at the same time no longer damage each other. That includes two computers or containers that share a models directory, as long as their host names differ.
- A cancelled download loses less. The next one fetches at most 32 MB again.
- A full disk no longer keeps the part that arrived, so you get the space back.
- A download that an earlier version left half finished starts again from the beginning.

### Better speech

- A closing quotation mark or bracket stays with its sentence. `“You did what?!” she said.` used to be cut before the closing mark, which put a pause in the middle and a stray sound after it.
- Lines with no letters or digits, such as a `* * *` between two scenes, are left out instead of being spoken. Text with nothing else in it gives half a second of silence.

## Dec 4 2026 — v0.1.2
update to work with Agency version 0.52.0