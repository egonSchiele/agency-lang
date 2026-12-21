# Expected functions: functions the host provides

## The problem

An app that embeds Agency has features of its own that Agency code should be able to use. Perry, a desktop app whose agent is written in Agency, wants a third-party tool to be able to show an image to the person.

Today a tool does this with `emit`:

```ts
import { emit } from "std::statelog"

export def showChart(data: number[]) {
  emit({ type: "displayImage", path: "/tmp/chart.png" })
}
```

Perry's `onEmit` callback sees the event and shows the image. The tool never learns whether that worked, because `emit` returns nothing.

## The solution

Agency code declares a function it expects the host to provide. The host provides it.

The Agency side:

```ts
expected def displayImage(path: string): Result<null>

export def showChart(data: number[]): Result<null> {
  return displayImage("/tmp/chart.png")
}
```

The host side, in TypeScript:

```ts
const host = nodeHost({
  functions: {
    displayImage: {
      run: async ({ path }, call) => {
        await perryWindow.showImage(path);
        return null;
      },
    },
  },
});

const result = await main({ host });
```

The two sides are matched by name. The host reads nothing from the Agency declaration, and Agency reads nothing from the TypeScript function. Each side checks its own inputs.

## The rules

### The declaration

```ts
expected def openUrl(url: string): Result<null>
```

- `expected` goes in front of `def`, like `destructive` and `handoff`.
- A declaration with no body must state its return type.
- A file that uses a host function declares it. There is no shared declarations file and no special import.
- A call to an expected function looks like any other call.

An expected function is a `def` whose body the host supplies. Everything else about it is an ordinary `def`:

- It can be exported.
- It can carry other markers, such as `expected destructive def`.
- It can be passed in a `tools:` list, so a model can call it with no wrapper. The tool's schema comes from the declared parameters, as it does for any `def`.

The tool's description comes from a docstring. A declaration can have a body that holds only a docstring:

```ts
expected def displayImage(path: string): Result<null> {
  """
  Show an image to the person.

  @param path - The image file to show
  """
}
```

A body with only a docstring is not a fallback. The function is still required. Comments do not count as statements, so a docstring and a comment is still no fallback.

The compiler refuses an expected function in the standard library.

### A fallback body makes the function optional

```ts
expected def displayImage(path: string): Result<null> {
  print("Image saved at ${path}")
  return success(null)
}
```

- When the host provides `displayImage`, the host's function runs and the body is ignored.
- When the host does not, the body runs as an ordinary function body.
- A declaration with no body, or with only a docstring, is required. A declaration whose body has a statement is optional.
- The choice is made once per call and saved with the run. A call that paused inside the fallback body resumes inside the fallback body, even on a host that now provides the function. A call that paused at the host's interrupt resumes there, and fails with a message that names the function when the host no longer provides it.

### The check before the run

Suppose a program declares two required functions and the host provides one:

```ts
expected def displayImage(path: string): Result<null>
expected def openUrl(url: string): Result<null>
```

The run refuses to start. The TypeScript call that started it throws `MissingHostFunctionError`:

```
This program needs the host function openUrl, which the node host does not provide. openUrl is declared in tools/docs.agency.
```

- The check covers the program that was started: every required expected function in the entry module and in every module it imports. Another program loaded in the same process is not part of it.
- It runs before the first statement of a node run, a call of an exported function, a resume, and a replay. All four choose the run's host in one place, and the check is made there once.
- A tool author who wants a tool to work without a host function gives that function a fallback body.
- Plain `agency run` uses a host with no functions. A program whose expected functions all have bodies runs there. Any other program is refused.

### The host's side

```ts
type HostFunction = {
  run: (args: Record<string, unknown>, call: HostCall) => Promise<unknown>;
  /** The interrupt to raise before each call. Absent means none. */
  interrupt?: HostInterrupt;
};

type HostInterrupt = {
  effect: string;
  message: string;
};

type HostCall = {
  /** Aborted when the run is cancelled. */
  signal: AbortSignal;
};
```

- `args` holds the call's arguments by parameter name, as the Agency declaration named them.
- Arguments and the returned value must be JSON values. The runtime copies them through JSON in every case, so a function behaves the same in one process and across a child process.
- The host function checks its own arguments. Agency does not check them, and it does not check the returned value against the declared return type.
- A thrown error becomes a failure in the Agency code, as it does for any function.
- When the declared return type is written as `Result<...>`, the runtime wraps the returned value in `success`. An alias of a `Result` type is not seen. So a host function returns a plain value and throws on an error. Any other return type gets the value as it is.
- `nodeHost`, `browserHost`, and `memoryHost` all take `functions` and hand it to `makeHost`, which builds every host. A host given none has an empty table.
- A host function is not told who is calling. `intr.from`, the existing record of where an interrupt came from, is empty for a child process, because a child counts as part of the program. So it would be empty here too. Naming the tool pack needs a record that does not exist yet.

### An interrupt before the call

The host decides which functions need approval:

```ts
openUrl: {
  interrupt: { effect: "perry::openUrl", message: "Open this page?" },
  run: async ({ url }) => { ... },
}
```

Before each call of `openUrl`, the runtime raises an interrupt with that effect and message. The interrupt's data is the call's named arguments, here `{ url: "https://example.com" }`.

- Handlers and policies treat it like any interrupt. This policy approves one site:

  ```json
  {
    "perry::openUrl": [
      { "match": { "url": "https://github.com/*" }, "action": "approve" }
    ]
  }
  ```

- An approval makes the call. A rejection returns a failure and makes no call.
- The interrupt is raised on every call. One approval covers one call.
- A host function cannot raise an interrupt from inside `run`.
- A fallback body runs with no interrupt from the host, since the host has no entry for the function. The body can raise its own.
- At an approval prompt, the answers that need only the effect's name are offered. "Always approve when" is not, because the effect has no `@always` tags to say which fields a rule would pin.

**The declaration names the effects.** The compiler cannot see the host, so the declaration says which effects the host's interrupt may have:

```ts
expected def openUrl(url: string): Result<null> raises <perry::openUrl>
```

- Those effects are the function's effects, as if its body raised them. Everything that reads a function's effects works as it does for any function: `agency policy gen`, `agency doc`, the `raises` checks on callers, and the rest.
- The host still decides whether there is an interrupt. When it names an effect the declaration does not list, the call is refused with a failure that names the effect. It never goes ahead without it.
- A declaration with no `raises` clause allows no interrupt.
- The clause lists effects by name. An effect set's name or `<*>` is refused on an expected function.
- The cost: a tool author must know the effect's name, and a host that adds an interrupt to a function later breaks every tool that did not list the effect.

**Resume.** The runtime treats a call with an interrupt as these two statements:

```ts
interrupt perry::openUrl("Open this page?", { url: url })
return <the host's openUrl>({ url: url })
```

A pause and resume work as they do for any interrupt. The arguments of the call come from the saved frame. The interrupt's data is never read back.

A resume is given the host again, as today. The check before the run repeats against that host.

**The CLI.** `agency run`, `agency debug`, `agency test`, and `agency serve` use a host with no functions. They refuse a program that has a required expected function.

### Child processes

`run`, `runFunction`, and `learn` start a program in a child process. Perry runs every third-party tool this way, so this is the main path for the feature.

- **The child is told what the parent's host provides.** The `run` and `resume` instructions carry each function's name, and its effect and message when it has them. The parent rebuilds the list for every instruction, as it does the config overrides.
- **The child sees the same table shape as the parent.** In a child, each entry's `run` sends the call to the parent. The code that raises the interrupt, makes the call, and checks before the run does not know which process it is in.
- **The check before the run happens in the child,** against that list. `learn` runs a module's top-level code once in a child, so a pack that needs a missing function fails when it is learned.
- **The interrupt is raised in the child.** It reaches the parent's handlers and policy the way every child interrupt does. A child that nobody answers checkpoints and exits, as today.
- **The call is a message pair.** The child sends `hostCall` with a request id, the name, and the arguments. The parent runs the function and answers `hostResult` with the value or an error. This is the shape of `lockAcquire` and `lockGranted`.
- **A cancel in the child reaches the host's function.** The child sends `hostCancel` when its run is cancelled mid-call, and the parent aborts that call's signal.
- **Sandboxed code cannot make the call without the interrupt.** The call is reachable only through a runtime helper whose name starts with `__`, and Agency source may not use such a name. Someone who edits a checkpoint can skip the interrupt, as they can skip any other. Checkpoint signing is the guard for that.
- **A grandchild's call relays through the child,** as a lock request does.
- **A process started with `spawn` gets no host functions.** It outlives the run that started it.
- **A connected agent gets no host functions.** The `hostCall` message is handled for child processes only.

### Pause, cancel, and rewind

- A pause stops a run at its next statement. A host call in flight finishes first, as a fetch does.
- A cancel aborts `call.signal`. The host function decides what to do with it. For a call from a child process, the parent aborts the signal when the child's run is cancelled or the child exits.
- `restore` and a rewind run the call again, as they do for any imported TypeScript function.
- There is no time limit on a host call. A child process's wall clock limit bounds a call the child is waiting on.

### Tests

A test that drives a node from TypeScript passes a host with fake functions:

```ts
const host = memoryHost({
  functions: { displayImage: { run: async () => null } },
});
const result = await main({ host });
```

A `.test.json` test has no way to supply host functions in the MVP. Its program runs when every expected function has a fallback body.

## Alternatives

| Option | For | Against |
| --- | --- | --- |
| `emit` returns a value | Smallest change | No signature. A missing listener is silent. A child's callbacks are fire-and-forget, so it needs a reply path anyway. |
| An interrupt answered with a value | Exists today, crosses child processes | Any handler can answer. A tool wrapped in `with approve` gets an approval with no value, and nothing is shown. It also uses interrupt data for the action, which Agency forbids. |
| A module the host publishes | Ordinary imports | The module still needs a way to reach the parent from a child. A sandboxed child cannot import TypeScript or a package. |
| A declarations file the host compiles for types and schemas | One source of truth for signatures | Raises questions the simple design does not have: who writes the file, how a tool gets it, and how it connects to both sides. The design became hard to explain. |
| Host functions written in Agency | Could raise interrupts. Agency checks the signature. | The function must run in the parent while the parent's run is blocked waiting on the child. That is a large piece of new machinery. |

The proposed design costs some duplication. The declaration and the host function can disagree, and nothing reports that until the host's own argument check fails at a call. That is the price of keeping the two sides independent.

## What other languages do

- **Koka, Effekt, Rust, C: `extern`.** A signature with the body elsewhere. The compiler trusts the signature. This feature is the same idea with the host as "elsewhere".
- **Kotlin: `expect` and `actual`.** Each platform supplies a body. The compiler picks one at build time, which makes a fake in a test impossible. Kotlin now recommends passing an implementation at run time. This design passes the host at run time.
- **Effekt: a `default` body on an extern.** The source of the fallback body.
- **OCaml 5: an unhandled effect fails in the middle of a run.** The source of the check before the run.
- **Elm: one-way ports.** Elm refused request and reply because a host call can hang. Here a cancel aborts the call's signal, and a child's wall clock limit bounds the wait.
- **WebAssembly: imports checked when the module is loaded.** A missing import fails before any code runs.

## Left out of the MVP

- `hostFunctionMocks` in `.test.json`
- Interrupt data derived from the arguments, such as a resolved folder for a path
- A check per tool, where a pack loads the tools that can work
- The parent checking an interrupt's approval a second time when a child makes the call
- Telling a host function who is calling, such as the tool pack
- A way to give the CLI's host functions, so `agency debug` can step through a tool that needs one
- "Always approve when" for a host's effect
- A time limit on a host call
- A command that lists what a file expects

## Risks and unknowns

1. **The list of required functions is built at compile time,** from the entry module's imports. A module added to a program without recompiling its entry module is not covered until the entry module is compiled again.
2. **Adding an interrupt breaks old tools.** A tool that did not list the effect fails at the call.
3. **Signature drift.** A tool written for one host can send another host the wrong arguments under the same name. The host's own check is the only guard.
