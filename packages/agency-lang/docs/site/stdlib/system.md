---
name: "system"
description: "Talk to the host OS: read command-line args and environment variables, find the current directory, show notifications, take screenshots, open URLs, and read from stdin."
---

# system

Talk to the host OS: read command-line args and environment
variables, find the current directory, show notifications, take screenshots,
open URLs, and read from stdin.

  ```ts
  import { args, env, notify } from "std::system"

  node main() {
    const home = env("HOME") with approve
    notify("Done", "Processed ${args().length} arguments")
  }
  ```

## Effects

### std::screenshot

```ts
effect std::screenshot {
  filepath: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L33))

### std::exit

```ts
effect std::exit {
  code: number
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L34))

### std::env

```ts
@always(name)
effect std::env {
  name: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L36))

### std::setEnv

```ts
@always(name)
effect std::setEnv {
  name: string;
  value: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L38))

### std::openUrl

```ts
@always(host)
effect std::openUrl {
  url: string;
  host: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L40))

### std::notify

```ts
effect std::notify {
  title: string;
  body: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L41))

## Functions

### notify

```ts
notify(title: string, message: string): boolean raises <std::notify>
```

Show a native OS notification. Returns true if it was sent.

If the interrupt is rejected, the call returns a failure. To use it as a
  condition, write `if (notify("Build", "Done") == true)`.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| title | `string` |  |
| message | `string` |  |

**Returns:** `boolean`

**Throws:** `std::notify`

**Needs:** `subprocess`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L48))

### screenshot

```ts
screenshot(
  filepath: string,
  x: number = -1,
  y: number = -1,
  width: number = -1,
  height: number = -1,
  allowedPaths: string[] = [],
) raises <std::screenshot>
```

Take a screenshot and save it to a file. Pass x, y, width, and height to capture a specific region.

Ctrl-C, a race loss, or a time-guard abort interrupts an in-progress
screencapture.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| filepath | `string` |  | Path to save the screenshot |
| x | `number` | -1 | X coordinate of the capture region; -1 for the full screen |
| y | `number` | -1 | Y coordinate of the capture region; -1 for the full screen |
| width | `number` | -1 | Width of the capture region; -1 for the full screen |
| height | `number` | -1 | Height of the capture region; -1 for the full screen |
| allowedPaths | `string[]` | [] | Only allow saving under these path prefixes |

**Throws:** `std::screenshot`

**Needs:** `fileRead`, `subprocess`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L62))

### exit

```ts
exit(code: number = 0) raises <std::exit>
```

Terminate the process with an exit code.

Flushes pending Statelog deliveries before terminating. Other pending work
and cleanup may not finish.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| code | `number` | 0 | Zero for success, nonzero for failure. |

**Throws:** `std::exit`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L92))

### args

```ts
args(): string[]
```

Return the command-line arguments passed to the Agency program (excluding the node executable and script path).

**Returns:** `string[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L104))

### cwd

```ts
cwd(): string
```

Return the run's current working directory as an absolute path.

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L111))

### env

```ts
env(name: string): string | null
```

Read an environment variable, or return null if unset or access is denied.

The keys Agency signs and encrypts checkpoints with always read as unset,
without asking: `AGENCY_CHECKPOINT_KEY`, `AGENCY_CHECKPOINT_KEY_OLD`, and
`AGENCY_CHECKPOINT_ENCRYPTION_KEY`.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| name | `string` |  |

**Returns:** `string | null`

**Throws:** `std::env`

**Needs:** `env`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L135))

### setEnv

```ts
setEnv(name: string, value: string): Result raises <std::setEnv>
```

Set an environment variable on the host.

On the Node host, the change affects this process and child processes
started afterward. It does not change the launching shell's environment.
In a child process held by `sandbox.restrictChildModelCalls` it always fails.

It refuses, without asking, any variable that decides what the program may
do or that loads code, such as `AGENCY_RUN_POLICY`, `HOME`, and
`NODE_OPTIONS`. Set those before the program starts. To set one for a single
shell command, put it in the command: `HOME=/tmp/work npm test`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| name | `string` |  | A nonempty variable name without = or NUL bytes |
| value | `string` |  | Must not contain NUL bytes |

**Returns:** `Result`

**Throws:** `std::setEnv`

**Needs:** `env`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L160))

### isTTY

```ts
isTTY(): boolean
```

Return whether standard input is connected to a terminal.

Use this to distinguish interactive input from piped or redirected input.

**Returns:** `boolean`

**Needs:** `terminal`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L182))

### readStdin

```ts
readStdin(): string
```

Read piped or redirected standard input as text, waiting until the stream closes.

**Returns:** `string`

**Needs:** `terminal`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L190))

### openUrl

```ts
openUrl(url: string): Result raises <std::openUrl>
```

Open a URL in the user's default browser.

macOS-only. Ctrl-C, a race loss, or a time-guard abort kills the in-flight
`open` subprocess.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| url | `string` |  |

**Returns:** `Result`

**Throws:** `std::openUrl`

**Needs:** `subprocess`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L206))

### setTitle

```ts
setTitle(title: string): void
```

Set the process title shown in system monitors.

Use a descriptive title to distinguish several running agents in system
monitors and `ps` output.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| title | `string` |  |

**Returns:** `void`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/system.agency#L222))
