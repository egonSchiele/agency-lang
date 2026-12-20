# Statelog

## Overview

Statelog is Agency's observability and tracing system. The `StatelogClient`
(`lib/statelogClient.ts`) captures structured execution events, stamps each
with a span context, and fans them out to one or more sinks. The events cover
graph topology, node and hook lifecycle, LLM and tool calls, embeddings, image
generation, speech, interrupts, checkpoints, forks and races, threads,
subprocesses, memory operations, saveDraft salvage, structured errors and
warnings, and eval markers.

The current wire format is **`STATELOG_FORMAT_VERSION = 1`**.

## Configuration

Statelog is configured via `AgencyConfig.log` (a `StatelogConfig`), except for
the top-level `observability` master switch:

```json
{
  "observability": true,
  "log": {
    "host": "https://agency-lang.com",
    "projectId": "my-project",
    "apiKey": "...",
    "debugMode": false,
    "logFile": "./statelog.log",
    "requestTimeoutMs": 1500
  }
}
```

- **`observability`** — master switch, a **top-level** `AgencyConfig` field (NOT
  inside `log`). When falsy (the default), the entire client is a no-op: no
  events, no network, no file writes, and the span helpers short-circuit.
  Everything below only happens when this is `true`.
- **`host`** — remote Statelog server URL, or the literal `"stdout"` to print
  JSON events to the console. There is no default: if unset (and no
  `logFile`), `post()` returns early.
- **`projectId`** — the project the events belong to. There is no default,
  and the remote sink needs one.
- **`apiKey`** — bearer token for the remote sink. Also read from the
  `STATELOG_API_KEY` env var by `getStatelogClient`.
- **`logFile`** — append every event as one JSON line to this path (local dev
  and tests). Compatible with `host`/`stdout` — all configured sinks receive
  every event. The path is written into the generated code when the program
  is compiled, and is opened by `openLineSink` in `lib/runtime/platform.node.ts`:
  - A leading `~` is the user's home directory, so `"~/.myapp/log.jsonl"` is
    the same file wherever the program is started. `~user` is refused.
  - Any other relative path is opened against the process's working
    directory. `logTraces()` reads it back against the host's working
    directory, so the two differ for a run whose host has its own `cwd`.
  - `logFile` in a run's invocation options replaces this one for that run,
    and is made absolute against the run's host. A host's override of
    `log.logFile` beats it. See "The log file a program names" in
    `docs/dev/hosting/per-invocation-config.md`.
- **`debugMode`** — extra console diagnostics.
- **`requestTimeoutMs`** — per-request timeout for the remote POST (`DEFAULT_REQUEST_TIMEOUT_MS`,
  1500ms) so a slow or unreachable host can't wedge end-of-run cleanup.

The remote sink turns on only when `host`, `projectId`, and `apiKey` are all
set. Missing any one keeps local sinks working but skips the HTTP POST. This
is deliberate: a `STATELOG_API_KEY` exported for some other project must not
turn on remote logging by itself.

This package's own `agency.json` names no host and no project. That file is
compiled into everything the package ships (the agents, the standard
library), so a host there would be a default host for every user.
`agency.local.json` is merged over it at compile time too, so do not publish
from a checkout whose local file names a host. A test in
`lib/backends/statelog.codegen.test.ts` checks the checked-in file. Commands
that need a host (`agency eval upload`, `agency remote`, `agency deploy`)
read it from `agency.local.json` or `--host`.

A `traceId` is auto-generated per execution via `nanoid()` so every event from
one run shares it.

## The envelope

Every event is serialized by `post()` into this envelope:

```json
{
  "format_version": 1,
  "trace_id": "...",
  "project_id": "...",
  "span_id": "... | null",
  "parent_span_id": "... | null",
  "data": { "type": "...", "timestamp": "<ISO>", "...": "event fields" }
}
```

`span_id`/`parent_span_id` come from the active span stack (see below).
`timestamp` is injected into `data` at post time.

## Sinks

`post()` writes to every configured sink independently:

- **File** — synchronous `appendFileSync`, one JSON object per line. Synchronous
  so a test can read the file immediately after an awaited event.
- **stdout** — `host: "stdout"` prints the envelope with `console.log`.
- **Remote** — `POST {host}/api/logs` with `Authorization: Bearer <apiKey>`,
  bounded by `AbortSignal.timeout(requestTimeoutMs)`. Requires an apiKey.

- **Receivers** — functions the execution context names
  (`StatelogConfig.receivers`). See below.

### Log lines to a callback

`logReceivers(ctx)` (`lib/runtime/logReceivers.ts`) names who else gets each
line: the `onLog` the caller passed, and the run's parent when someone above
it wants the log.

- **Asked at each line,** not when the client is made. A run is given its
  callbacks after its client exists.
- **Asked after the run has ended too.** The loser of a race can still log
  then. So `cleanup()` keeps the context's callbacks, unlike the rest of it.
- **They count as somewhere to write.** With logging on and no file and no
  host, a run with a receiver still builds its lines. With no receiver
  either, no line is built.
- **A parent gets lines only when it asked** (`wantsLog` in `runParent.ts`),
  unlike every other callback. Log lines hold everything the other events
  do. A caller on a connection asks by naming `onLog` in
  `x-agency-callbacks`. A parent process asks in the run instruction
  (`sendLog`).
- **A line that can't be sent is not logged.** `sendCallbackToParent` logs
  every other failed send. For `onLog` that would make a new line, which
  fails too, without end. The check is in that function, by name, because a
  run in the middle passes a child's lines up through it as well.
- **A child process writes the log file itself.** Its parent gets the lines
  for `onLog`, and does not write them again.

Sending a log to an OpenTelemetry backend is not a sink: it reads a log that
was written, after the fact. See `docs/dev/hosting/otel-export.md`.

Remote sends are **fire-and-forget**: the fetch is not awaited, and nothing
during a run waits for it. A node returning does not wait either. That wait
used to add 600 ms or more to every node run.

One module sends every request, `lib/statelogSender.ts`. A client lives for
one run, and a request it started can outlive that run, so the list of
requests still on their way belongs to the process. `sendStatelogPost()` adds
to the list and `flushPendingStatelogPosts()` waits for everything on it.

### Exiting

A process that ends on its own needs no flush, because Node keeps running
until open requests finish. `process.exit()` kills them. Code in
`lib/runtime`, `lib/serve`, and `lib/stdlib` exits through
`lib/runtime/exitProcess.ts`, and a lint rule in `eslint.config.js` refuses a
bare `process.exit()` in those directories. The module has two functions:

- `exitProcess(code)` waits for the pending requests, then exits. The
  per-request timeout bounds the wait. Print any message for the user before
  calling it, so the message does not wait on the uploads.
- `exitProcessNow(code)` exits at once and loses the pending requests. Each
  call site says why it cannot wait.

| Exit | Function |
|---|---|
| Budget trip (`reportBudgetExceededAndExit`) | `exitProcess` |
| Unhandled interrupt (`reportUnhandledInterrupts`) | `exitProcess` |
| Subprocess bootstrap, after its result is sent to the parent | `exitProcess` |
| Stdlib `exit()` (`_exit`) | `exitProcess` |
| MCP stdio server's `exit` method | `exitProcess` |
| The agent's own exits, which call `_exit` | `exitProcess` |
| Ctrl+C and signal handlers in `std::ui/cli` | `exitProcessNow` |
| Subprocess bootstrap, parent disconnected or no node run yet | `exitProcessNow` |
| `std::args` help, version, and usage errors (a synchronous parse) | `exitProcessNow` |
| A served program told to stop by SIGTERM or SIGINT (`lib/serve/shutdown.ts`) | `exitProcess` |
| Entry node name not found (`cliEntry.ts`) | `exitProcessNow` |

The generated entry point has one more case. A crash ends with an uncaught
throw, which also kills open requests. The generated code prints the crash
message, awaits `flushPendingStatelogPosts()`, and then throws.

A TypeScript program that imports a compiled module, runs a node, and then
calls `process.exit()` itself must await `flushPendingStatelogPosts()` first.
It is exported from `agency-lang/runtime`.

A served program does not end on its own. A hosting platform stops it with
SIGTERM, and Node's default for that signal is to die at once. `agency serve`
and the standalone server scripts call `exitOnShutdownSignal(server)`, which
stops accepting connections, waits for the pending log requests, and exits 0.
Requests still running at that moment are cut off, as they were before.

The hosted server needs none of this. It runs programs inside its own
long-lived process (`how-hosted-serving-works.md`), so requests finish in the
background. The debugger (`lib/debugger/ui.ts`) and the language tools MCP
server (`lib/mcp/server.ts`) are outside the lint rule. The first exits when
the user quits, and the second never runs an Agency program.

## Redaction

`post()` is the one place an event is serialized, so it is where the event is
scrubbed. `lib/runtime/redactForStatelog.ts` holds the scrub rules. A rule
takes a value and the object holding it, and returns the text to log in its
place, or undefined to leave the value to the next rule.
`statelogScrubRules(globals)` lists them in order:

1. `redactRule(globals)` swaps a value tagged `redact` for its marker. It also
   scrubs a redacted string **contained inside** a larger string
   (`GlobalStore.redactContainedStrings`), because a tagged string
   interpolated into a new string would otherwise log verbatim.
2. `urlSecretRule` replaces the value of a secret query parameter with
   `[REDACTED]`, so `series?id=GDP&api_key=abc123` is logged as
   `series?id=GDP&api_key=[REDACTED]`. Some services take their key only in
   the URL, and a fetch logs its URL in its interrupt payload. The names
   are in `SECRET_QUERY_PARAMS`. They include `api_key`, `token`, `key`,
   `password`, and the `X-Amz-Signature` and `X-Amz-Security-Token` of a
   presigned S3 URL. A name is matched whole and without regard to case,
   after a `?` or an `&`, so `sort_key` is left alone. The string does not
   have to be a whole URL, because `std::http` takes the path and its query
   apart from the base URL. So prose that quotes `?key=...` is rewritten in
   the log too. This rule also runs on a string rule 1 has rewritten, so a
   string that holds a tagged value and a secret parameter loses both.
3. `omitBinaryRule` replaces picture bytes, and any other binary data sent as
   base64, with a marker such as `[image/png: 6000 bytes omitted]`. It matches
   a string over 4,096 characters that is a base64 `data:` URI, or that is
   all base64 or base64url characters with both upper- and lowercase letters
   among them. The two-case test keeps hex, long numbers, and one-letter
   filler. The mime type comes from the `data:` header, or from a string
   `mimeType` on the object holding the bytes, which is where Agency's
   attachment shape `{ kind: "base64", base64, mimeType }` keeps it.
4. `omitCheckpointRule` replaces the `checkpoint` of an interrupt
   (`type: "interrupt"`) or of a failure result
   (`__type: "resultType", success: false`) with `[checkpoint 3]`. A
   checkpoint holds every frame's arguments and locals, so one paused run
   could log megabytes: a list of 143 tools passed down three frames is
   three copies of that list. No reader uses it, and `checkpointCreated`
   already records the id and location. The id is the interrupt's
   `checkpointId`, else the checkpoint's own `id`. A `checkpoint` key on any
   other object is logged as it is.

`stringifyStatelogEvent` serializes the envelope in one `JSON.stringify`
with `makeScrubReplacer(rules)`. The replacer returns the envelope's own
fields unchanged, so a pathological redaction such as a tag on the number 1
can never blank `format_version` or the ids. The rules run on every event,
tags or not, because pictures arrive without tags. That has a cost: any
replacer takes `JSON.stringify` off V8's fast path, which makes a large event
about three times slower to serialize. Keeping events small keeps that cost
small, which is one reason node events leave out the runtime and prompt events
log tool names only.

`safeStatelogValue` (`lib/runtime/runner.ts`) runs the same rules while it
clones a fork branch's value, before it truncates an oversized one into a
string that `post()` cannot look inside.

Prompt messages reach the client already redacted: `redactMessagesForLog`
runs smoltalk's `redactAttachments` over them, which writes its own marker,
`[redacted N base64 chars]`. Events posted outside an AsyncLocalStorage frame
(e.g. `agentEnd`, resume-path finalization) fall back to the execution's
top-level store via `setFallbackGlobals`. Prompt/embed/image previews are
capped at `PROMPT_PREVIEW_MAX = 200` chars; embedding vectors and generated
image bytes are never logged.

## Size cap

One number, `log.maxValueChars` (default `DEFAULT_MAX_VALUE_CHARS`, 100,000;
`0` for no cap), bounds two things in every event. The code is in
`lib/runtime/trimStatelogEvent.ts`; `stringifyStatelogEvent` calls it.

**Every string.** `capString` cuts a longer string so that, marker included,
it fits the cap: `the first part…[truncated 115,748 chars]`. The marker fits
inside the cap so a cut string never goes over a field budget of the same
size and gets cut a second time. A string is never swapped for a longer one: near the
end of a field's budget, `"row 2683"` would become `"…[truncated 8 chars]"`,
so it is kept.

The string cap is applied to the **output** of the scrub replacer, not as a
scrub rule. `makeScrubReplacer` stops at the first rule that fires, and the
redact rule fires on every string that contains a secret, returning the same
long string with the secret swapped out. As a rule, the cap would never see
those strings. Rules also see a value before its `toJSON` runs, so a rule
would miss a long string that a `toJSON` method produced.

**Every top-level field of `data`.** A wide value made of many small pieces
(a list of 30,000 records) has no long string, so the string cap removes
nothing from it. `trimField` walks the value in order, counting what it will
serialize to: a scalar costs its JSON length plus one for the comma, a key its
JSON length plus one for the colon, a container two for its brackets. Once
the budget is spent, the rest of an array becomes one item,
`"[truncated: 131 more items]"`, the rest of an object becomes one key,
`"__truncated": "12 more keys"`, and a string is cut to what is left.
Everything before the cut is kept whole. A real key named `__truncated`
cannot be told from the marker.

Each field has its own budget, so a large `args` cannot push `usage` or
`cost` out of an event. `promptCompletion.messages` and
`promptCompletion.newMessages` have no budget: a budget keeps the start of a
list, and for a conversation the newest messages are the ones worth reading.
Cutting the list would also make the logs viewer show a rewritten history.
Their strings are still capped.

**Order of work.** The event is serialized once, as before, with strings
capped on the way. If no string was cut and the text is no longer than the
cap, no field can be over it, and that text is the result: the path most
events take. Otherwise the text is parsed, `trimEventData` trims each
field, and the event is written again with `truncated: true` on `data`. If
nothing was cut after all, the original text is returned, because a parse and
stringify can reorder integer-like keys.

A `promptCompletion` that logs a full copy of a long conversation takes the
slow path and comes out unchanged, because its messages are exempt. The text,
not the live value, is trimmed so redaction keeps working: redact tags live
on the original objects, and a trimmed copy would not carry them.

`truncated` is one flag per event. Eval copies it onto the value it reads
from `agentEnd`, `evalOutputRecorded`, and `evalValueRecorded`
(`truncatedInLog` in `lib/eval/extract.ts`), where the value is the only
field large enough to be cut.

The cap reaches the client the way `requestTimeoutMs` does: written into the
compiled program's `statelogConfig` by `TypeScriptBuilder.generateImports`,
allowed as a per-invocation override in `invocationOptions.ts`, and passed to
a subprocess by `getStatelogSink` and `withParentStatelog`. It is not passed
to `safeStatelogValue`, which has its own cap, `FORK_VALUE_CHAR_CAP`.

## Span model

The client maintains a span stack to give every event a place in a
parent/child tree.

- `startSpan(type)` / `endSpan(spanId)` push/pop the active stack and return/
  consume a span id. `endSpan` tolerates a missing inner `endSpan` by dropping
  everything above the matched span.
- `snapshotStack()` / `runInBranchContext(parentStack, fn)` — concurrent
  fork/race branches each get a private, AsyncLocalStorage-backed stack seeded
  from the parent, so their spans never interleave with siblings or the parent.
- `adoptExternalParentSpan(spanId)` — a subprocess adopts the parent process's
  `subprocessRun` span as a synthetic, never-emitted root so its spans chain
  under the parent's tree.

`SpanType`: `agentRun`, `nodeExecution`, `llmCall`, `toolExecution`,
`threadEndHooks`, `forkAll`, `race`, `handlerChain`, `abortUnwind`,
`embedding`, `memoryRemember`, `memoryRecall`, `memoryForget`,
`memoryCompaction`, `subprocessRun`.

> A span only becomes visible to a log viewer once an event is posted carrying
> its `span_id`. Umbrella spans (memory ops, subprocess, abort unwind) therefore
> post a small marker event right after `startSpan` so the span materializes in
> the tree.

### Span ids across a resume

Span ids are random and are not part of a checkpoint on their own. A resumed
run builds a new execution context, so every span it reopens would get a new
id, and a span whose events were all logged before the pause would never
appear in the resumed run's log at all. The `toolCall` that ends a paused
tool would then sit in a span with no `toolCallStart`, under an `llmCall`
span missing from the log, and a viewer would show the resumed work as a
second, separate call.

Two sites can be open when a checkpoint is taken and reuse their id on
resume, through `reopenSpan(type, slot)` on the client:

| Site | Span | Where the id is saved |
|---|---|---|
| `runPrompt` (`lib/runtime/prompt.ts`) | `llmCall` | the runPrompt frame's locals, key `__span_llmCall` |
| the tool loop in `runPrompt` | `toolExecution` | the frame's `runnerState`, key `__span_round.<round>.tool.<call>`, dropped when the tool is done |

A slot is a key under `__span_` in a record the checkpoint serializes (see
`lib/statelog/spanSlot.ts`). The slot's lifetime is the id's lifetime: the
runPrompt frame is popped on completion and on a throw but not on a pause,
so the id is kept across a pause and forgotten afterwards with no clearing
code at either site, the same way `messagesJSON` and `toolTimings` are kept.

A saved id is reused only inside the trace that minted it. The slot holds
the trace id beside the span id, and `reopenSpan` opens a fresh span when
they differ. So a rewind (`rewindFrom`), which runs in a new trace, gets
new spans without anything being cleared, and a `restore()` in the same
trace continues the same spans. That second case is deliberate: the step
log skips the completed `toolCallStart` step on replay, so keeping the id
is what keeps the tool's start and end in one span. A retried tool then
logs one `toolCallStart` and two `toolCall` events in that span; the eval
extractor pairs by span and counts the tool complete, and the viewer's tool
row reads the first `toolCall` it finds.

The tool slot lives in the runPrompt frame's `runnerState`, beside
`toolTimings`, and is forgotten once the tool is done (anything but a
pause), so a long tool loop does not carry every old id in every checkpoint. The saved id is also
checked for shape (twelve characters of the nanoid alphabet) before it goes
into any event, because the checkpoint is the program and could have been
edited.

`agentRun` and `nodeExecution` keep fresh ids. Each resume is its own
invocation, and folding them into one span would make its duration cover
the pause. The reopened `llmCall` events name the resumed run's fresh
`nodeExecution` as their parent, and that span is in the log because the
graph logs `enterNode` on every run, resumes included. A viewer keeps the
parent it saw first for each span, so the resumed events land under the
original call tree. Keep `enterNode` unconditional, or the parent goes
missing.

The remaining spans that can be open at a pause, `forkAll`/`race` and
`subprocessRun`, still get fresh ids on resume.

`tests/agency-js/span-ids-survive-resume` covers a pause inside a tool, in
a handoff, twice in one loop, in a loop body, a same-trace `restore()`, and
a rewind.

## Event catalog

Run lifecycle: `runMetadata`, `agentStart`, `agentName`, `agentEnd`.
`agentEnd` posts its remote send with `noWait`.

### Code identity and input on `agentStart`

`agentStart` carries two fields that cannot be recovered after the fact and
that let a trace stand on its own as "a run":

- `code` — `{ entry, closureHash, closure: [{ file, sha256 }] }`, computed by
  `computeCodeIdentity(entryFile)` in `lib/runDirectory/codeIdentity.ts`.
  Paths are relative to the closure files' common ancestor (never the cwd),
  so the same code hashes the same wherever it was run from. It reaches the
  client as `StatelogConfig.code`, which every launcher fills through the
  `log.code` config override: `agency run` (`lib/cli/commands.ts`), the eval
  file runner (`lib/eval/run/runAgent.ts` hashes the *seeded* copy), and
  `agency agent` (`lib/cli/runBundledAgent.ts`; a precompiled agent shipped
  without its `.agency` source records nothing). Command agents under
  `--agent-cmd` get it from the `agency` CLI they invoke.
- `input` — what the entry node was given, when the caller named it. It is
  never derived from the node's parameters (a plain one-parameter call and an
  eval input look identical there). The generated node wrapper takes a hidden
  `invocationInput` option, named that way because `input` is a common
  parameter name. The subprocess bootstrap passes `RunInstruction.input`
  through it, so eval runs record their input and ordinary `agency run`
  invocations record none.

Graph & nodes: `graph`, `enterNode`, `exitNode`, `beforeHook`, `afterHook`,
`followEdge`.

The graph logs a node's state on `enterNode`, `exitNode`, and `followEdge`.
Agency hands every node this state:

```ts
{ messages, data, ctx, isResume, run }
```

`nodeStateForLog` (`lib/runtime/statelogNodeState.ts`) drops `ctx` and `run`
before posting. Both
hold the whole state stack, since `run` carries `ctx` again and the same stack
as `run.stack`, and no reader uses them.

The `exitNode` of the node that ends a run also leaves out `data`, its return
value, because `agentEnd.result` logs the same value. Logging both doubled
the largest value of every run. Only a caller that logs `agentEnd` asks for
this, with the `finalValueInAgentEnd` option of `SimpleMachine.run`: `runNode`
(`lib/runtime/node.ts`) and the resume loop (`lib/runtime/interrupts.ts`).
A rewind (`lib/runtime/rewind.ts`) logs no `agentEnd`, so it leaves the
option unset and its last `exitNode` keeps the value. Without that, a rewound
run's return value would be in no event. `SimpleMachine.endsRunAt` decides
which node is last: the node
returned no `GoToNode`, and its edge, if any, is a conditional edge with no
condition function. Agency gives every node that can go to another node such
an edge, so checking only for a missing edge would miss a node like this:

```
node main(draft: string) {
  if (needsReview(draft)) {
    return review(draft)
  }
  return draft
}
```

Two cases keep `data`. A node that hands off logs what it passes on. A node
whose value is a list of interrupts keeps them, since a paused run writes no
`agentEnd`. `withoutFinalValue`, beside `nodeStateForLog`, does the
dropping. `hasInterrupts` lives in `lib/runtime/isInterrupt.ts`, a module
with no runtime imports, because the client cannot import `interrupts.ts`:
that file imports the execution context, which imports the client.

LLM: `promptStart` (request shape, before dispatch) → terminated by exactly one
of `promptCompletion` (full redacted messages + completion + usage/cost),
an `error` with `errorType: "llmError"`, or `promptCancelled` (race loser /
Esc / timeout — deliberately not an error). Pairing is by span + order: the
nth start in an `llmCall` span pairs with the nth terminator; an unpaired start
is a hung/killed-mid-call run.

`promptCompletion.tools` lists the offered tools by name. Every call offers
the whole tool list, so logging the descriptions and schemas would repeat them
in every event, and readers use only the names (`toolsOf` in
`lib/statelog/wireAccessors.ts`). An `llmError` logs the full definitions,
since a bad schema can be the reason a request failed.

Both prompt events carry `usageKind`: `"completion"` for a text model and
`"decision"` for a decision model such as Jev or Laya (the
`ProviderUsageKind` names from `lib/runtime/invocationUsage.ts`). A
`promptCompletion` from a decision model also carries `decision`, with what
the model was actually sent and what it answered, because `messages` holds
the chat thread and a decision model never sees a chat:

- `state`: the thread as the model read it, role and text only;
- `questions`: what the response type became, keyed by question name;
- `answers`: the model's reply, with each answer's confidence and
  probabilities, before it was turned back into the value.

The state is text only by construction (`messagesToState` reads the content
getter, which joins text parts and drops attachments), so it needs no
redaction of its own. The echoed `completion` on a decision call leaves out
`rawData`, which would repeat the answers. The `decisionOf` and `usageKindOf` accessors in
`lib/statelog/wireAccessors.ts` read the fields; both are absent on logs
from before they were recorded.

A decision call that a fork or parallel block sent with others carries
`decisionRequest`, the id of that request, on the line that ends it:
`promptCompletion`, an `error` of type `llmError`, or `promptCancelled`.
The `decisionBatch` line lists the same id as each group's `requestId`.
It is absent on a call sent alone, on a call cancelled before its request
was sent, and on logs from before it was recorded. `decisionRequestOf`
reads it.

A completion records three thread fields:

- `threadId` is the local registry key, such as `"0"`. Fresh tool stores can
  reuse this key for different conversations.
- `threadIdentity` is the serialized `MessageThread.id`. Interrupt resume,
  named sessions, and `thread(continue:)` preserve it. Handoff calls also use
  the caller's identity. New threads and subthreads have separate identities.
- `threadLabel` is the optional label from `thread(label:)`.

The ids returned by `std::thread` use the registry key with a `t` prefix.
`threadIdentity` is an observability field, not an argument to `getThread`
or `thread(continue:)`. See the [cross-thread context guide](../../site/guide/cross-thread-context.md).
Older logs lack `threadIdentity`; the rounds viewer keeps their conversations
separate across spans because registry keys alone cannot establish identity.

### Messages: full copies and changes

A `promptCompletion` logs its messages in one of two shapes. A thread's
first call logs `messages`, the whole list. A later call logs `keptMessages`,
how many messages at the start are the same as in this thread's previous
call, and `newMessages`, the messages after those. Three calls that ask
"one", "two", and "three" log:

```json
{"type":"promptCompletion","messages":[{"role":"user","content":"one"}],"logWriter":"Xk3_a9QpL2mZ","threadCall":1, ...}
{"type":"promptCompletion","keptMessages":1,"newMessages":[{"role":"assistant","content":"r1"},{"role":"user","content":"two"}],"logWriter":"Xk3_a9QpL2mZ","threadCall":2, ...}
{"type":"promptCompletion","keptMessages":3,"newMessages":[{"role":"assistant","content":"r2"},{"role":"user","content":"three"}],"logWriter":"Xk3_a9QpL2mZ","threadCall":3, ...}
```

Logging the whole list on every call would put a session's history in the
log once per call, so the log would grow with the square of the session's
length.

Both shapes carry `logWriter` and `threadCall`. `logWriter` is a random
12-character id for one writer: a `StatelogClient`, or the clients a resume
in the same process joins (below). A subprocess logs into its parent's trace
and file with its own writer. `threadCall` is 1 for the first call a writer
logs on a thread, then 2, 3, and so on. A change event rebuilds as "the first
`keptMessages` messages of call `threadCall - 1` from the same writer on the
same thread, then `newMessages`". A thread with no identity is logged whole,
with neither field.

**The writer** (`lib/statelog/threadMessages/write.ts`, `messageFieldsFor`)
keeps, per thread identity, the last `threadCall` and one string per message
it logged: `canonicalize(message)`, JSON with keys sorted at every depth. On
each call it counts how many strings at the start of the new list match.
That count is `keptMessages`. After compaction or an expiring message
rewrote history, the count stops at the first changed message, so a rewrite
needs no separate shape. A count of 0 gives a full copy. Calls 1, 51, 101,
and so on are full copies too (`FULL_COPY_EVERY_CALLS`), so a lost remote
upload leaves a gap that ends at the next full copy. The keys are sorted
because a message restored from a checkpoint can come back with its keys in
another order. The strings are made before `post()` redacts the event, and
they stay in memory, only compared.

The writer's comparison differs from the viewer's `messageKey`
(`lib/logsViewer/messageDelta.ts`) on purpose. The viewer compares what the
model saw, and treats a tool result saved as a value and the same result as
JSON text as one message. A reader copies kept messages from the earlier
event, so the writer's rule must be exact, or a reader would get an earlier
version of a message back.

**The record** lives in a `LogWriterState` (`writers.ts`) on the client.
Branch loggers made by `forBranch` read it through the prototype, so code
changes `writer.threads` in place and never assigns a new object to the
field. An assignment would give that branch its own record under the same
`logWriter`, and its events could not be rebuilt. `promptCompletion` updates
the record and `post()` appends the line with no `await` between them, so
one writer's lines reach the file in `threadCall` order. The branches of a
fork hold threads with the same identity that grow apart, so when two
branches alternate on one thread, each event holds that branch's messages
since the fork. Every event still rebuilds to the right list.

**A resume** in a process that is still running (a TypeScript caller
answering with `respondToInterrupts`, which is how Perry and `agency agent`
work) continues its run's writer. The base `RuntimeContext` keeps the writers
of the `MAX_KEPT_LOG_WRITERS` most recently used run ids, and
`createExecutionContext` hands the one for its run id to the new client. So
the first call after the resume is a change from the last call before the
interrupt. A resume in another process (`agency resume`, or a served agent
whose `/resume` reaches a fresh process) gets a new writer, and its first
call on each thread is a full copy. The kept writer is a cache: when it is
missing, the cost is one full copy per thread. It is in no checkpoint,
because a checkpoint can be resumed in another process after other writers
logged to the trace.

**Readers** get the whole list back from `lib/statelog/threadMessages/read.ts`.
A rebuilt event has `messages` with the whole list, keeps `keptMessages`,
`logWriter`, and `threadCall`, and drops `newMessages`, so code that reads
`data.messages` works unchanged. `parse.ts` rebuilds as it parses, in file
order (`rebuildMessages`, with a `RebuildState` the caller keeps across
chunks). `parseStatelogRecords` and eval's `normalize` rebuild a whole batch
in `threadCall` order (`rebuildAllMessages`), because the statelog server
returns live uploads in the order they arrived and hands eval its rows
directly. Rebuilding twice changes nothing. When a change event's previous
call is missing, the reader cannot rebuild it: `messages` holds only the new
messages and `missingMessages` says how many are not in the log, and every
later change on that thread is marked the same way until the next full copy.

The rules that follow from this:

- Read a log through `parse.ts`. A raw `promptCompletion` line may hold only
  its new messages.
- A parsed line has `event`, rebuilt, for showing a log, and `stored`, as the
  file holds it, for sending it somewhere. `Trace` has `events` and
  `storedEvents` the same way, and `agency eval upload` posts `storedEvents`,
  so the server stores each message once.

Tools: `toolCallStart` → `toolCall` (share the `toolExecution` span; OTEL
start+end mergeable).

Embeddings, images, and speech: `embedCompletion`, `imageGeneration`,
`transcription` (speech-to-text), `speechSynthesis` (text-to-speech). Only a
short text preview is logged for each. Audio bytes, embedding vectors, and
generated image bytes never are.

Local models: `localModelLoaded` — the pinned model plus where the llama-cpp
provider package was resolved from (`entrySource`: override / local / global).
Emitted at bootstrap when config names the provider, and from
`registerLocalModel` inside a run.

Memory: `memoryRemember`, `memoryRecall`, `memoryForget`, `memoryCompaction`.

Interrupts: `interruptThrown`, `handlerDecision`, `interruptResolved`.
`handlerDecision` carries the interrupt's `effect` and `message`, and
`interruptResolved` carries its whole summary, with `data`. Every handler in
the chain logs a `handlerDecision`, and every interrupt whose chain finishes
logs an `interruptResolved`, so the data is in the log once. A chain that
throws partway (a handler aborted, or returned something that is not a
response) logs no `interruptResolved`, so that interrupt's data is not in the
log. The data can be large: an edit's interrupt carries the whole file
before and after the edit. Eval
extraction takes the summary from `interruptResolved`, and from
`handlerDecision` in older logs that carried it there.

Checkpoints: `checkpointCreated`, `checkpointRestored`. When the prompt runner's step bailout, a batch (tool calls, fork, race), or the guard gate takes a checkpoint for interrupts, the event lists them in `interrupts`: each one's `interruptId`, `origin`, and the same `effect`, `message`, and `data` summary `interruptResolved` carries, with `debugger: true` on a debugger stop. The handler chain logs every interrupt raised through it (`handlerDecision`, `interruptResolved`, and `interruptThrown` for one that goes to a person). Two kinds are made outside the chain and appear only here: a debugger stop, and a guard question re-asked on a resume (`guardTripInterrupt.ts`). The checkpoint an `interrupt` statement takes for itself (`agencyInterrupt.ts`, and the `interruptReturn` and `interruptAssignment` templates) logs no `checkpointCreated` event yet.

### A resumed run opens its span before it restores

A resume (an interrupt response, `resumeFromCheckpoint`, or the `agency
resume` command) runs in a fresh execution context. It opens its `agentRun`
span and logs `agentStart` first, and only then restores the checkpoint. So
`checkpointRestored` and the user's `interruptResolved` are the second and
third events in that span, not span-less events at the trace root. Restoring
replaces the state stack and globals but never the span stack, which is why
the span can be opened first. `tests/agency-js/resume-events-in-span` pins
this order. A rewind (`rewindFrom`) is the one restore path that opens no
`agentRun` span at all: it is a replay in a fresh trace with no run
lifecycle, so its `checkpointRestored` sits at the trace root.

Fork/race: `forkStart`, `forkBranchEnd`, `forkEnd`.

Threads: `threadCreated`, `threadResumed`, `threadRepaired`,
`threadEndHooksStart`, `threadEndHooksEnd`, `threadEndHookError`.
`threadRepaired` fires when a reopened thread was structurally invalid and
`repairAbandonedTurn` synthesized the missing tool results.

Turns: `turnStart` (`message`): a person sent the program a message. The
`repl` functions log one per submitted line that is not a slash command, and
`turnStart` in `std::statelog` logs one from anywhere else. The logs viewer
splits a session into turns at these and reports the time between a turn's
last event and the next `turnStart` as waiting for the person; a
`threadResumed` is not a turn, since the runtime logs it whenever a named
session thread is re-entered, with no person involved.

Prompts: `promptWait` (`waitMs`, `answer`): a person was asked something at
the terminal and answered. `interruptChoice` in `std::ui/cli` logs one, which
covers the approval prompt `std::policy` uses. `waitMs` is how long the
prompt was open and the event's timestamp is when it closed. `answer` is
the key of the option the person picked, such as `approve`, or `"text"`
when they typed an answer (`promptAnswerKind` in `lib/stdlib/statelog.ts`).
The typed text is left out because nothing reads it and it can be a value
the program asked for, such as an API key. The `handlerDecision` event
still records the value an interrupt was approved with. It exists
because that prompt runs inside a handler, so the interrupt's own events say
only that a handler answered. The `agency run --interactive` prompt does not
log one: it runs after every handler has passed, and the `interruptResolved`
pair already records its wait.

Subprocess: `subprocessStarted`, `subprocessEnd`.

Salvage: `abortSalvage` — records how a `saveDraft` partial is handled as an
abort unwinds (`action`: `carried | erased | delivered | clearedAtFork |
droppedAtArgPosition | droppedAtNodeBoundary`), nested inside an `abortUnwind`
span. The two terminal drops (`clearedAtFork`, `droppedAtNodeBoundary`) end
that span; `droppedAtArgPosition` does not, because the abort travels on.

Diagnostics: `error` (`errorType`: `toolError | llmError | runtimeError |
validationError | limitExceeded | structuredOutput | contentFilter |
replyCutOff | droppedToolCall | finalizeError`), `warn`
(`warnType`: `failurePropagation | toolSchemaSize`; its variable payload lives
under `data` so redaction scopes it), `debug`, `diff`.

Eval: `evalValueRecorded`, `evalOutputRecorded` (emitted by the `std::statelog`
stdlib wrappers — `stdlib/statelog.agency` + `lib/stdlib/statelog.ts`).

## Integration points

- **RuntimeContext** (`lib/runtime/state/context.ts`) — holds one
  `StatelogClient` per execution; child contexts get a fresh client + traceId,
  and wire `setFallbackGlobals`.
- **SimpleMachine** (`lib/simplemachine/graph.ts`) — graph topology, node
  entry/exit, hook timing, edge transitions.
- **Runtime prompt** (`lib/runtime/prompt.ts`) — LLM `promptStart`/
  `promptCompletion` and tool `toolCallStart`/`toolCall`.
- **Log viewer** (`lib/logsViewer/`) — reconstructs the span tree from event
  lines (`tree.ts`, `render.ts`, `follow.ts`, `summary.ts`, `search.ts`).
- **Eval** (`lib/eval/statelogParser.ts`) — parses eval markers out of a trace.
- **CLI** — `lib/cli/eval/upload.ts` and the sealed upload client
  `lib/cli/statelog/uploadClient.ts`.

## Factory

`getStatelogClient(config)` builds a `StatelogClient`, reading `apiKey` from
`STATELOG_API_KEY`. It takes `{ host, traceId?, projectId, debugMode?,
observability?, logFile? }` and mints a `traceId` with `nanoid()` when none is
given.

## Key behaviors

- **Opt-in / graceful no-op** — disabled unless `observability` is true; with no
  host and no logFile, `post()` returns immediately.
- **Non-blocking** — remote posts are detached; `exitProcess` waits for them
  once, before the process exits.
- **Format versioning** — bump `STATELOG_FORMAT_VERSION` when the wire format
  changes in a way a viewer must notice; viewers should reject a higher version.
  An additive field, such as a `promptCompletion`'s `newMessages`, does not
  bump it: an older reader still reads every other event. The statelog
  server refuses an upload whose version it does not support, so a bump
  drops every event until the server is redeployed.
