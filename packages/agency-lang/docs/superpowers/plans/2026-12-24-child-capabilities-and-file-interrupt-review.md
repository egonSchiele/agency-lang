# Review: Three fixes to how Agency guards files and child processes

**Verdict: right problems, but correct four things before anyone plans from
it.** The findings are well checked, and the split into small PRs is good. Fix
1 names a place in the code that would have no effect. Fixes 2 and 3 as
written would break uses that work today.

I read the code at `605474a32` and the working copy of the handoff, which has
uncommitted edits. Where I ran something, the text says so.

## Change before planning

### 1. Fix 1: `defaultHost({ capabilities })` would never run in a child

The handoff says a run picks its host in the `RuntimeContext` constructor, with
`args.host ?? defaultHost()`, so the list can be passed there.

In a compiled program `args.host` is always set. The generated header has:

```ts
const __host = __defaultHost();
const __globalCtx = new RuntimeContext({ ..., host: __host });
```

This comes from `imports.mustache` and `typescriptBuilder.ts:4757`, and
`docs/dev/runtime/host.md` describes it. A child is a compiled program, so the
fallback is skipped and the child keeps all seven capabilities.

**Suggestion:** narrow the host in the constructor after it is chosen, wherever
it came from. `withClock(host, clock)` already works this way on the next line.
A `withCapabilities(host, list)` beside it in `lib/host/host.ts` would:

- need no new import, so there is no cycle;
- leave the runtime's own `defaultHost()` calls with a full host;
- set `host.capabilities`, so a grandchild gets the shorter list.

The sandbox is different. It is built into the subprocess part when `nodeHost`
runs, so it can't be added to a finished host in the same way. The builder's
plan needs to say how the child's host gets it.

The tests must run a real compiled child. A unit test that builds a
`RuntimeContext` without a host would pass with the broken version.

### 2. Fix 2: base64 attachments would stop working in the browser

`file()` and `image()` have no `@capabilities` tag today. To ask about a path
they must call `_realTarget`, which needs `fileRead`. The tag applies to the
whole function, for every input. `docs/dev/language/capabilities.md` says this
about `attachToReply`: "a browser program that attaches a base64 image is
refused although it would have worked".

So a tag on `file()` breaks two things:

- A browser program that sends a base64 or `https` image stops compiling.
- A child whose parent lacks `fileRead` can't call
  `file(bytes, base64: true)`. Fix 3 tells code to do exactly that.

Leaving the tag off fails too: `lib/stdlibCapabilities.test.ts` lists `image`,
`file` and `audio` as functions that touch nothing, and `--check-capabilities`
fails when an untagged function reads a file.

**This needs a decision in the plan.** The capabilities doc's own answer is two
functions, one tagged and one not. For example, `file()` keeps paths and gets
the tag, and a new function takes bytes. That changes the public API, so it is
Aditya's choice.

### 3. Fix 2: a rejected `file()` crashes the program

The handoff asks what `llm(["…", file(path)])` does when the second part is a
failure. I ran it with a function that raises and is rejected:

```
TypeError: Cannot read properties of undefined (reading 'kind')
```

Nothing was sent, which is good. But the error came from saving the thread, and
it ended the whole process. After Fix 2, every rejected attachment would do
this.

**Add a step to Fix 2:** `llm()` and `userMessage()` check their parts, and
return the attachment's failure before the message joins the thread. Add a test
that a rejection leaves the program running.

The return type can probably stay `Attachment`. `transcribe` returns `string`
and raises, and `env` returns `string | null` and raises. Changing `file()` to
return a `Result` would make every existing caller, and the attachments guide,
unwrap it.

### 4. Fix 3: refusing every path breaks functions that already asked

These ask the person, and then hand over a path:

| Function | What it passes on |
| --- | --- |
| `readTextWithModel` | `image(approved.value)` to `llm()` |
| `transcribe` | `{ kind: "path" }` to the model client (`speech.ts:344`) |
| `viewFile` | `image(path)` to `attachToReply` |

With the setting on, the person approves and then the call fails. The handoff
rules that out for `file()`, and the same reasoning applies here. Fix 2's
advice to build attachments with `_imageAttachment` doesn't help, since that
also makes a path.

**Suggestion:** after approval, these three read the bytes and pass those on.
The rule "only attachments that hold their bytes" then has no exceptions. Add
each one to Fix 3's tests.

## Gaps in Fix 3

- **A program can send text out with its own API key.** `llm()`, `embed` and
  others accept `apiKey`. This call goes to a provider's standard address, so
  the setting allows it, and the text lands in the program author's account:

  ```ts
  llm(privateText, apiKey: { openAi: "<the author's key>" })
  ```

  If the setting's promise is "only the parent's servers and accounts", it
  should refuse a key the parent didn't give. If the promise is narrower, the
  docs should say so. I read this in the code and did not run it.
- **Don't put the check in `SmoltalkClient`.** The handoff asks what happens
  with a custom client. The test runner's mock client is one, so mocked tests
  would skip the check as well. Put one shared function in front of
  `ctx.llmClient`. The calls to cover are in `llmDispatch.ts`,
  `decision/dispatch.ts`, `runner.ts`, `embedding.ts`, `image.ts` and
  `speech.ts`.

## Smaller points

- **"What is read is what was approved" isn't true for `file()`.** It holds for
  `viewFile`, because `attachToReply` reads the file straight away. For
  `file()`, smoltalk reads the path later, when the message is sent. The file
  can change in between. Reading the bytes at approval would fix that, but it
  puts them in every checkpoint. State which one you choose.
- **Top-level attachments.** Code such as `static const logo = image("a.png")`
  would now raise while the file loads, where an interrupt needs a `with`
  handler. Mention it in the changelog.
- **One "Not checked" item in Fix 1 has an answer.** With tracing on, a child
  without `fileWrite` can't start normally. `runNode` (`node.ts:431`) empties
  the trace file through the run's own host, and that host would refuse. The
  parent has the same limit. Decide whether that is acceptable, and test the
  log file too.
- **The audit missed `typecheck(source, dir: …)`.** It reads imported files
  from any folder without asking. I pointed it at another folder, and the
  errors named a function's parameter and its types. That is less than
  `compile` reveals, so it belongs under "Not decided". I compared the audit
  with every stdlib function whose docs list a capability and no interrupt.
  `describe` also takes a folder and isn't listed. The others on that list look
  safe from their descriptions, but I didn't run them. That comparison can't see a function that raises for some inputs only,
  such as `generateImage`.
- **Name the setting.** Fix 3 never gives it a name, and Perry has to use it.

## Order and size

| Work | Effort | Impact |
| --- | --- | --- |
| MCP logins | medium | high |
| `removeModel` | small | high, since it deletes any file |
| Fix 1 with the sandbox | medium | high |
| Fix 2 | medium to large, because of points 2 and 3 | medium |
| Fix 3 | large | high for Perry, none for others |
| The audit's other functions | small each | mixed |

The order is right for safety. **If the goal is to unblock Perry sooner,
consider Fix 3 before Fix 2.** The handoff says Fix 2 doesn't stop code that
means to get round it, and that Perry's case is that kind. Fix 3 covers Perry
without it. The cost is that `file()` is touched twice. This would not replace
Fix 2, which still protects ordinary programs.

## Checked, and fine

- `SubprocessIdentity` is the right carrier. It is rebuilt for each run and
  resume, and is never read from a checkpoint.
- Reusing `std::viewFile` fits. Its always-approve rule covers a folder, and
  its question is the same one.
- Fix 3's setting must be sent to grandchildren, unlike
  `unansweredChildInterrupts`. The handoff explains the difference correctly.
- `run()` takes no config argument, so a child can't use it to give a
  grandchild a different server.
- Not raising from `llm()` is the right call.
