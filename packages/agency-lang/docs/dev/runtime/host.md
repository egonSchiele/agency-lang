# The host

The host is everything a run takes from the platform it runs on: the terminal, environment variables, the clock, random values, and facts such as the working directory. A Node process, a browser, and a test each build one. The runtime and the standard library reach the platform only through it, so one compiled program runs on both platforms, and a test can run a program against a host it controls.

The design is `docs/superpowers/specs/2026-10-05-host-and-platforms.md`.

## The type

`lib/host/host.ts` holds the type. It imports no Node module and uses no Node global, because every platform's entry point reaches it.

```ts
export type Host = {
  name: string;
  capabilities: Capability[];
  files: HostFiles;
  network: HostNetwork;
  subprocess: HostSubprocess;
  env: HostEnv;
  terminal: HostTerminal;
  system: HostSystem;
  settings: HostSettings;
  clock: Clock;
  random: HostRandom;
};
```

The host has two kinds of part.

**A capability is a part a host may lack or refuse.** There are seven names: `fileRead`, `fileWrite`, `network`, `subprocess`, `env`, `terminal`, and `llm`. `host.capabilities` lists the ones this host has. `PART_CAPABILITY` says which capability each capability part needs: `files` needs `fileRead`, and its writing functions (`FILE_WRITE_FUNCTIONS`) need `fileWrite` as well; `network`, `subprocess`, `env`, and `terminal` need their own names.

**Every host provides the other parts.** `system`, `settings`, `clock`, and `random` have no capability name. No platform lacks a clock, and nearly every function reads the time, so a capability for it would be on every effect.

`system` is where a helper learns about the platform: `operatingSystem()` (`macos`, `linux`, `windows`, `wsl`, or `unknown`; on Node, WSL is told from Linux by reading `/proc/version` once), `cwd()`, `homeDir()`, `tempDir()`, `userId()` (the user the process runs as, for a name in a shared folder such as `/tmp`; `"0"` on Windows and on the browser and memory hosts), `moduleDir(import.meta.url)` for a file that ships beside a module, and the rest. A helper that picks a program by platform, such as the keyring over `security` or `secret-tool`, reads `operatingSystem()` and never `process.platform`; `expandPath(p, homeDir)` takes the home directory from `system.homeDir()`, and `resolveCwdPath(host, p)` the working directory from `system.cwd()`.

`system.installDir()` is where the agency-lang package is installed, for the files it ships (the stdlib's docs, skills, and prompts) and for policy patterns that name them; null where the package is bundled into the program, as in a browser. `system.realDir(dir)` is a directory's real spelling, the way a file effect spells the paths in its payload: links resolved through the part that exists, the rest as written. It is synchronous because the policy directories are resolved while a context is built.

`system` also holds what a process does rather than knows: `exit(code)`, which `lib/runtime/exitProcess.ts` calls after the pending log requests are sent; `setTitle(title)`, the process name `ps` shows; `parentChannel()`, the IPC channel to the parent when Agency forked this process for a subprocess run (null otherwise), which the callback and usage forwarders send on; and `onExit(fn)`, for the coverage collector's write at the end. These are per process, not per run, so a caller asks `defaultHost()` for them.

`PLATFORM_CAPABILITIES` is the capabilities of each platform. Node has all seven; the browser has `network`, `env`, `terminal`, and `llm`. The compiler and the default host of each platform both read it, so they cannot disagree. A function or node names the capabilities it needs with the `@capabilities` tag; the compiler checks them against the platform (`--platform`), and the runtime refuses the call the moment the function is entered, before its body and before any handler is asked. `docs/dev/language/capabilities.md` has both.

### `env` and `settings` read the same variables

On Node both read `process.env`. The difference is who asks.

- `env` is what the Agency functions `env` and `setEnv` in `std::system` use. It hands any variable to the program, and so to an agent. That is why it is a capability a host can refuse. `env.all()` is the whole environment as a copy, for a helper that builds a child process's environment from it: `git` removes the variables git would read commands from, and the image tools add `HF_HUB_OFFLINE`.
- `settings` is how the runtime reads what it needs for itself: the test switches, the log level, and the API key a connector sends. A program that calls `search()` works on a host without `env`, because the connector reads `BRAVE_API_KEY` through `settings`.

`settings.log` is where the runtime's logger writes. A caller that has the run passes `run.ctx.host.settings` to `createLogger` as its sink, so a line written after an `await` still reaches that run's host; without a sink the logger falls back to the current run's host, and to the console when no run is current. On Node the sink is the console, by level, so a warning from the runtime goes to standard error like any other console warning.

### The terminal

`print` goes through `terminal.print(values)`, which takes the values: `nodeHost` hands them to `console.log`, so an object prints the way Node prints it, and that is the text the stdlib's tests compare. `input` goes through `terminal.readLine(prompt, signal)`, which gives up the read when the signal aborts. `writeOut` and `writeErr` write raw text for the stdlib functions that write to standard output or standard error. `readAll` is everything on standard input until it ends, for `readStdin`. `size()` is the width and height in cells, or null when standard output is not a terminal, and `supportsColor()` says whether to write ANSI colour: on Node, no when `NO_COLOR` is set, yes when `FORCE_COLOR` is set to anything but an empty string, `0`, or `false`, and otherwise yes when standard output is a terminal. The layout viewport, `ttyColor`, and every `"auto"` colour setting read those two.

### Host functions

`host.functions` is a table of functions the app provides to Agency code, by name:

```ts
const host = nodeHost({
  functions: {
    displayImage: { run: async ({ path }) => null },
  },
});
```

Agency code declares one with `expected def displayImage(path: string): Result<null>` and calls it like any function. A function can carry an `interrupt`, an effect and a message, and the runtime raises it before each call. `makeHost` throws on a field it does not know and on an `interrupt` with no effect or message, because ignoring either would run the function with no approval. `nodeHost`, `browserHost`, and `memoryHost` all take `functions` and hand it to `makeHost`. A host given none has an empty table. It is not a capability part: no capability names it, and a program that needs a function the host lacks is refused before it starts. `docs/dev/language/expected-functions.md` has the rest.

## `makeHost` builds every host

```ts
const host = makeHost({
  name: "node",
  capabilities: PLATFORM_CAPABILITIES.node,
  parts: { env, terminal, system, settings, clock, random },
});
```

For each capability part, `makeHost` takes the part from `parts` when its capability is granted, and fails at once when the part is missing. When the capability is not granted, it supplies a part whose every function throws `UnsupportedOnHostError`:

```
env.get needs the env capability, which the node host does not have.
```

That part is a `Proxy`, so `makeHost` keeps no list of the part's function names: any name a caller asks for refuses, with that name in the message. A files part on a host with `fileRead` and no `fileWrite` is real, with its writing functions replaced by refusals.

So no host writes a refusal, and a host with fewer capabilities is the same code with a shorter list:

```ts
const quiet = nodeHost({ capabilities: ["terminal"] });
quiet.env.get("HOME"); // throws UnsupportedOnHostError
```

Agency turns an error thrown inside a function into a failure result, so a program sees a failed call with that message. A refusing host never reports success for work it did not do.

`requireCapabilities(host, needed, what)` is the one function that reads `host.capabilities`. Code that needs a capability but calls no host function, such as a model call needing `llm`, calls it.

`makeHost` also takes `onUse`, which it calls with the function's name and its capability before any capability function runs, and `onCallable`, which `enterCallable` calls when a function or node starts and ends. The test runner's host has both, so it can attribute each host use to the functions that were running (`docs/dev/language/capabilities.md`). Both are decided when the host is built; nothing a program does at run time turns them on.

## The hosts

| Host | File | Capabilities | What it is built from |
| --- | --- | --- | --- |
| `nodeHost` | `lib/host/node/nodeHost.ts` | all seven | `process`, `os`, `readline`, `crypto`, the real clock |
| `browserHost` | `lib/host/browserHost.ts` | `network`, `env`, `terminal`, `llm` | the page's `fetch` and `crypto`, the real clock, and what the app passed: variables, a terminal, a working directory; the console without |
| `memoryHost` | `lib/host/memoryHost.ts` | whatever the test asks for; all seven by default | an object of files, recorded output, scripted input lines, an object of variables, `FakeClock` |

Each is a function that returns a `Host`. `nodeHost` takes `{ capabilities, clock, files, cwd, onUse }`, all optional; `files.seams` is the test hook the symlink battery uses, and `cwd` is "The working folder" below. `browserHost` takes `{ capabilities, variables, terminal, fetch, cwd, onUse }`, all optional; its `terminal.readLine` refuses, since a page has no line to read, and `system.exit` throws, since a page cannot end its process. `memoryHost` takes `{ capabilities, files, variables, inputLines, cwd, homeDir, installDir, operatingSystem, clock, onUse }` and returns the host with a `state` the test reads afterwards: the files, what was printed, what was logged.

### The working folder

`system.cwd()` is the run's working folder: where the program was run. Agency's `cwd()` returns it, a relative path in a function call is resolved against it, a policy's `.` means it, and a command given no folder runs in it.

On the Node host it is the process's folder, read at each call. A program that runs several runs in one process, each in its own project, gives each run a host with its own:

```ts
const host = nodeHost({ cwd: "/Users/me/blog" });
const result = await main({ host, policy });
await respondToInterrupts(interrupts, responses, { invocation: { host, policy } });
```

- **It is fixed when the host is built.** A host has no function that changes it, and there is no `setCwd()` in Agency. A policy's `.` says "this folder needs no approval", so code inside a run, which a model can steer, must not be able to move it. The agent cwd (`setAgentCwd`) is the folder a run can move, and nothing about approvals reads it.
- **It must be an absolute path.** `nodeHost` throws on anything else.
- **Three parts of the Node host follow it.** `system.cwd()` and `system.realDir`; the file part, which passes it to the five functions in `nodeFiles.ts` that resolve a relative folder (`root`, `fixedRoot`, `fixedPath`, `wholePath`, `locateSync`); and the subprocess part, which starts a command given no folder there. "No folder" includes `cwd: undefined`, which is what `exec`, `bash` and a background job pass when their caller named none. Everything else reads `host.system.cwd()` already.
- **A caller of `nodeFiles.ts` with no host gets the process's folder.** The compiler and the local-model code call it that way.
- **A program run in a child process is started in the run's folder** (`_runFor` in `lib/runtime/ipc.ts`). The child builds a default host of its own, so its process's folder is what makes its `cwd()` agree with the parent's. The parent's capabilities and shell sandbox reach it another way: "What a child inherits" in `docs/dev/runtime/subprocess-ipc.md`.
- **Some readers stay on the process's folder on purpose**, because they are about the process and not a run: loading provider modules, the log file a subprocess inherits, the local model provider, and the search for `agency.json` by the local-model commands.
- **A resume has to be given the same host**, like any host. With none, the run goes on in the process's folder, and a policy's `.` means a different folder than it did before the pause.

`lib/host/node/nodeHost.cwd.test.ts` covers the host, and `tests/agency-js/node-host-cwd` runs two runs at once in one process, each in its own folder.

### The file part

`HostFiles` is the contained file operations of `docs/dev/stdlib/contained-files.md` as promises, and every file operation the stdlib performs on a path a program chose goes through it. Every function takes a `Root` an approval named. Resolving and reading need `fileRead`; writing, moving, and deleting need `fileWrite`. `nodeHost` implements them over `lib/host/node/nodeFiles.ts`, the synchronous module, one operation per call, so an operation still runs in one piece with the same checks. `memoryHost` keeps files in a plain object with POSIX path rules and no symlinks.

A stdlib helper reaches the file part the way it reaches every other part: through `run.ctx.host` when it was handed the run, through `currentHost()` on its first line when Agency calls it as a plain function, and as an argument when it is a helper below those. A helper that reads a path for a program outside the host, such as the ffmpeg command or a Python script, gets the string from `resolvePath`; nothing outside `lib/host` reads a `Root`. The files with no run to take a host from, the compiler and the local-model code among them, call the synchronous module directly and say so at the import.

Three functions exist only on the host:

- `updateText(root, target, change)` reads a file, calls `change` with its text (`null` when the file does not exist), and writes the result, with nothing able to run between the read and the write. A read followed by a separate write would let another branch of a `fork` write the same file in between, and one write would be lost.
- `withLock(root, target, work)` holds a lock on one path for the length of `work`. The lock covers every run in the process, which the per-run lock in `lock.md` does not. On `nodeHost` the table of locks is kept for the process (a `processSlot` in `nodeFilesPart.ts`), not for one host: each compiled program makes a host of its own, and an app that serves two programs has two hosts writing one disk. It does not reach another process.
- `locate(dir, filename, operation)` finds the `dir` and `filename` an interrupt payload shows, found in one synchronous piece because it runs between a wrapper's call and its interrupt.

`openForAppend(root, target)` keeps a file open for appends, for the trace writer, which adds a line at a time; `openForWrite` is for writes at an offset, for the model downloader.

`memoryHost`'s path rules (`normalize`, `isUnder`) are a second implementation of "nothing above the root", with no symlinks to refuse. They serve tests. Before `memoryHost` holds files for code the user does not trust, they need the review `nodeFiles.ts` had.

`lib/host/files.shared.test.ts` runs one battery against both hosts: every function, each write mode, a missing file, a path that escapes the root, two overlapping `updateText` calls, and two pieces of work under one lock. A host added later registers there.

A refusal from `makeHost` throws when the function is called, before any promise exists. An `await` in an async caller turns that into a rejection, which is where every caller stands.

### The network part

`HostNetwork` is the platform's own `fetch`, with the same arguments and the same `Response`, so a host can refuse it, limit it to a list of sites, or answer from scripted responses. `nodeHost` calls the global `fetch` at the time of each call, so a test that replaces the global is honoured. `memoryHost` refuses every request unless the test passed a `fetch`. Every `fetch` in the stdlib goes through `host.network.fetch`, and a helper reaches the network the way it reaches files: through the run it was handed, or `currentHost()` on its first line. The model client is the exception: smoltalk, and any `LLMClient` a caller supplies, makes its own requests, which the host neither sees nor refuses. `SimpleOpenAIClient`, the small client the runtime ships, is Agency's own code and does go through the network part of the host it was built under.

### The subprocess part

`HostSubprocess` runs a `Command`: a program with its arguments, or a script bash runs. `run` starts the child and waits, collecting its output; `start` hands back the running child with `kill`, `wait`, and `output`, for a caller that stops a child on an event of its own (`record`, on a keypress) or reads it while it runs (a background job, `docs/dev/stdlib/jobs.md`). `output()` is what the child has printed so far on each stream, kept within `maxOutputBytes`. `RunOptions` carries the working directory, the whole environment, text or bytes for standard input, a time limit, an abort signal, a cap on each output stream, which streams to collect, and the signal a kill sends. `RunResult` reports the facts: the exit code or the signal, both streams, which stream reached the cap if one did, and whether the child was killed for the time limit or the abort signal. What each ending means is the caller's decision. A `program` command that cannot be started rejects with the platform's error (`ENOENT` on Node). A `shell` command runs under bash, looked up on the search path, with the variables that would make bash run code the script does not name removed from its environment (`BASH_ENV`, `BASH_FUNC_*`, `POSIXLY_CORRECT`, `SHELLOPTS`, `BASHOPTS`, `CDPATH`, `GLOBIGNORE`, and the git variables in `GIT_RETARGET_ENV` and `GIT_CODE_ENV` from `lib/host/gitEnvironment.ts`, such as `GIT_DIR` and `GIT_EXTERNAL_DIFF`; see "Which shell runs the text" in `docs/dev/stdlib/safe-bash.md`). With no bash on the search path it rejects with a message that names bash. `locate(program)` is the path a program name resolves to on the search path, the way the shell finds it, or null; `which` in `std::shell` is that call.

A running child reports its `pid`, which is also its process group, or null when it never started. Four functions serve background jobs, whose process outlives the one that started it (`docs/dev/stdlib/jobs.md`). `startDetached` starts a command in its own process group with its standard streams ignored, does not track it, and resolves once it has started, so this process's end does not stop it. `processState(pid)` says whether a process with that pid exists, through the check the run lock uses (`lib/runDirectory/lock.ts`). `processStartedAt(pid)` is when it started, as `ps -o lstart` reports it (`lib/host/node/processStartTime.ts`, which `agency attach` also uses), or null when it cannot be read; a caller compares it with a time it saved, so a pid the system gave to another process is never taken for the one it started. `stopGroup(pid)` sends `SIGTERM` to the group and `SIGKILL` after the usual grace, and refuses a pid below 2, which would reach far more than one group. `memoryHost` takes all four from the `subprocess` a test passes.

`lib/stdlib/abortable.ts` is the stdlib's layer over it, and every stdlib helper that runs a program goes through one of its functions: `abortableSpawn` and `abortableShell` (output collected; the cap on standard output and the time limit resolve with a note, the cap on standard error resolves as a failure, an abort rejects with `AgencyCancelledError`), `abortableExec` (output not wanted; a non-zero exit rejects), and `runProgram` (the contract of Node's `execFile`: each output stream is capped at 1 MiB unless the caller says otherwise, and a child that exited with anything but 0, wrote past the cap, ran past its time limit, or was cancelled rejects with `ProgramFailed`, which carries the output). The one `fork` in `lib/runtime/ipc.ts` stays there, Node-only, and `_runFor` checks the `subprocess` capability on its first line. The ffmpeg probe in `ffmpeg.ts` stays on `spawnSync`, because it runs inside a synchronous check before an interrupt and the host runs nothing synchronously.

A test of a helper that runs a fixed program mocks `lib/host/node/nodeSubprocess.ts` and scripts `run` with the helpers in `lib/stdlib/__tests__/fakeSubprocess.ts`. `memoryHost` refuses every command unless the test passed a `subprocess`.

### Stopping a command

The Node host stops a child for three reasons of its own: the time limit ran out, the abort signal fired, or an output stream reached its cap. The abort signal is how a time guard, a cancel, and a lost `race` stop a command. A guard has no kill of its own; it aborts the signal, and the host does the rest. All three reasons go through one function, `stop` in `lib/host/node/nodeSubprocess.ts`, and it makes two promises.

**Everything the command started is signalled.** Killing only the child is not enough. Take `cd tests && python runtests.py`: bash starts Python, and a `SIGTERM` to bash leaves Python running. So each child is started with `detached: true`, which makes it the leader of a new process group (and a new session). `signalGroup` in `lib/host/node/processGroups.ts` sends a signal to the whole group with `process.kill(-pid, signal)`. `stop` sends `SIGTERM` first, so a test runner can print its summary and remove its temporary files. After `TERM_GRACE_MS` (2 seconds) `killGroup` sends `SIGSTOP` and then `SIGKILL`. The stop comes first because a kill reaches the group one process at a time, and a shell running `a; b` could start `b` in between. The `SIGKILL` is sent even when the child has already closed, because a process that ignored `SIGTERM` and holds no pipe is still in the group. On Windows there are no groups, and the kill is `taskkill /F /T`, which walks the process tree.

**The call returns.** `run` settles on the child's `close` event, and `close` waits for every process that holds an output pipe. A process that left the group (it called `setsid()`, as a daemon does) is not signalled and can hold the pipe for as long as it likes. So once a stopped child has exited, the host reads its pipes for `PIPE_GRACE_MS` (half a second) more and then destroys them, which fires `close`. The output read up to then is in the result.

A caller's own `kill`, from `start`, signals the group once and does neither of the later steps. `record` stops its recorder that way and waits for it to finish the file.

Three things follow from a child having its own session:

- **Ctrl+C does not reach it.** The terminal signals its foreground group, and the child is no longer in it. `trackChild` keeps a list of the children that have not closed. The process's `exit` event kills each one's group. While the list is not empty, a `SIGINT`, `SIGTERM`, or `SIGHUP` that nothing else handles kills the groups and then ends the process with the same signal. When something else handles the signal, as the TUI does, that handler decides, and the `exit` event is the backstop. There is one list for the whole process, because the code that reads it runs when the process ends.
- **It has no terminal.** A program that opens `/dev/tty` to ask for a password, such as `sudo`, fails at once.
- **A process that leaves the group survives a stop.** Catching those takes Linux cgroups or a container. A sandbox around the agent is the backstop.
- **`SIGKILL` of the Agency process runs no hook.** The commands it had running live on. So `std::agency`'s `run` stops its child program by asking it to exit, and the child's `exit` event kills its commands ("Stopping a child" in `subprocess-ipc.md`). A child that loses its parent exits through `process.exit` too.

A command that ends normally is not stopped, so a job it left in the background with its output redirected (`server > log 2>&1 &`) keeps running. Without the redirect the job holds the pipe, and the call waits for it or for the time limit.

### The default host

`lib/host/node/default.node.ts` exports `defaultHost()`, which returns a `nodeHost`, and `lib/host/default.browser.ts` one that returns a plain `browserHost`. The runtime imports `#default-host`, an entry in the `imports` field of `package.json` that resolves to the Node file by default and to the browser file under the `browser` condition, which esbuild applies when it bundles with `--platform=browser`. `running-without-node.md` explains the mechanism and the three places that have to know about each entry. An app in a browser that wants the program to see its own variables and terminal passes a `browserHost` of its own: the generated `main({ host })` forwards it through `InvocationOptions`.

`default.node.ts` is the one place that reads the environment variables the test runner uses to ask for a double of part of the host. `AGENCY_FAKE_CLOCK=1` gives the host a `FakeClock`. `AGENCY_FETCH_MOCKS_FILE` names a file of scripted responses, read once per process, which becomes the host's network part (`fetchMock` in `lib/runtime/fetchMock.ts`); the global `fetch` is left alone. `AGENCY_CAPABILITY_LOG` names a file the host appends a line to for every capability function it runs, through `makeHost`'s `onUse`, which is how `agency test --check-capabilities` compares the `@capabilities` tags with the code (`docs/dev/language/capabilities.md`). `AGENCY_LLM_MOCKS` is about the `LLMClient`, and `RuntimeContext` reads it.

## How code reaches the host

`RuntimeContext` keeps the host as `ctx.host`. Its constructor takes an optional `host` and uses `defaultHost()` when none is given; a `clock` argument replaces only the clock of that host. `ctx.clock` is a getter for `ctx.host.clock`.

The generated header builds the global context with fixed arguments:

```ts
const __host = __defaultHost();
const __dirname = __host.system.moduleDir(import.meta.url);
const __globalCtx = new RuntimeContext({ ..., dirname: __dirname, host: __host });
```

The header imports no Node module. Every environment variable it reads, it reads through `__host.settings.read`, and it starts `main` when `__host.system.isMainModule(import.meta.url)` says this module is the one the process was started with. Agency code may write `path.join(...)` and `os.homedir()` as free names; the header imports `path` and `os` from `agency-lang/runtime`, which on Node re-exports Node's modules from `lib/runtime/agencyGlobals.node.ts`. `lib/backends/typescriptGenerator/header.test.ts` fails if the header imports a Node module.

A run can carry its own host through `InvocationOptions`:

```ts
const result = await mod.__invokeNodeForServe("main", {}, { host: myHost });
```

`createExecutionContext` puts it on the run's context, and a run with no `host` in its options uses the global context's host. A resume does not remember the host of the run it resumes, so a caller that resumes passes it again.

A TypeScript helper reads the host from the run it was handed:

```ts
export async function runS3Operation(run: Run, region: string, operation: S3Operation) {
  const { settings } = run.ctx.host;
  const credentials = resolveAwsCredentials(settings);
  ...
}
```

A helper that Agency code calls as a plain function, and that was not handed the run, calls `currentHost()` from `lib/runtime/currentHost.ts` on its first line, before any `await`, the same rule as `currentRun()` in `async-context.md`:

```ts
export async function _search(query: string, options?: SearchOptions) {
  const { settings } = currentHost();
  const apiKey = options?.apiKey || settings.read("BRAVE_API_KEY");
  ...
}
```

With no run current, `currentHost()` is the platform's default host, so a unit test that calls the helper directly sees the same `process.env` it always did.

Two runs in one process can have different hosts, which is what lets a test give one run a host of its own.

## The lint rule

A file the browser can reach may not import a Node module or use the globals `process`, `Buffer`, `__dirname`, `__filename`, `require`, or `setImmediate`. The rule is in `eslint.config.js`, over the files in `BROWSER_FILES`: `lib/runtime`, `lib/stdlib`, `lib/simplemachine`, `lib/host`, and the files outside them the runtime imports.

`eslint.node-exceptions.mjs` lists the files that are exempt, `NODE_ONLY`, with the reason beside each entry. An entry is a file, or a directory glob: `lib/host/node/**` covers `nodeHost` and the files it is built from, which live there so that one entry names them all; `lib/runtime/template/**` covers the template files, which run the compiler. The files that run a child process, load modules from disk, or run a local model are listed one by one. Nothing joins the list without a reason, and a file a browser-reachable file imports cannot join it at all: the reach lint refuses the import.

`scripts/lint-browser-reach.mjs`, which `lint:structure` runs, bundles `lib/runtime/browser.ts` and the stdlib with esbuild, stopping at every listed file, and fails when the bundle reaches a file `BROWSER_FILES` does not cover, or when a reached file imports one on `NODE_ONLY`. The `#` names are left unresolved in that bundle, since the browser condition picks another file for each, so an import by one is never reported; an import of the Node file by its own path is. `node scripts/lint-browser-reach.mjs --list` prints what it reached.

### The browser

`lib/runtime/browser.ts` is the runtime's entry point in a browser bundle: `agency-lang/runtime` resolves to it under the `browser` condition. Everything both platforms share is in `lib/runtime/portable.ts`; `index.ts` (Node) and `browser.ts` each re-export it and add what differs. For the four header names Node's entry takes from a Node-only file (`_runFor`, `runCliEntry`, `resolveCliInterrupts`, `__codeLiteral`), `browser.ts` exports a stand-in that throws `UnsupportedOnHostError`, and for `path` and `os` a portable twin. `lib/runtime/browser.test.ts` reads the header's import list and derives from `NODE_ONLY` exactly which names must be replaced.

A few of the runtime's own hooks differ by platform and are not the host's business, because they are about Agency's machinery rather than what the platform offers: loading provider modules from disk, the coverage collector, the statelog client's log file, resolving a local model, and `registerAttach`, which makes a program attachable by `agency debug --attach` (`docs/dev/cli/debugger-attach.md`). They are behind `#platform`, resolved like `#default-host`: `lib/runtime/platform.node.ts` does each, `platform.browser.ts` does nothing where nothing is configured and refuses otherwise, and `platform.ts` holds the types both share.

`scripts/bundle-browser-smoke.mjs` compiles `tests/browser/hello.agency` and `tests/browser/ask.agency` and bundles them with esbuild for the browser, and fails when the bundle still imports a Node module. `tests/browser/browser.test.ts` (`pnpm run test:browser`, the Browser workflow in CI) runs that bundle in headless Chromium with a `browserHost` whose terminal records output, and checks what the program printed, down to the refusal of its file read. A second case calls a hosted model from the page with the key the page passed in `variables`, and is skipped without `OPENAI_API_KEY`; a third builds a host without the `llm` capability and checks that the call is refused. The header comment of the smoke script lists what the bundle still needs from the bundler: two externals for `@anthropic-ai/sdk`, an alias for ollama, and the `process` and `child_process` stand-ins under `tests/browser/shims` that tarsec and typestache need at load.

#### What an app writes

An app that runs a compiled program in a page needs three things. The host, built from what the app has: its API keys as `variables`, and where printed text should go. The node, called with that host. And a bundle built for the browser.

```ts
import { browserHost } from "agency-lang/host-lib/browserHost.js";
import { main } from "./main.js"; // the compiled program

const host = browserHost({
  variables: { OPENAI_API_KEY: keyFromTheApp },
  terminal: { print: (values) => show(values.join(" ")) },
});
const result = await main({ host });
```

`result.data` is what the node returned, or a failure when it crashed or a host refused it. The keys reach the model call through the host's settings; see [running-without-node.md](running-without-node.md), "Model calls from a browser".

The bundle is the part an app author cannot guess, so here is the esbuild command `tests/browser/entry.mjs` is built with, minus the test-only flags:

```sh
esbuild app.js --bundle --platform=browser --format=esm \
  --external:node:fs --external:node:path \
  --alias:ollama=ollama/browser \
  --alias:process=./shims/process.mjs \
  --alias:child_process=./shims/child_process.mjs \
  --inject:./shims/process.mjs \
  --outfile=bundle.js
```

The two externals are for `@anthropic-ai/sdk`, which imports them dynamically on a path that never runs when a key is passed. The ollama alias sends one import in smoltalk to ollama's browser build. The two shims are copies of `tests/browser/shims/process.mjs`, a `process` with an empty environment, and `tests/browser/shims/child_process.mjs`, an `execSync` that throws; tarsec and typestache read `process` when they load, and tarsec imports `execSync` for tracing it never does in a page. `scripts/bundle-browser-smoke.mjs` says why each flag is there, and is the place to check when a dependency changes.

## The shell sandbox

A shell command can run inside a macOS Seatbelt sandbox. `ShellSandbox` in `host.ts` says what it may touch, as lists of paths. `lib/host/node/shellSandbox.ts` builds one for a chat's folder, and `lib/host/node/seatbelt.ts` turns one into a `sandbox-exec` command; `seatbeltBase.ts` is the part that names no path, adapted from Codex's. There is no sandbox for a folder that is, or holds, the home folder or the agent home, nor when the agent home is inside a writable folder: a command could rewrite its policy.

**A whole child program can run in it too**, with `sandbox.containChildren`. `childSandbox` adds the folders Node and Agency need to start. See "A child in the host's sandbox" in `docs/dev/runtime/subprocess-ipc.md`.

**The profile's order matters.** Seatbelt lets the last matching rule win. Reads are allowed, then `unreadable` is denied, `readable` allowed inside it, and `hidden` denied inside that. Writes to `writable` are allowed, then `protected` and `pinned` denied last, so no allow can reopen them. An unreadable folder keeps `file-read-metadata`, so a tool that `stat`s its way up from the folder does not fail.

**Paths are parameters.** Every path goes in as `-D NAME=value` and the profile names it with `(param "NAME")`, so a folder named with a quote or a bracket cannot change the profile.

**What git would run is read-only, in every repo.** The command may write a repo, so it may write `.git`, but not the files that decide what git runs: `config`, `hooks`, `config.worktree`, `modules`, `commondir` (read in every repo, not only a worktree, so a planted one would point git at a copied config), and each worktree's `commondir` and `config.worktree`. And no path named `.git` can be created, renamed or rewritten, so a command cannot plant a `.git` file that points git at a folder elsewhere. These rules match by name (`GIT_CODE_PATTERNS` in `seatbelt.ts`), so they cover repos nested in the folder and worktrees added after the sandbox was built, with no path passed in. The cost: `git init` and `git worktree add` fail in the sandbox and are rerun outside it. `shellSandboxFor` also protects the chat's own repo by path, which covers what the names miss: a git folder not named `.git` (`--separate-git-dir`), and the `core.hooksPath` folder.

**A command can commit in any worktree of the repo.** Git keeps a folder for each worktree in `.git/worktrees`, with its index, its HEAD, the two files that say where its config is, and its submodules' git folders (`modules`). The index and HEAD are writable. The two files and `modules` are not, and the folder itself can't be made, moved or deleted: a command that swapped it for one of its own would choose the config git reads. The cost: a command can still damage another worktree, since it can delete that worktree's index and HEAD, and `git worktree remove` and `prune` fail. The other worktrees are covered by the patterns alone, because each path in the profile slows every command: with 86 worktrees listed by path, a command took 600 ms to start instead of 20. In a git folder with another name, such as `repo.git`, no pattern matches, so there the other worktrees are listed and read-only.

**Home is unreadable, with exceptions:** the folder, the agent home's `scratch`, `PATH` entries under home, and the tool folders in `TOOL_PATHS`. A `bin` with a `lib` beside it on `PATH` makes the whole install readable, except `~/.local`, which also holds shell history. Secrets that tools keep in those folders, such as `~/.cargo/credentials.toml`, are `hidden`. An agent home outside home is unreadable too.

**Only the sandbox's own folder in the user cache folder is writable.** The user cache folder (`getconf DARWIN_USER_CACHE_DIR`) is shared by every app on the Mac, and programs outside the sandbox load code from it: clang's module cache, xcodebuild's plugin caches, updates that Sparkle stages. A command that wrote there could plant code that runs outside the sandbox. So a command may write only `agency-sandbox` in it, and tools that need a cache are pointed there.

**Some tools need help to run inside.** `environment` holds variables a sandboxed command runs with, over its own. `shellSandboxFor` sets two, and the note covers a third tool:

- **pnpm.** `pnpm_config_manage_package_manager_versions=false` stops pnpm from switching to the version a project pins. The switch checks the version's signature online, so in the sandbox every pnpm command hung until it timed out. The installed pnpm runs instead. npm ignores the `pnpm_config_` name. An `npm_config_` name would make npm warn on every command.
- **clang's module cache.** `CLANG_MODULE_CACHE_PATH` moves the module cache of `swiftc` and `clang` from `~/.cache/clang` to `agency-sandbox/ModuleCache` in the user cache folder. It must never be clang's own `clang/ModuleCache` there. Builds outside the sandbox load modules from that folder. And they name it `/var/folders/...`, the sandbox names it `/private/var/folders/...`, and clang refuses a module built under the other spelling.
- **SwiftPM.** It runs its own `sandbox-exec`, which cannot nest, and no variable turns that off. The note a failed command gets tells the model to pass `--disable-sandbox`.

### The network and local ports

The base profile allows no network. Three fields of `ShellSandbox` open it, a fourth limits what a package tool installs through it, and a sandbox that sets none behaves as before.

**Who gets any of this.** A host has a sandbox only when the program that builds it passes one: `nodeHost({ sandbox })`, usually from `shellSandboxHere(folder, network)`. `agency run` and the default host pass none, so a plain Agency script runs its commands with no sandbox and no list of sites, as before. Nothing in `agency.json` or in Agency code turns the sandbox on. A program run in a child process with `run` gets its parent's sandbox. Off a Mac, or inside another sandbox, the host has none even when given one (`canApplyProfile`). The proxy itself is not tied to Seatbelt: it needs only a sandbox that can limit a command to one outbound port.

**`hosts`: the sites a command may reach.** Seatbelt can't filter by site name, so the profile allows one outbound address, a forward proxy on loopback, and the proxy checks the list (`lib/host/node/sandboxProxy.ts`). An entry is a name, `*.name` for its subdomains, or `name:port` for a port other than 80 and 443.

- **One proxy for each distinct list** (`sandboxProxyFor`). A proxy can't tell which command is calling, so each list has its own port and a sandbox's profile allows only that one. A changed list is a new list with a new port; a command already running keeps the one it started with.
- **The proxy reads the site a tunnel then asks for.** Many sites share servers, and the command names the site it wants inside the encrypted tunnel, so a tunnel to a listed site could ask its servers for any site they also serve. Measured on 2026-12-15: a tunnel to `registry.npmjs.org` fetched `www.cloudflare.com`, and one to `pypi.org` fetched `www.python.org`. A TLS connection's first message names its site in plain text (the SNI field). `serverNameOf` reads it, and the tunnel is closed when it is missing or differs from the name the tunnel was opened for. Nothing is decrypted.
- **A plain `http://` request is sent on with its address's own site as `Host`**, whatever the command wrote there, for the same reason.
- **A plain `http://` request to port 80 is made over https.** The proxy connects to the site on 443 and checks its certificate itself (`forwardHttp`). So a tool that cannot check a certificate inside the sandbox still reaches a listed site, by asking over plain http, and nothing leaves the computer unencrypted. pnpm is sent this way (below).
  - **Only when the list allows the site on 443 too,** which an entry with no port does. An entry with a port of its own, `name:8080` or `name:80`, is asked over plain http on that port, as written. So a site that serves only http is listed as `name:80`.
  - **An address has no name to check a certificate against.** Node refuses an address as a server name, so for a site listed by its address the proxy leaves the name out and Node checks the certificate against the address.
  - **A failed https request says so** (`httpsFailedText`): "The sandbox's proxy asks old.test over https, and that failed: self-signed certificate. … One that serves only http can be listed as old.test:80." The command asked for `http://`, so nothing else it sees mentions https.
  - **Nothing a request does may end the host.** `forwardHttp` and `tunnel` are both caught where they are called, and answer 502 or close.
- **A name that resolves to this computer or a private network is refused**, whatever the list says (`isPrivateAddress`). Otherwise a listed name pointed at `127.0.0.1` would reach every local service through the proxy. Every address a name has is checked, and the proxy connects to the address it checked, never to the name again.
- **Only a site that is not on the list is recorded as blocked.** `RunResult.blockedSites` names the sites refused for that reason while a command ran, and `NodeHostOptions.onSandboxBlocked` is called with each, for a front-end to show. The stdlib adds a line to the command's stderr (`blockedSitesNote` in `lib/host/sandboxNotes.ts`): the site is not on the list, and the person can add it. That line asks the person to add the site, so it must never name a site that is already listed. A tunnel that asks for another site records that other site, and only when it is not listed.
  - **The line says nothing about leaving the sandbox.** It once said not to, while the note a failed command also gets says how to leave, so a model read two opposite instructions. And a sandbox with no site at all was told to leave where one with a single unrelated site was told not to. Leaving is the same step in both, with the questions it always raises: the list widens what runs without a question, and never narrows what a command may ask to do outside.
  - **A command hears only of the sites it was refused itself.** Every sandbox with the same list shares a proxy, so the host gives each command a name of its own in the proxy's address (`proxyAddress`: `http://<name>:x@127.0.0.1:<port>`). Tools send it back with each request, as the user of a proxy that asks who is calling, and `blockedFor` reads it. Measured on 2026-12-15: curl, git, npm, pnpm, Node's `fetch` and pip all send it; the last two only when the address has a password, which is why it has a filler one. A request from a tool that drops the name counts for every command running at the time. The name tells commands apart and guards nothing, and the proxy never sends it on to a site.
  - **A name that is not a site's name is recorded as "a site with an unreadable name"** (`recordedName`). A command chooses the name it asks for, and the one inside a TLS first message can hold any bytes: a line break, a terminal's color codes, a sentence telling the person which site to add. The name is shown to a person and read by a model as the sandbox's own words.
- **A listed site the proxy could not reach gets its own words and is not recorded** (`unreachableText`): its name did not resolve, which is what being offline looks like (502), or it resolves to a private address (403). A client that opens a tunnel and leaves, or says nothing for 10 seconds, records nothing.
- **Only https goes through a tunnel.** Node's `fetch` opens a tunnel for an `http://` address too, so its first message is a plain request and not a TLS one. The proxy answers it inside the tunnel with a 403 that says so (`TUNNEL_NEEDS_TLS`). curl sends plain http to the proxy itself, which forwards it. Carrying plain http in a tunnel would mean checking the `Host` of every request in it, for sites that are rarely on a list.
- **Not closed: a listed site whose servers answer for other sites.** A command can name the listed site in the SNI field and another site in the `Host` header, which is encrypted, so the proxy can't see it. Measured on 2026-12-15 through this proxy: `pypi.org` and `files.pythonhosted.org` with `Host: www.reddit.com` returned Reddit's page (200), and `pypi.org` with `Host: www.python.org` returned python.org's. `registry.npmjs.org` with `Host: www.cloudflare.com` answered 403. So with a PyPI site on the list, a command can reach other sites served by the same company's servers (Fastly), which may include a site its author puts there. Closing it means decrypting in the proxy, with a certificate the sandbox is made to trust; that is not built. Who writes the list decides whether to put such a site on it.
- **A listed site that takes uploads is a way to send data out.** The list limits where a command connects, not what it sends there. `npm publish` goes to `registry.npmjs.org`, the same site installs read from.
- **A person whose network needs a proxy of its own** gets no network in the sandbox: their `HTTPS_PROXY` is replaced, and this proxy does not go through theirs.

**What a command needs to use it** (`proxyVariables` in `nodeSubprocess.ts`, and `downloadVariables` in `shellSandbox.ts`), each measured:

- `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their lowercase forms. curl, git, pip and Python's `urllib` read them.
- `NODE_USE_ENV_PROXY=1`. Node's own `fetch` ignores the proxy variables without it.
- `NO_PROXY=localhost,127.0.0.1,::1`. With local ports on as well, a command's request to its own server would otherwise go to the proxy, which refuses loopback.
- **A cache each downloading tool can write**, from one table (`DOWNLOAD_CACHES`): `npm_config_cache`, `pnpm_config_store_dir` and `PIP_CACHE_DIR`, each a folder under `agency-sandbox`. Another tool is another row. They are set only for a sandbox with sites, so one without finds the global pnpm store as before. The global caches stay read-only: programs outside the sandbox run what is in them. The cost is a second store on disk and a slower first install.
- **pip works in a virtual environment** (`python3 -m venv .venv`, then `.venv/bin/pip install`). Outside one, a Python whose user packages are under `~/.local` fails before it downloads: pip lists that folder, and the sandbox can't read it.
- **Not supported:** cargo (`CARGO_HOME` moves its cache, and also its `config.toml`, so a project that depends on that file could build differently), uv (it writes a file named `.git` in its cache, which the sandbox lets no command make), and Go, which was not measured.

**pnpm, without the certificate service** (`pnpmRegistryVariables` in `shellSandbox.ts`). pnpm 12 checks certificates through macOS, so in the sandbox every https connection it opens fails ("invalid peer certificate"). When the list allows `registry.npmjs.org` (`hostAllowed`, so `*.npmjs.org` counts), pnpm is sent there over plain http, which the proxy turns into https:

- **The registry is in a user config file, not a variable.** `shellSandboxFor` writes `registry=http://registry.npmjs.org/` to `agency-sandbox/pnpm-userconfig` and sets `pnpm_config_userconfig` to it. `pnpm_config_registry` would beat the project's own `.npmrc` and `pnpm-workspace.yaml` (measured), and a project with a private registry would then get a stranger's package from npmjs.org under a private package's name. A user config file ranks below the project's: a project with its own registry asks that one. The person's `~/.npmrc` is no loss, since the sandbox cannot read it.
- **The file is read-only in every sandbox,** whether or not that sandbox wrote it, and it is not written through a link. Otherwise a command could leave a link there and the next sandbox's write would land on its target.
- **Its folder, `agency-sandbox`, is pinned in every sandbox.** Read-only was not enough: the folder was writable, so a command could move it aside and put its own, with its own file, in its place (measured, before the pin). Every chat shares the folder. A pinned folder can't be renamed or replaced, and what is inside stays writable. It also can't be made from inside the sandbox, so `shellSandboxFor` makes it every time.
- **A file that already holds the line is not written again.** A write empties a file before it fills it, and this runs each time any chat builds a sandbox, so a pnpm starting in another chat could read an empty file and go to the https registry.
- **Two shorter retry waits.** On a fresh download pnpm also tries the package's `https://` address from its metadata, which fails at once, and it waits 10 seconds and then 60 between tries. `pnpm_config_fetch_retry_mintimeout=100` and `pnpm_config_fetch_retry_maxtimeout=1000` bring a fresh `pnpm add` from 70 seconds to under 2 (measured). Each failed try prints a `[WARN]` line about the certificate, and the note a failed command gets says so.
- **Only npmjs.org.** A private https registry still fails in the sandbox, even when the person lists its site, and so does a project that writes `registry=https://registry.npmjs.org/` in its own file. That is a clear failure, never a wrong package.
- The lockfile is unchanged by any of this: it holds no `http://` address afterwards (measured).

**`packageAgeDays`: a minimum age for a new package version.** A sandbox with a registry on its list lets a command install any package from it. Most attacks on npm were found within hours or days, so a front-end can set how many days old a version must be. The package tools enforce it themselves, from variables in one table (`AGE_SETTINGS` in `shellSandbox.ts`), set only for a sandbox with sites:

| Variable | Value | Measured on 2026-12-15 |
| --- | --- | --- |
| `pnpm_config_minimum_release_age` | the days, in minutes | pnpm 12.6.0: `pnpm add openai` installed 7.71.0 when the latest, 7.74.1, was a day old; an exact young version is refused |
| `pnpm_config_trust_lockfile` | `true` | pnpm 12 checks the lockfile against the age too. Without this a project whose lockfile names a version from the last few days cannot install at all |
| `npm_config_before` | the date that many days before the sandbox was built | npm 11.6.2 and 12.2.3: refuses a younger version, picks the newest older one. It never checks a lockfile |
| `PIP_UPLOADED_PRIOR_TO` | `P<days>D` | pip 26.3.1. pip 24 and 25 ignore it without a word |

What the rule is and is not:

- **A lockfile is not checked.** The person accepted its versions when they committed it.
- **It is a setting each tool reads, not a wall.** A command can set the variable itself or pass npm `--before`. pnpm's own refusal suggests adding the version to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, which installs it (measured), and rewriting the lockfile. The note a failed command gets tells the model to do neither, and not to leave the sandbox for it (`packageAgeLimit` in `lib/host/sandboxNotes.ts`). The rule stops a bad package. It does not stop a model that has been talked into getting past it.
- **A tool too old to know its variable installs anything.**
- **The variable beats the project's own setting** (measured, for both tools). A project that asks for 14 days gets the sandbox's number.
- **`pnpm add` can fail for a package that is old enough,** in a project that upgraded something within the age: pnpm picks some locked packages again and refuses a young one. npm does not.
- **Left out of the table on purpose.** `npm_config_ignore_scripts` stops every pre and post script, `pretest` and `prebuild` included (measured). `pnpm_config_minimum_release_age_strict=false` lets that failing `pnpm add` through, and it also let a 1-day-old version in and edited `pnpm-workspace.yaml`.
- **npm's date is fixed when the sandbox is built.** A front-end that builds one for each leg of a run keeps it fresh. A job's record carries the variables as they were when the job started.

**`certificateService`: the Mac's certificate service, off unless asked for.** A tool that checks certificates through macOS needs `com.apple.trustd.agent`. Measured on 2026-12-15 with sites on and the service off: npm 11, curl, Node's `fetch` and pip in a virtual environment all worked, and pnpm 12 could open no https connection. With the service on, pnpm 12 installed. pnpm no longer needs it for npm's registry (above).

It is a field of its own, and not part of `hosts`, because it is a way around the list. When a certificate's issuer is missing, the service downloads the issuer from an address written in the certificate. A command can write a certificate, so it picks the address, and the request is made by the service, outside the sandbox and without the proxy. A command can so send data in an address to any site, or a GET to a local service with local ports off. A front-end that turns it on gives up the list's promise for the sake of pnpm 12, and should do it knowingly. The profile adds the rule only for a sandbox that has sites and whose proxy is running.

With sites on and the service off, the note a failed command gets says that a tool that checks certificates through macOS fails on https with a certificate error, and that pnpm prints that error as a warning only (`certificateLimit` in `lib/host/sandboxNotes.ts`). The tool's own error blames the site's certificate, so the note is the only place a model learns it is the sandbox.

**`refusedPrograms`: programs a command may not start.** Some programs crash in the sandbox. A web browser needs system services the base doesn't allow, aborts, and macOS shows the person a "quit unexpectedly" dialog. A front-end lists such programs in `paths`, as files or folders (an app bundle), and the profile adds `(deny process-exec …)` for them after the base's `(allow process-exec)`. Starting one then fails with "Operation not permitted", from a shell or from a script that spawns it, and the program never runs. Hiding the program from reads doesn't work: macOS still starts it, and it crashes loading its own libraries (measured with Chrome on 2026-12-25). `note` is added as written to the end of the note every failed command gets, so a front-end can say what to use instead. Keep it short, since every failure carries it.

**`localPorts`: binding and reaching loopback.** Three rules: `network-bind`, `network-inbound` and `network-outbound`, each for `localhost:*`. Seatbelt can't limit a command to the ports it opened itself, so this opens **every** service listening on the computer: a database with no password, another dev server, a model server. A front-end should leave it off unless the person turns it on.

**Running it by hand.** `node dist/scripts/sandboxRun.js <folder> -- <command...>` (after `make`) runs a command in the sandbox for a folder. `lib/host/node/seatbelt.mac.test.ts` runs the real `sandbox-exec` against commands that must work and escapes that must fail. It skips off a Mac, so CI never runs it. Run it by hand after changing the profile or the base:

```sh
pnpm test:run lib/host/node/seatbelt.mac.test.ts
```

`sandbox-exec` cannot run inside another sandbox. Inside an agent's own sandboxed shell, every row fails for the wrong reason; run the test and the script outside it.

## Adding a function to the host

1. Add it to the part's type in `host.ts`.
2. Implement it in every host. `makeHost` builds a granted part from what the host passed, so a host that forgets the function fails the first call of it, and the shared tests under `lib/host` cover every function of every host.
3. Call it through `run.ctx.host` or `currentHost()`.

A function goes on the host when its answer depends on the platform. Joining two path strings does not; it belongs in a portable module. Reading the time does, and so does reading a variable.

## Decisions

- **`terminal.print` takes the values.** `print(obj)` in Agency prints the object the way `console.log` prints it, and the stdlib's tests compare that text, so the host formats the values.
- **`settings.log` takes a level.** The logger sends `info` and `debug` to standard output and `warn` and `error` to standard error, and a sink without the level could not keep that apart.
- **`Host` has a `name`.** `UnsupportedOnHostError` names the host in its message, and `requireCapabilities` throws it without a host function in hand.
- **`system.isMainModule` is on the host.** Node answers by comparing `process.argv[1]` with the module's path. A browser has neither and answers false.
- **The default host is built per context.** A `FakeClock` has state, and each context gets its own.
