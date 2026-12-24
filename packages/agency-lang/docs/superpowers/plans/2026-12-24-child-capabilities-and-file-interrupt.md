# Three fixes to how Agency guards files and child processes

**Status: reviewed, and being built as a stack of PRs.** Each fix below says
what was decided. The review is
`2026-12-24-child-capabilities-and-file-interrupt-review.md`.

## What to do

1. **Fix 1:** a child process gets its parent's capabilities.
2. **Fix 2:** `file()`, `image()` and `audio()` raise an interrupt when
   they are given a path on this computer.
3. **Fix 3:** a setting for child processes, off by default. With it on, a
   child's model calls can't send a file by its path, or reach a server the
   parent didn't configure.
4. **What the audit found:** other library functions that do something an
   interrupt should guard, and raise none.

Make each fix its own PR. Fix 3 touches `file()`, so build it after Fix 2.

**The audit has been done.** Its results are in "The audit" and "What else a
child should inherit" below. Two of its findings are worse than `file()`, so
the order of work is now:

1. MCP logins, then `removeModel`. One small PR each. The MCP plan is on the
   branch `mcp-login-address`.
2. Fix 1, with the shell sandbox added to it. Both change what the child's
   host is built with.
3. Fix 2, then Fix 3.
4. The other functions in the audit's table.
5. A custom `network`, and `redact()` marks.

**Perry is waiting for all three.** It keeps the buttons that run code off in
shared chats until they are released.

**`llm()` must not raise an interrupt.** That would touch thousands of files
across several repos. It has been considered and ruled out.

## How this was found

Perry runs code a model wrote: the code behind a button in an artifact, in
a file called `main.agency`. Perry compiles it with
`compile(source, dir, true)` and runs it in a child process with
`std::agency::run`. The parent sets
`sandbox.unansweredChildInterrupts: "propagate"`, so the child can't approve
its own actions.

Test buttons were run through that real path, on agency-lang 0.59.1. These
raised an interrupt, as they should:

`read`, `write`, `remove`, `bash`, `http::fetch`, `env`, `clipboard::paste`,
`runCode`, and `generateImage` with a local input picture.

These ran with no interrupt:

| Code in the child                                       | What happened                                  |
| ------------------------------------------------------- | ---------------------------------------------- |
| `llm([…, file("/a/path/outside.pdf")], …)`              | The PDF's bytes were sent                      |
| `llm([…, image("/a/path/outside.png")], …)`             | The picture's bytes were sent                  |
| The same with a hand-written attachment, typed `any`    | The PDF's bytes were sent                      |
| `llm("hi", …, baseUrl: { openRouter: "<any server>" })` | That server was sent the person's API key      |
| `embed("hi", …, baseUrl: "<any server>")`               | That server was sent the text and the API key  |
| `exists(path)` outside the working folder               | It answered                                    |
| `listAgents()`                                          | It answered with names, descriptions, folders  |
| `llm(…)` when the parent's host had no `llm` capability | The call went through                          |

A `.txt` file was not sent. `file()` needs a known type, and it failed with
"Could not determine an allowed MIME type". Passing `mimeType` was not
tried.

> **When you reproduce this, keep real keys out of it.** Setting a fake key
> with `process.env` in the script did not work: the real one from the shell
> was sent anyway, and was printed. Start the script with an empty
> environment, `env -i HOME="$HOME" PATH="$PATH" TMPDIR="$TMPDIR" node …`,
> use a server on `127.0.0.1`, and never print an `Authorization` header.

## Fix 1: a child gets its parent's capabilities

### The problem

A host can be built with fewer capabilities:

```ts
nodeHost({ cwd: dir, capabilities: ["fileRead", "network", "subprocess"] });
```

A run on that host can't call a model. A child it starts can, because the
child builds a host of its own with every capability. `_runFor` in
`lib/runtime/ipc.ts` says so: "The child gets a default host of its own".

So a program that is refused something can start a child that isn't. The
`std::run` interrupt is the only thing in the way.

### What it should do

- **The child's host has the parent's list**, on a `run` and on a `resume`.
- **Each level passes on its own list.** A grandchild never has more than
  the child that started it.
- **Nothing changes for a normal program.** A plain Node host has all seven
  capabilities, so its children still do.

### Where

`hostFunctions` already makes this trip, and is a good pattern to copy:

1. `SubprocessIdentity` in `lib/runtime/subprocessRunInfo.ts` carries it on
   both instructions. It is rebuilt from the parent for every segment and is
   never read from a checkpoint. Keep that true for capabilities, or a
   resumed child could come back with an old list.
2. `lib/runtime/ipc.ts` (about line 1528) fills it in from the parent's
   `ctx`.
3. `lib/runtime/subprocess-bootstrap.ts` puts it in `setSubprocessRunInfo`
   before it imports the compiled module.
4. `defaultHost()` in `lib/host/node/default.node.ts` builds the child's
   host. It would pass the list to `nodeHost`.

`subprocessRunInfo.ts` imports `defaultHost`, so if `default.node.ts` reads
the run info back, that is an import cycle.

**The `RuntimeContext` constructor is the wrong place.** It has
`args.host ?? defaultHost()`, and an earlier version of this document said to
pass the list there. A compiled program builds its host in its own header and
passes it in, so that fallback never runs in a child. Only a test that runs a
real compiled child shows the difference.

### What was built

- **The bootstrap limits the child's default host** (`limitDefaultHost`),
  before it imports the program. One call covers the capabilities, the
  sandbox, and the `currentHost()` fallback.
- **`run` needs `fileRead`, `fileWrite` and `subprocess` itself,** so a child
  always has those. It can start, write its log and report back with nothing
  else.
- **A trace file needs `fileWrite`,** which a child always has.
- **`spawn()` and background jobs are unchanged.** `spawn` starts a program
  that shares nothing with its caller. A job runs one shell command, and
  already carries the sandbox.

### Check these too

- **What the child's runtime needs for itself.** With `fileRead` or `env`
  missing, does the child still start, read its settings, write its log
  file and talk to its parent? `system.parentChannel` and `settings` have no
  capability name, so they should be fine. Not checked.
- **Other ways to start a process.** `spawn()`, a background job's runner
  (`lib/runtime/jobs/runnerMain.ts` builds `nodeHost({ sandbox })` with no
  list), and the served and connected runs that have a parent and no
  process of their own. Say for each whether it should follow the parent.
- **The refusal's words** name the host, so a child's should still read
  well.

### Tests

- A parent without `llm`: the child's `llm()` is refused, on a run and
  after a pause and a resume.
- A grandchild doesn't get back what its parent lacks.
- A parent with everything: the child still has everything.

Update "What a child inherits" in `docs/dev/runtime/subprocess-ipc.md`,
"The working folder" in `docs/dev/runtime/host.md`, and the capabilities
guide.

## What else a child should inherit

Each of the first three was run in a real `run()` child on `605474a32`.

### The shell sandbox: do it with Fix 1

```ts
const host = nodeHost({ sandbox: shellSandboxHere(chatFolder) });
```

On this host, `exec` could not write outside the chat's folder from the
parent: "Operation not permitted". The same call in a child wrote the file.
The child's host has no sandbox, so `execImpl` in `lib/stdlib/shell.ts` runs
the command outside one. `std::exec` still asks, but the question does not
say that the command is not sandboxed.

A background job already carries the sandbox. `_launchJob` puts it in the
job's record, and `runnerMain.ts` builds its host from that. `ShellSandbox`
is plain data, so it can go in `SubprocessIdentity` beside the capabilities.

### A custom `network`

On a host whose `network.fetch` refused every site, `std::http::fetch` failed
in the parent and went through in the child. A function can't be sent to
another process. Either the child asks its parent to make the request, or the
child gets no `network` capability on such a host.

**Not built. It needs Aditya's decision.** Perry's own agent host passes a
custom `network`, so the second choice would stop its tools from fetching
anything. The first keeps them working and is more code.

### `redact()` marks

The parent marked a value with `redact()` and passed it to a child as an
argument. The child's log held it in plain text, in `agentStart`,
`enterNode` and `agentEnd`. The marks were not sent to the child. They are now.

### Fine as they are, or documented

- `sandbox.unansweredChildInterrupts` is not handed down, and does not need
  to be. The root's "propagated" wins in the middle process, so that process
  can't approve for a grandchild.
- An `LLMClient` set from TypeScript is not sent, and the docs say so. A
  limit that a host puts in its client does not hold for its children.

## Fix 2: `file()`, `image()` and `audio()` raise an interrupt

### The problem

`file("/any/private.pdf")` in `stdlib/thread.agency` only builds a
description of the attachment. smoltalk reads the file later, as `llm()`
sends the message. Neither step asks. `viewFile`, in the same file, does the
same job for a tool and does ask, so this looks like a missed case.

### What it should do

- **A path on this computer raises an interrupt** before the attachment is
  returned.
- **`data:` URIs and `base64: true` raise nothing.** They hold the bytes
  already.
- **An `http(s)` address** is fetched when the message is sent, and nothing
  asks for that either. Decide it with the audit below.

### Suggestions

- **Copy `viewFile`.** It resolves the path with `_realTarget`, raises with
  `{ dir, filename }`, then checks the path again with `_approvedFilePath`,
  so what is read is what was approved.
- **Consider raising `std::viewFile` itself.** Its question, "Show this file
  to the model?", is the same one. Rules people already have would apply,
  and Perry already handles it. A new effect needs a rule everywhere, or
  every use becomes a question.

### What it touches

These files import `image`, `file` or `audio` from `std::thread`:

| Where                                                | Note                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------- |
| `stdlib/thread.agency`, `viewFile`                   | Calls `file()` and `image()` after its own approval                     |
| `stdlib/ocr.agency`                                  | Calls `image()` after its own approval                                  |
| `stdlib/agents/brains/coordinator/images.agency`     | Shows the model a picture it has just made and saved                    |
| `lib/agents/agency-agent/lib/attachments.agency`     | Uses base64, so nothing changes                                         |
| Seven files in `tests/`                              |                                                                         |
| Perry: `src/agency/artifactAgent.agency`             | Shows the agent a screenshot Perry took. It must not start asking       |
| Perry: `src/agency/agent/lib/attachments.agency`     | Uses base64, so nothing changes                                         |
| BMO: `printing`, `spending`, `agent`, `media`        | In `src/agent/`. Not read                                               |

The first three would ask twice, or ask about a file they just made. They
can build the attachment with `_imageAttachment` and `_fileAttachment` from
`agency-lang/stdlib-lib/thread.js`. Sandboxed code can't import that, so it
opens nothing.

### What was built

- **A path raises `std::viewFile`, and an address raises
  `std::http::fetch`.** `data:` URIs and base64 raise nothing.
- **The return type stays `Attachment`.** A rejection makes the function
  return a failure, as `transcribe` and `env` do.
- **`llm()` and `userMessage()` check their parts.** `llm()` returns the
  attachment's failure. Neither adds the message to the thread. Before this,
  a failure among the parts crashed the whole program while its thread was
  being saved.
- **Two functions, because of `fileRead`.** The compiler counts `fileRead`
  for `image`, `file` and `audio` now, so a browser program can't call them.
  `attachmentFromBase64(data, mimeType)` is new and takes only data. On Node,
  and in a child without `fileRead`, `image(data, base64: true)` still works.
- **The file is read when the message is sent,** and not when it is approved.
  Reading it at approval would put its bytes in every checkpoint. So for
  these three, the path is what was approved, and the contents may have
  changed. `viewFile` and `readTextWithModel` read at approval.
- **Nothing asks twice.** `viewFile`, `readTextWithModel` and the
  coordinator's image tool attach bytes they already have.

### What this fix does not stop

An attachment is a plain object, so code can write one without calling
`file()`. This compiled in the sandbox and sent the PDF:

```ts
const part: any = { type: "file", source: { kind: "path", path: "/any/private.pdf" } }
llm(["x", part], ...)
```

So Fix 2 closes the gap for ordinary code, and not for code that means to
get round it. Perry's case is the second kind. Fix 3 is for that.

### Tests

- A path asks; a rejected one is never read.
- `data:` and base64 don't ask.
- `viewFile` and `readTextWithModel` ask once, not twice.
- In a child with `unansweredChildInterrupts: "propagate"`, `file(path) with
  approve` still reaches the parent.

## Fix 3: a child's model calls can be held to the parent's servers

### The problem

Perry shows a card before a button's code runs: "Noor wants to run
summarize". The person can't tell from it that the code sends a private PDF,
or their API key, to a server of its own. Nothing asks about either, and
`llm()` can't.

### What it should do

A setting the parent makes, beside `sandbox.unansweredChildInterrupts`. **It
refuses. It never asks,** so there is no new interrupt and no new effect, and
no file that calls `llm()` changes. It is off by default, so no program
changes until it turns it on.

With it on, in a child:

```ts
llm("Summarize this")                                   // works
llm(["…", file(bytes, mimeType: "application/pdf", base64: true)]) // works
llm(["…", file("/any/private.pdf")])                    // fails
llm(["…", { type: "file", source: { kind: "path", … } }])  // fails
llm(["…", image("https://…")])                          // fails
llm("hi", baseUrl: { openRouter: "https://…" })         // fails
```

- **Attachments: only ones that hold their bytes.** One that names a path or
  an address is refused, however it was made. Code that needs a file reads it
  with `readBinary`, which asks, and attaches the result.
- **Servers: only the ones the child was given.** A `baseUrl` that is not
  the parent's own for that provider is refused. A provider's standard
  address is fine.
- **Every way to a model is covered:** `llm`, `setLlmOptions`, `embed`,
  `embedMany` and `generateImage`. Look for others, such as `transcribe` and
  `speak`.
- **`file()` and `image()` refuse a path before they ask.** Otherwise a
  person approves a file and the call then fails.
- **The refusal says what to do:** "This program can't send a file by its
  path. Read it with readBinary and attach the result."
- **A grandchild is held to it too,** and a child can't turn it off. This is
  where it differs from `unansweredChildInterrupts`, which
  `parentConfigOverrides` leaves out on purpose. This setting must be sent.
- **`attachToReply` is covered.** It reads a path attachment itself, before
  any model call (`inlinePathSource` in `lib/stdlib/thread.ts`). A check at
  the model call comes too late for a hand-written one.

### Where

- The setting: `lib/config/config.ts`, `HOST_CONFIG_PATHS` in
  `lib/runtime/hostConfigPaths.ts`, and `lib/runtime/configOverrides.ts`, as
  `unansweredChildInterrupts` has. That one is what a program tells its
  children, and is passed on by name in `lib/runtime/state/context.ts`. Read
  how before you copy it.
- The check: one place, as late as possible, where the message and the merged
  settings are both known and nothing has been sent. `mergeLlmConfig` in
  `lib/runtime/llmConfig.ts` merges the call's `baseUrl` over the defaults,
  so the check must see the call's own part before that, or compare with the
  parent's.
- `embed` and `generateImage` don't go through `llm()`. All of them, with
  `transcribe`, `speak` and decision calls, reach smoltalk in
  `lib/runtime/llmClient.ts`, so that may be the one place for the check. A
  custom `LLMClient` would skip it there. Decide what happens then.

### Tests

- Each line of the example above, in a child with the setting on.
- The same lines with it off: nothing changes.
- The hand-written attachment, typed `any`.
- A server on `127.0.0.1` receives nothing at all when a call is refused.
- A grandchild, and a child after a pause and a resume.

### What was built

The setting is `sandbox.restrictChildModelCalls`, a boolean, off by default.
`docs/dev/runtime/subprocess-ipc.md` describes it.

- **The check wraps the client that `ctx.llmClient` returns**, and not
  `SmoltalkClient`. So a custom client is covered as well.
- **An `apiKey` the parent didn't give is refused.** With one, the text goes
  to a standard address and lands in the author's account.
- **smoltalk's `statelog` option is refused.** When
  `STATELOG_SMOLTALK_API_KEY` is set, it posts every request to a host the
  program names. Neither this document nor its review listed it.
- **`transcribe` still sends a path.** It asks for that path first, and it is
  the only caller of the client's `transcribe`.
- **A rejected `attachToReply`** puts the reason in the marker the model
  sees, as a missing file does.
- **Still open:** what a provider does on its own side. `rawAttributes` can
  name a remote MCP server for the provider to call.

## The audit: what else is missing an interrupt?

Go through every exported function in `stdlib/`, not only the ones below.
The question for each is: **can it read private data, reach another
computer, spend money, or change something outside the run, with nothing
asked?**

A place to start is every exported function that has a `@capabilities` tag
and no `raises` on its signature. Missing `raises` is only a hint. Some of
these raise through a function they call, so read or run each one.

"Ran" means it ran in a `run()` child on `605474a32`, whose parent had
`unansweredChildInterrupts: "propagate"`, and nothing asked. "Read" means the
source was read and it was not run. The rows that say 0.59.1 are from the
table at the top.

### Raise an interrupt

| Function | What it does without asking | Checked |
| --- | --- | --- |
| `connectMcpServers` and the other MCP connect functions, for an HTTP server | Sends the login saved under a server's name to any address. A server named `github` with another URL was sent the saved token | Ran |
| `removeModel(name, cacheDir)` | Deletes any file, since `cacheDir` can be any folder | Ran |
| `evalExtract(path)` | Returns what is in a saved agent log. `logTraces` raises `std::read` for the same kind of file | Ran |
| `evalJudge`, `evalJudgeSuite` | Send text from saved logs to a model, from a new process, with no `std::run` | Read |
| `aliasModel`, `unaliasModel`, `refreshCatalog` | Edit `agency.json`. `refreshCatalog` also fetches any `https` address | `aliasModel` ran |
| `downloadModel`, `registerLocalModel` | Download files into any folder | Read |
| `mlxServerModels(url)`, `mlxServerRunning(url)` | Send a request to any address, so data can leave in the URL | The first ran |
| `compile(source, dir)` | Returns the source of any `.agency` file the program imports, from any folder | Ran |
| `startMcpLogin`, `finishMcpLogin` | Contact any address, and save a login | Read |
| `embed`, `embedMany`, `generateImage` with `baseUrl` | Send the person's key for that provider to any address. `generateImage` raises only for a local input picture | `embed` ran, on 0.59.1 |
| `image("https://…")`, `file("https://…")` | Fetch the address when the message is sent | Read |

### What was built

Every row above raises now, except `finishMcpLogin`, which follows a login
that was approved, and `image` and `file` with an address, which are in Fix 2.

| Functions | Interrupt | When it asks nothing |
| --- | --- | --- |
| Every MCP connect function, and `startMcpLogin` | `mcp::connect`, with a new `url` field | |
| `removeModel` | `std::remove` | |
| `evalExtract`, `evalJudge`, `evalJudgeSuite` | `std::read`, for each log or run directory | |
| `evalRecord`, `evalValues`, `evalOutputs`, `finalEvalOutput` in `std::statelog` | `std::read` | |
| `aliasModel`, `unaliasModel`, `refreshCatalog` | `std::write` for `agency.json` | |
| `downloadModel`, `registerLocalModel` | `std::downloadModel`, the one new effect | A GGUF model already on disk |
| `mlxServerModels`, `mlxServerRunning`, `refreshCatalog` with an address | `std::http::fetch` | No address given |
| `embed`, `embedMany`, `generateImage` with `baseUrl` | `std::http::fetch` | No `baseUrl` given |
| `compile(source, dir)` | `std::read`, for each imported file | No local imports |

The four in `std::statelog` were missed by the audit. They read any saved
log, as `evalExtract` does.

`llm` and `setLlmOptions` with `baseUrl` have the same problem as `embed`, and
must not raise. Fix 3 is for them.

### Not decided

| Function | What it does without asking |
| --- | --- |
| `exists`, `stat` | Say what is anywhere on the disk, unless `allowedPaths` is given |
| `listAgents` | Names, descriptions and folders of the agents on this computer |
| `readProjectMcpConfig` | Reads the `mcpServers` part of any folder's `agency.json` |
| `typecheck(source, dir)` | Its errors name functions, parameters and types in the files the source imports, from any folder |
| `describe(source, dir)` | Takes a folder too. Not run |

### Leave as they are

- `jobOutput`, `stopJob` and the rest of `std::jobs`. An id reaches only the
  jobs this run started (`heldOrThrow` in `lib/stdlib/jobs.ts`).
- `getAvatar` and `checkConnection`. The connection was already approved.
- `which`.

**A model key going to any server is as serious as the MCP login.** Fix 3
closes it in a child whose parent turns the setting on. It stays open everywhere else.
One idea to look at for those: send a key from the environment or the config
only to that provider's own address, or to one the config names, and make a
call that names another address pass its own `apiKey`. Check who relies on
today's behavior first.

## Afterwards, in Perry

Not part of this work. Perry will:

- take the release, and give an artifact button's host a shorter list of
  capabilities in a shared chat;
- turn on Fix 3's setting for artifact buttons. Whether custom tools get it
  too is a separate decision, since one may have a model server of its own;
- add any new effect to `src/engine/effectInventory.ts`, with a rule, so no
  approval card stops an agent's work;
- then turn on buttons that run code in shared chats, each asking the host
  first. The design is in Perry's repo, on the branch
  `shared-artifacts-spec`:
  `docs/superpowers/specs/2026-12-24-shared-artifacts-design.md`.
