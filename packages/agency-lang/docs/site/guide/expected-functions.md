---
name: Expected functions
description: How Agency code declares a function it expects the host app to provide with `expected def`, and how the app provides it from TypeScript.
---

# Expected functions

An app that runs Agency code can offer it functions of its own. The Agency code says which ones it expects:

```ts
expected def displayImage(path: string): Result<null>

export def showChart(data: number[]): Result<null> {
  return displayImage("/tmp/chart.png")
}
```

The app provides them when it starts a run:

```ts
import { nodeHost } from "agency-lang/runtime";
import { main } from "./charts.js";

const host = nodeHost({
  functions: {
    displayImage: {
      run: async ({ path }) => {
        await appWindow.showImage(path);
        return null;
      },
    },
  },
});

const result = await main({ host });
```

The two sides are matched by name. `run` gets the call's arguments by parameter name.

## What the app writes

- **Check the arguments.** Agency does not check them against the declaration, so `run` should.
- **Return a plain value, and throw on an error.** A thrown error becomes a failure in the Agency code. When the declaration returns a `Result`, the value comes back wrapped in a success. A return type like `Result<string> | null` is refused: write `Result<string | null>`.
- **Assume any call can come.** If you let child processes use [your own TypeScript](/guide/handlers#letting-a-child-use-typescript), it can call these functions without raising their interrupts. Provide only functions it may call freely.
- **Use JSON values.** The arguments and the returned value are copied through JSON.
- **Pass the host again on a resume.** A resume does not remember it:

  ```ts
  await respondToInterrupts(result.data, responses, { invocation: { host } });
  ```

## Code you run in a child process

`run`, `runFile`, `runFunction`, and `learn` from `std::agency` run a program in a child process. That program reaches the functions of the host that started yours:

```ts
// tool.agency, run with runFile() from a program whose host provides openUrl
export expected def openUrl(url: string): Result<string> raises <app::openUrl>
```

- The function itself runs in your process. The child sends the arguments and waits for the value.
- The approval comes to your program, like every [interrupt a child raises](/guide/handlers#code-you-run-in-a-child-process).
- **A child can approve its own call.** When your handlers and policy have no answer, `openUrl(url) with approve` in the child is the only vote, and the call is made without asking you. If you run code you do not trust, set `sandbox.unansweredChildInterrupts` to `"propagate"`, so that the call waits for your answer:

  ```ts
  await main({
    host,
    hostConfig: { sandbox: { unansweredChildInterrupts: "propagate" } },
  });
  ```

- A file that needs a function your host lacks fails when it starts, and `learn` fails on it.
- A process started with `spawn` gets none of the host's functions.

## An expected function is an ordinary function

Apart from its body, an expected function is a `def`. You can export it, mark it `destructive`, and pass it to a model as a tool. Its tool description comes from a docstring:

```ts
expected def displayImage(path: string): Result<null> {
  """
  Show an image to the person.

  @param path - The image file to show
  """
}
```

## Required and optional

A declaration with no body, or with only a docstring, is required. A program with a required function does not start on a host that lacks it:

```
MissingHostFunctionError: This program needs the host function displayImage, which the node host does not provide. displayImage is declared in tools/charts.agency.
```

Give the function a body to make it optional. The body runs when the host does not provide the function:

```ts
expected def displayImage(path: string): Result<null> {
  print("Image saved at ${path}")
  return success(null)
}
```

`agency run`, `agency debug`, `agency test`, and `agency serve` provide no functions. They refuse a program with a required function and run every fallback body.

## Asking for approval before a call

The app decides which functions need approval. It gives the function an `interrupt`:

```ts
openUrl: {
  interrupt: { effect: "app::openUrl", message: "Open this page?" },
  run: async ({ url }) => { ... },
}
```

Before each call, Agency raises an [interrupt](/guide/interrupts) with that effect and message. The interrupt's data is the call's arguments, so a [policy](/guide/policies) can match on them:

```json
{
  "app::openUrl": [
    { "match": { "url": "https://github.com/*" }, "action": "approve" }
  ]
}
```

The declaration has to list the effect:

```ts
expected def openUrl(url: string): Result<null> raises <app::openUrl>
```

- The listed effects count as the function's own [effects](/guide/effects-and-raises), so a caller marked `raises <>` cannot call it.
- A call is refused when the host's `interrupt` uses an effect the declaration does not list. It is never made without the interrupt.
- List effects by name. An effect set's name or `<*>` is refused here.
