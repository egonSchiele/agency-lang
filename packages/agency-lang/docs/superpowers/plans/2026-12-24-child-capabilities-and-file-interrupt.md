# Two gaps in how Agency guards files and child processes

**Status: a handoff. Nothing here is built.** It says what is wrong, how it
was found and what to fix. Write your own short plan from it before you
write code.

**Work here:**
`/Users/adit/agency-lang/.worktrees/child-capabilities-and-file-interrupt`,
branch `child-capabilities-and-file-interrupt`, made from `origin/main` at
`605474a32`. Run `pnpm install` first.

## What to do

1. **Fix 1:** a child process gets its parent's capabilities.
2. **Fix 2:** `file()`, `image()` and `audio()` raise an interrupt when
   they are given a path on this computer.
3. **An audit:** find other library functions that do something an
   interrupt should guard, and raise none.

Make Fix 1 and Fix 2 separate PRs. Neither needs the other. Bring the
audit's list to Aditya before fixing what it finds.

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
the run info back, that is an import cycle. Check this first: it may decide
the design.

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

### The return type needs a decision

`file()` returns an `Attachment` today. A rejected interrupt makes a function
return a failure, so callers now have a failure to handle. Look at what
`viewFile` and `generateImage` do, and at what `llm(["…", file(path)])` does
when the second part is a failure. It must not send the message without the
file and say nothing.

### What this fix does not stop

An attachment is a plain object, so code can write one without calling
`file()`. This compiled in the sandbox and sent the PDF:

```ts
const part: any = { type: "file", source: { kind: "path", path: "/any/private.pdf" } }
llm(["x", part], ...)
```

So Fix 2 closes the gap for ordinary code, and not for code that means to
get round it. Perry's case is the second kind.

One idea, not agreed: **a setting for child processes that refuses instead of
asking**, off by default, beside `sandbox.unansweredChildInterrupts`. With it
on, a child's `llm()` fails when a message holds an attachment by path that
wasn't approved, or when the call names a server the parent didn't
configure. It adds no interrupt and no effect, so no other file changes.
Bring Aditya a recommendation on this. Don't build it as part of Fix 2.

### Tests

- A path asks; a rejected one is never read.
- `data:` and base64 don't ask.
- `viewFile` and `readTextWithModel` ask once, not twice.
- In a child with `unansweredChildInterrupts: "propagate"`, `file(path) with
  approve` still reaches the parent.

## The audit: what else is missing an interrupt?

Go through every exported function in `stdlib/`, not only the ones below.
The question for each is: **can it read private data, reach another
computer, spend money, or change something outside the run, with nothing
asked?**

A place to start is every exported function that has a `@capabilities` tag
and no `raises` on its signature. Missing `raises` is only a hint. Some of
these raise through a function they call, so read or run each one.

Already seen, by running it or reading its source:

| Function                                  | What it does without asking                                                             |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `llm`, `setLlmOptions` with `baseUrl`     | Sends the person's key for that provider to any address. `setLlmOptions` was not run    |
| `embed`, `embedMany` with `baseUrl`       | The same                                                                                |
| `generateImage` with `baseUrl`            | Raises only for a local input picture. With none it looks the same as `embed`. Not run  |
| `image("https://…")`, `file("https://…")` | Fetches the address when the message is sent. Not run                                   |
| `exists`, `stat`                          | Say what is anywhere on the disk, unless `allowedPaths` is given                        |
| `listAgents`                              | Names, descriptions and folders of the agents on this computer                          |
| `jobOutput`, `stopJob`                    | Read and stop a background job by its id. Check whose jobs an id can reach              |
| `getAvatar`                               | A request to an agent already connected to                                              |
| `readProjectMcpConfig`                    | Reads the `mcpServers` part of any folder's `agency.json`                               |
| `startMcpLogin` and the rest of its group | Network and file writes, with no `raises`. Bodies not read                              |

Some of these are meant to be silent. `which` and `checkConnection` look
fine as they are. For each one, say **leave it**, **raise**, or **refuse in a
child process**, and why.

**The key going to any server is the most serious of these**, and `llm()`
can't raise an interrupt. One idea to look at: send a key from the
environment or the config only to that provider's own address, or to one the
config names, and make a call that names another address pass its own
`apiKey`. Check who relies on today's behavior first.

## Afterwards, in Perry

Not part of this work. Perry will:

- take the release, and give an artifact button's host a shorter list of
  capabilities in a shared chat;
- add any new effect to `src/engine/effectInventory.ts`, with a rule, so no
  approval card stops an agent's work;
- keep guests of a shared chat from pressing buttons that run code until
  this is fixed.
