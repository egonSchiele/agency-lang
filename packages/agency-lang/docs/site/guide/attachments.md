---
name: Attachments
description: Explains how to send images and files to the model in an LLM call, using the `image()` and `file()` builders from `std::thread`.
---

# Attachments

So far, in all the LLM calls we have made, the first argument has been a string:

```ts
const answer = llm("What is the capital of India?")
```

But `llm()`'s first argument can also be an **array**. Arrays let you mix text with image and
file attachments. To include images and files, use `image()` and `file()` from `std::thread`:

```ts
import { image, file } from "std::thread"

node main() {
  const answer = llm([
    "What's in this image, and how does it relate to the report?",
    image("./diagram.png"),
    file("./report.pdf"),
  ]) with approve
  print(answer)
}
```

`image(source)` and `file(source)` accept a local path, an `http(s)` URL, or a
`data:` URI:

```ts
image("./diagram.png")                         // local path
image("https://example.com/a.jpg")             // http(s) URL
image("data:image/png;base64,iVBORw0KGgo...")  // data: URI
```

You can also pass in base64 data directly, but you must set `base64: true` and provide a MIME type:

```ts
image(data, mimeType: "image/png", base64: true)
file(data, mimeType: "application/pdf", base64: true)
```

Sending a file to a model provider needs approval. `image`, `file`, and `audio` raise an interrupt before they attach something from outside your program:

| Source | Interrupt |
| --- | --- |
| A local path | `std::viewFile`, with the file's `dir` and `filename` |
| An `http(s)` URL | `std::http::fetch` |
| A `data:` URI, or `base64: true` | None. Your program already has the data. |

```ts
const answer = llm(["Summarize this report", file("./report.pdf")]) with approve
```

If the interrupt is rejected, `llm()` returns a failure and sends nothing. The file is read when the message is sent, not when it is approved, so a file that changes in between is sent with its new contents. To send exactly what you read, use `readBinary` and attach the result.

A path that names a symlink, or a file that does not exist, is a failure too. This stops a link in a folder you approved from sending a file outside it.

These interrupts come from `image`, `file`, and `audio`. An attachment you write out by hand, as an object with `source: { kind: "path", path: … }`, raises nothing. When you run code you do not trust, set [`restrictChildModelCalls`](/guide/handlers#code-you-run-in-a-child-process), which refuses one.

`attachmentFromBase64(data, mimeType)` makes an image or a file from data alone. It raises nothing. Use it for a top-level constant, and in a program compiled for the browser, which has no files for `image()` to read.

The `file` function also takes an optional `filename` argument, which is the filename shown to the model. It defaults to the source's basename.



You can also use the array form with functions like `userMessage()` from `std::thread`:

```ts
import { userMessage, image } from "std::thread"

userMessage(["Here's the screenshot I mentioned", image("./screenshot.png")]) with approve
```

For local image-input chat, see [chat with pictures on a Mac](using-local-models.md#chat-with-pictures-on-a-mac).
