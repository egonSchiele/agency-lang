# Sending logs to an OpenTelemetry backend

A statelog can be sent to any backend that takes OTLP over HTTP: formyl,
LangSmith, Langfuse, Datadog, Phoenix, Honeycomb. `agency logs export` sends
a log once. `std::statelog`'s `logExport` does the same from an Agency
program. A host that sends as its log grows (Perry) calls `otlpSegments` and
`sendOtlp` from `agency-lang/logs` itself.

## Decisions

- **An adapter, not a new log format.** The statelog stays an event log: a
  crash still leaves "started, never finished" in the file, and every reader
  (`agency logs`, the viewer, `logsQuery`, eval) keeps working. The spans a
  backend shows already have a start and an end event in the log. Span types
  are not on the wire, and the export does not need them.
- **One OTLP trace per turn, not per statelog trace.** A chat in a host such
  as Perry is one statelog trace that lasts days, and backends cap spans per
  trace (formyl: 2,000). Every span carries the statelog trace id as
  `gen_ai.conversation.id` and `session.id`, which is how a backend groups the
  turns into one conversation.
- **Protobuf only.** Every backend takes `application/x-protobuf`; Phoenix
  takes nothing else. The translator builds the OTLP/JSON object (which
  `--dry-run` prints) and `lib/otel/protobuf.ts` encodes it, for the fields
  the export writes. No OpenTelemetry SDK: it records live spans, and its
  exporters take only its own span objects.
- **Content is a switch.** With `content: "none"` no message, system prompt,
  tool argument, tool result, interrupt message or data, or exception
  message is sent: only models, token counts, cost, times, tool names, error
  kinds and approval outcomes. `logExport` defaults to none; the CLI sends
  content unless `--no-content`.
- **Ids are hashes.** A turn's trace id hashes the statelog trace id and the
  turn's key (its first line's row id); a span id hashes the statelog trace id
  and the call's first line, or the tool's statelog span id. Sending a turn
  twice cannot make two different spans.

## Turns

A turn starts at its `turnStart`, or earlier, at the last `agentStart` since
the previous `turnStart`. A host that pauses a run between turns resumes it
with an `agentStart` and can do work of the new turn before it logs
`turnStart` (Perry's router asks its model first). Split at `turnStart`,
those calls would land in the previous turn, which a host may already have
sent. The events before the first turn are a segment of their own. A
segment with no model call and no tool call is left out.

A segment is **open** while a call or a tool has started and not ended: a
turn waiting at an approval has a `toolCallStart` with no `toolCall`. It is
**superseded** once a later turn exists. A host sends a segment when it is
not open and the log has been quiet for a while, or when it is superseded:
a turn whose process died mid-call stays open forever, and is sent with its
unfinished span marked `agency.incomplete`.

Known limit: a host that resumes a run in the middle of a turn and then
starts the next turn without an `agentStart` gives the previous turn's tail
to the next one.

## Pairing and parents

`lib/otel/pairing.ts` reads the events, not the logs viewer's forest. The
viewer's entries have an end time and a duration but not each call's start
event, its whole input, or the interrupt events between its start and end.

- One `llm()` call opens one `llmCall` statelog span before its round loop,
  and every round's `promptStart` and terminator (`promptCompletion`,
  `promptCancelled`, an `error` of type `llmError`) share it. Rounds run one
  after another, so a start pairs with the next terminator in its span.
- A `toolCallStart` and its `toolCall` share a `toolExecution` span and pair
  by span id. **A tool that throws logs no `toolCall`:** an `error` of type
  `toolError` in its own span is its end. That is how a declined approval,
  bad arguments and a failed sub-agent end, and without it their turn would
  never count as finished.
- **A batched decision request is one span.** A fork or parallel block
  sends its decision calls to the model together, and each call logs the
  request it went out in as `decisionRequest` on the line that ends it
  (`docs/dev/llm/decision-models.md`, "Batching inside `parallel`"). The
  calls that share one are one `chat` span (`byDecisionRequest`,
  `requestSpan`), answered or failed: a backend counts `chat` spans as
  model requests, and Perry's source check would otherwise show one per
  source. The log keeps a line per call, since each `llm()` is a call in
  the program. A failed request's calls share one error, so its span gets
  one `exception` event per distinct message, not one per call. Limits:
  - A call cancelled before its request was sent has no id and stays its
    own span, since it never went out.
  - A thread that held only the prompt gives no state, so the span's
    input is just the questions.
  - A request where every call failed has no input or output: content
    comes from `promptCompletion` lines, and `promptStart` holds no
    messages. A timed-out source check shows that its calls failed, not
    what was asked.
  - A call's span id depends on whether its request's other calls had
    ended when the turn was sent. Exporting an open turn
    (`agency logs export` sends those) while one call of a request has
    ended and the rest are in flight sends that call under its own id,
    and the next export sends it again inside `request:<id>`, so the
    backend holds both. A host that sends only finished turns, as Perry
    does, never sees this.
  - Logs from before the field export a span per call.
- A `chat` span and the `execute_tool` spans its reply asked for are
  siblings: the call ends before its tools start. A span's parent is the
  nearest `toolExecution` above it that is sent (so a sub-agent's calls sit
  under the tool that ran it), else the turn's root. No other statelog span
  is sent.
- Approval events (`interruptThrown`, `handlerDecision`, `interruptResolved`)
  and other errors become events on the nearest tool span above them, else on
  the root.

## The mapping

| Statelog | OTLP span |
|---|---|
| a turn | root `invoke_agent <agentName>`, kind INTERNAL |
| `promptStart` → terminator | `chat <model>`, kind CLIENT: `gen_ai.provider.name` and `gen_ai.system` (from smoltalk's `getModel`), request and response model, `gen_ai.usage.input_tokens` / `output_tokens`, `gen_ai.response.finish_reasons`, `agency.cost_usd`, `agency.thread_id`; with content, `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages` as JSON strings |
| the decision calls of one batched request (same `decisionRequest`) | one `chat <model>`, kind CLIENT: as above, with the answered calls' tokens and cost summed, `agency.decision.calls` (every call sent, answered or not), no `agency.thread_id`, ERROR if any call failed; with content, the state once, then each question, then each answer |
| `toolCallStart` → `toolCall`, or a `toolError` in its span | `execute_tool <name>`, kind INTERNAL: `gen_ai.tool.name`, `gen_ai.tool.call.id`; with content, its arguments and its result (none after an error) |
| approval events | `agency.approval.asked` / `.decided` / `.resolved` span events |
| `error` | status ERROR and an `exception` event |
| `promptCancelled` | `agency.cancelled=true` |

The GenAI conventions are still in Development. The export uses the names
Datadog reads ("1.37+"), and sends both an old and a new name where a backend
still documents the old one (`gen_ai.system`, `finish_reason` on each output
message). An attribute over 64 KiB is cut and the span marked `agency.cut`.

## Sending

`sendOtlp` makes one request. It answers:

- `sent`: a 2xx, with any rejected spans the answer reports.
- `retry`: a 408, a 429, a 5xx, a timeout or a network failure. Wait for
  `Retry-After`, else 30 s.
- `rejected`: any other 4xx (400, 413, 422…). The backend can't take this
  request (a size or span limit, say), but may take the next.
- `refused`: a 401, 403 or 404, or an endpoint that is not an http or https
  URL (`endpointProblem`, checked before anything is sent). The key or the
  endpoint is wrong, so every request would get the same.

It never throws, except with an `AgencyCancelledError` when the caller's
`signal` fires: a cancel ends the export at once.

No reason ever holds a header's value, nor the token after a scheme
(`Bearer <key>`): an answer can echo the key alone. `splitRequest` keeps
each request's encoding under a limit (`OTLP_MAX_REQUEST_BYTES`, 4 MiB). It
encodes each span once and adds up the sizes, so a turn of thousands of
spans splits in milliseconds.

`exportTraces` (the CLI and `logExport`) tries a busy backend three more
times, waiting at most a minute each. It skips a rejected turn and goes on.
A refusal, or a backend still busy after its retries, stops the whole
export, and the traces left are reported as not sent: otherwise each trace
would wait through the same retries, for hours over a large log. The export
command refuses a bad endpoint before it reads the log.

`logExport` sends through the run host's `network.fetch`, as every `fetch`
in the stdlib does, so a host that refuses or limits the network, fetch
mocks and `--check-capabilities` all apply. It passes the run's abort
signal to each request and to each wait, so a cancel or a `@guard`
deadline ends it at once.

## Files

| File | What |
|---|---|
| `lib/otel/segments.ts` | Turns, open and superseded, the request |
| `lib/otel/pairing.ts` | Start and end pairing, which tool owns an event |
| `lib/otel/spans.ts` | Spans and attributes |
| `lib/otel/messages.ts` | The GenAI message shape |
| `lib/otel/protobuf.ts` | The encoder, and `rejected_spans` from an answer |
| `lib/otel/send.ts` | `sendOtlp`, `splitRequest` |
| `lib/otel/exportLog.ts` | Sending whole traces once, with retries |
| `lib/logsQuery/export.ts`, `lib/cli/logsExport.ts` | The command |
| `lib/otel/fixtures/proto/` | OTLP's `.proto` files (v1.5.0), for the encoder's test |
