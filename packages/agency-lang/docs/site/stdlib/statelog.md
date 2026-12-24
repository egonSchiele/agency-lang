---
name: "statelog"
description: "Record agent inputs and outputs for evaluation, and inspect saved traces."
---

# statelog

Enable observability and configure a log file to save eval annotations.

  ```ts
  import { evalValue, evalOutput } from "std::statelog"

  node main(question: string) {
    evalValue(question)
    const answer: string = llm(question)
    evalOutput(answer)
  }
  ```

  Use `evalOutput` when the response you want graded differs from the
  entry node's return value. Read a saved run with `evalRecord`, or use
  `finalEvalOutput` when you only need its last output:

  ```ts
  import { finalEvalOutput } from "std::statelog"

  node main() {
    const output = finalEvalOutput("./statelog.jsonl")
    return output
  }
  ```

  `setAgentName` groups runs by agent, and `setTraceTitle` names one run.
  `turnStart` marks messages from a person for the logs viewer. `emit`
  sends custom data to the host's `onEmit` callback.

  ## Reading a log

  A log file can hold many runs. Four functions read it the way the
  `agency logs` commands do: `logTraces` lists the runs, `logOutline`
  prints the rows of one, `logSearch` finds the rows that mention some
  text, and `logRow` opens one row. Each returns the command's JSON, plus
  `text`, which is what the command prints.

  ```ts
  import { logTraces, logOutline } from "std::statelog"

  node main() {
    const recent = logTraces("./statelog.jsonl", { since: "1d" }, errorsOnly: true)
    if (isFailure(recent)) {
      return recent
    }
    for (trace in recent.value.traces) {
      const outline = logOutline("./statelog.jsonl", { trace: trace.traceId })
      if (isSuccess(outline)) {
        print(outline.value.text)
      }
    }
  }
  ```

  Each one reads a file, so each one raises `std::read` with the log's
  real directory and name. An empty `log` reads the log this run is
  writing. To hand a reader to a model, fix the log first, so the model
  cannot point it at another file:
  `logTraces.partial(log: "./statelog.jsonl")`.

  A log that was moved aside when it grew too big goes in `olderLogs`,
  oldest first. It is read with `log` as one, so a run that wrote to both
  is one trace, and each file raises its own `std::read`.

  ## Sending a log to an OpenTelemetry backend

  `logExport` sends a log's runs to a backend that takes OpenTelemetry
  traces over HTTP, as `agency logs export` does: each turn is one trace.
  It asks to read the log, then raises `std::http::fetch` for a POST to the
  endpoint, with the same data `fetch` gives for that URL. Prompts, replies,
  and tool arguments and results are left out unless `content` is true.

  ```ts
  import { logExport } from "std::statelog"

  node main() {
    const sent = logExport("./statelog.jsonl", "https://ingest.example.com/v1/traces", { Authorization: "Bearer ${env("TRACES_KEY")}" })
    if (isSuccess(sent)) {
      print(sent.value.text)
    }
  }
  ```

## Types

### StatelogEvalValue

An eval input or output with its thread and time in milliseconds since trace start.

```ts
/** An eval input or output with its thread and time in milliseconds since trace start. */
export type StatelogEvalValue = {
  value: any;
  threadId?: string;
  tMs: number;
  truncated?: boolean
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L124))

### StatelogEvalRecord

A normalized view of one saved run for grading and analysis.

```ts
/** A normalized view of one saved run for grading and analysis. */
export type StatelogEvalRecord = {
  traceId: string;
  recordVersion: number;
  formatVersion: number;
  durationMs: number;
  startedAtMs: number;
  agentName?: string;
  source: string;
  evalValues: StatelogEvalValue[];
  evalOutputs: StatelogEvalValue[];
  threads: Record<string, any>[];
  events: Record<string, any>[];
  interrupts: Record<string, any>[];
  errors: Record<string, any>[];
  incomplete: Record<string, any>[];
  metrics: Record<string, any>;
  warnings: string[]
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L132))

### StatelogTraceSelection

Which traces of a log to read. Give at most one of `trace` and `all`;
 `last` and `since` can go together. A field left out, or set to `null`
 or `""`, does not count. With none, `logTraces` reads the 20 most recent traces and
 the other readers read the most recent one.

```ts
/** Which traces of a log to read. Give at most one of `trace` and `all`;
 *  `last` and `since` can go together. A field left out, or set to `null`
 *  or `""`, does not count. With none, `logTraces` reads the 20 most recent traces and
 *  the other readers read the most recent one. */
export type StatelogTraceSelection = {
  trace?: string;
  last?: number;
  since?: string;
  all?: boolean
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L329))

### StatelogTrace

One run in a log, as `agency logs traces --json` describes it.

```ts
/** One run in a log, as `agency logs traces --json` describes it. */
export type StatelogTrace = {
  traceId: string;
  startedAt?: string;
  workingMs?: number;
  costUsd: number;
  tokens: number;
  calls: number;
  agentName?: string;
  hasError: boolean;
  otherErrors: number;
  toolCalls: number;
  toolsFailed: number;
  toolsRejected: number;
  toolsUnfinished: number;
  ask?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L337))

### StatelogTraceList

The traces `logTraces` picked, newest first.

```ts
/** The traces `logTraces` picked, newest first. */
export type StatelogTraceList = {
  log: string;
  total: number;
  older: number;
  traces: StatelogTrace[];
  text: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L355))

### StatelogRow

One row of an outline. `address` is the value `logRow` takes.

```ts
/** One row of an outline. `address` is the value `logRow` takes. */
export type StatelogRow = {
  address: string;
  rowId: string;
  kind: string;
  depth: number;
  header: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L364))

### StatelogRows

A trace's rows.

```ts
/** A trace's rows. */
export type StatelogRows = {
  rows: StatelogRow[]
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L373))

### StatelogOutlinedTrace

A trace's fields with its rows beside them.

```ts
/** A trace's fields with its rows beside them. */
export type StatelogOutlinedTrace = StatelogTrace & StatelogRows
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L378))

### StatelogOutline

What `logOutline` returns.

```ts
/** What `logOutline` returns. */
export type StatelogOutline = {
  log: string;
  traces: StatelogOutlinedTrace[];
  text: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L381))

### StatelogHit

One row that matched a search.

```ts
/** One row that matched a search. */
export type StatelogHit = {
  address: string;
  traceId: string;
  rowId: string;
  kind: string;
  header: string;
  matches: number;
  snippet: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L388))

### StatelogSearchResult

What `logSearch` returns.

```ts
/** What `logSearch` returns. */
export type StatelogSearchResult = {
  log: string;
  pattern: string;
  tracesSearched: number;
  matched: number;
  omitted: number;
  hits: StatelogHit[];
  text: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L399))

### StatelogExpandedRow

One row, expanded as the logs viewer shows it.

```ts
/** One row, expanded as the logs viewer shows it. */
export type StatelogExpandedRow = {
  address: string;
  kind: string;
  header: string;
  text: string;
  truncated: boolean;
  events: Record<string, any>[];
  providerItems?: Record<string, any>[]
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L410))

### StatelogExportResult

What `logExport` sent: how many turns, how many runs it could not send
 in full, and the lines `agency logs export` prints.

```ts
/** What `logExport` sent: how many turns, how many runs it could not send
 *  in full, and the lines `agency logs export` prints. */
export type StatelogExportResult = {
  sent: number;
  refused: number;
  traces: Record<string, any>[];
  text: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L586))

## Effects

### std::read

```ts
@alwaysUnder(dir)
effect std::read {
  dir: string;
  filename: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L114))

### std::http::fetch

```ts
@always(method, baseUrl)
effect std::http::fetch {
  baseUrl: string;
  path: string;
  method: string;
  scheme: string;
  network: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L121))

## Functions

### emit

```ts
emit(data: any)
```

Emit a custom event to the calling TypeScript code.

Use with the host's `onEmit` callback to deliver progress or other application events.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| data | `any` |  | The payload the host's `onEmit` callback should receive. |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L152))

### setAgentName

```ts
setAgentName(name: string)
```

Set a stable display name for this agent, used to group its runs.

Call once near startup so the runs explorer and statelog's eval pages
  group this agent's runs under a stable name. The last call in a trace
  wins. Use slashes to group variants, such as "agency-agent/coordinator".

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| name | `string` |  | Use 1–200 ASCII letters, digits, ".", "_", "-", or "/", with no empty, ".", or ".." path segments. |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L166))

### setTraceTitle

```ts
setTraceTitle(title: string)
```

Set a short human-readable title for this trace. The last nonblank call wins. `setAgentName("bmo")` groups many runs; `setTraceTitle("Morning workout reminder")` names this one.

Give this trace a short title, such as the topic of a chat. Tools that
  read the log, such as Statelog, show it as the trace's heading. The last
  nonblank call wins, and a blank call does nothing. Whitespace is folded
  to one line and the title is cut to 200 characters.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| title | `string` |  | The title, such as "Morning workout reminder". |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L181))

### turnStart

```ts
turnStart(message: string)
```

Mark the start of a turn when a person sends this program a message.

Records a `turnStart` event. The logs viewer splits a session into turns
  at these events: each turn runs from its message to the next, and the
  time after a turn's last event is shown as waiting for the person. The
  `repl` function in `std::ui/cli` logs one for every line
  a person submits that is not a slash command, so a program that takes
  its messages another way (a seeded first prompt, a chat server) calls
  this itself.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| message | `string` |  | The message the person sent. |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L199))

### evalValue

```ts
evalValue(value: any)
```

Record an input to this agent for evaluation.

Mark the actual input at the point your agent receives it, so evaluators
  do not have to infer it from the conversation. Without an annotation,
  extraction uses the last user-role message in the first LLM completion
  on the top-level thread and adds a warning.

  Repeated calls contribute separate entries to `evalValues` in order.
  Values follow JSON serialization rules. Circular references, `bigint`,
  and top-level functions or symbols throw at the call site.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `any` |  | A JSON-serializable value representing the input the user supplied. |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L218))

### evalOutput

```ts
evalOutput(value: any)
```

Record the agent's response for evaluation.

Use when the response to grade differs from the entry node's return
  value, or the node returns nothing. Explicit outputs replace the return
  value in the eval record. Without an annotation, extraction uses the
  entry node's non-null return value.

  Repeated calls contribute separate entries to `evalOutputs` in order.
  `finalEvalOutput` selects the last entry. Values follow the same JSON
  serialization rules as `evalValue`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `any` |  | A JSON-serializable value representing the response the user receives. |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L237))

### evalRecord

```ts
evalRecord(
  statelogPath: string,
  allowedPaths: string[] = [],
): StatelogEvalRecord raises <std::read>
```

Read a saved statelog trace for evaluation or analysis.

Inspect a previous run from Agency code without invoking the CLI.
  Returns the same record as `agency eval extract`, including eval values,
  outputs, conversation activity, metrics, and extraction warnings.
  The file must contain a single trace.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| statelogPath | `string` |  | A JSONL file containing one trace, relative to the working directory or absolute. |
| allowedPaths | `string[]` | [] | Restrict reads to these directories, or leave empty to allow any path. |

**Returns:** [StatelogEvalRecord](#statelogevalrecord)

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L252))

### evalValues

```ts
evalValues(
  statelogPath: string,
  allowedPaths: string[] = [],
): StatelogEvalValue[] raises <std::read>
```

Read the evaluation inputs from a saved statelog trace.

Read the inputs used for evaluation without the full run record.
  Includes inferred input when the agent did not call `evalValue`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| statelogPath | `string` |  | A JSONL file containing one trace, relative to the working directory or absolute. |
| allowedPaths | `string[]` | [] | Restrict reads to these directories, or leave empty to allow any path. |

**Returns:** `StatelogEvalValue[]`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L271))

### evalOutputs

```ts
evalOutputs(
  statelogPath: string,
  allowedPaths: string[] = [],
): StatelogEvalValue[] raises <std::read>
```

Read the evaluation outputs from a saved statelog trace.

Read all outputs used for evaluation, preserving their order.
  Uses explicit `evalOutput` annotations when present, otherwise the entry
  node's non-null return value. Returns an empty array when neither exists.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| statelogPath | `string` |  | A JSONL file containing one trace, relative to the working directory or absolute. |
| allowedPaths | `string[]` | [] | Restrict reads to these directories, or leave empty to allow any path. |

**Returns:** `StatelogEvalValue[]`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L291))

### finalEvalOutput

```ts
finalEvalOutput(
  statelogPath: string,
  allowedPaths: string[] = [],
): StatelogEvalValue | null raises <std::read>
```

Read the last evaluation output from a saved statelog trace, or null if none exists.

Select the last entry from `evalOutputs` for a judge that needs one answer.
  The result includes the value's thread and time, as well as its payload.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| statelogPath | `string` |  | A JSONL file containing one trace, relative to the working directory or absolute. |
| allowedPaths | `string[]` | [] | Restrict reads to these directories, or leave empty to allow any path. |

**Returns:** `StatelogEvalValue | null`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L310))

### logTraces

```ts
logTraces(
  log: string = "",
  select: StatelogTraceSelection = {},
  errorsOnly: boolean = false,
  olderLogs: string[] = [],
): Result<StatelogTraceList> raises <std::read>
```

List the runs in a statelog file, newest first.

List the traces in a log, newest first: when each started, how long it
  worked, what it cost, and what went wrong. The same list as
  `agency logs traces`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| log | `string` | "" | The statelog file, relative to the working directory or absolute. Empty reads this run's own log. |
| select | [StatelogTraceSelection](#statelogtraceselection) | {} | Which traces: trace (an id or unique prefix), last (how many), since (30m, 2h, 3d, or an ISO date), or all. |
| errorsOnly | `boolean` | false | Keep only the traces that logged an error, which includes every failed tool call. |
| olderLogs | `string[]` | [] | Logs moved aside before this one, oldest first, read with it as one. |

**Returns:** `Result<StatelogTraceList>`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L467))

### logOutline

```ts
logOutline(
  log: string = "",
  select: StatelogTraceSelection = {},
  approvals: boolean = false,
  admin: boolean = false,
  olderLogs: string[] = [],
): Result<StatelogOutline> raises <std::read>
```

Print every row of a trace in a statelog file, with the address of each.

Every row of a trace with its address, as `agency logs outline` prints
  it. Pass an address to `logRow` to open that row.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| log | `string` | "" | The statelog file, relative to the working directory or absolute. Empty reads this run's own log. |
| select | [StatelogTraceSelection](#statelogtraceselection) | {} | Which traces: trace (an id or unique prefix), last (how many), since (30m, 2h, 3d, or an ISO date), or all. With none, the most recent. |
| approvals | `boolean` | false | Also show approved interrupts, which are hidden by default. |
| admin | `boolean` | false | Also show the handler decisions under each interrupt. |
| olderLogs | `string[]` | [] | Logs moved aside before this one, oldest first, read with it as one. |

**Returns:** `Result<StatelogOutline>`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L493))

### logSearch

```ts
logSearch(
  pattern: string,
  log: string = "",
  select: StatelogTraceSelection = {},
  kinds: string[] = [],
  regex: boolean = false,
  caseSensitive: boolean = false,
  limit: number = 30,
  context: number = 60,
  olderLogs: string[] = [],
): Result<StatelogSearchResult> raises <std::read>
```

Find the rows of a statelog file that mention some text.

Find the rows whose own text matches, as `agency logs search` does. A
  word repeated in the history of every later LLM call is found once, on
  the row where it first appeared.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| pattern | `string` |  | The text to find; a JavaScript regular expression when regex is true. |
| log | `string` | "" | The statelog file, relative to the working directory or absolute. Empty reads this run's own log. |
| select | [StatelogTraceSelection](#statelogtraceselection) | {} | Which traces: trace (an id or unique prefix), last (how many), since (30m, 2h, 3d, or an ISO date), or all. With none, the most recent. |
| kinds | `string[]` | [] | Only these kinds of row: user, call, tool, hosted, error. Empty searches every kind. |
| regex | `boolean` | false | Read the pattern as a regular expression. |
| caseSensitive | `boolean` | false | Match case; by default case is ignored. |
| limit | `number` | 30 | Return at most this many rows. |
| context | `number` | 60 | Characters of snippet on each side of the match. |
| olderLogs | `string[]` | [] | Logs moved aside before this one, oldest first, read with it as one. |

**Returns:** `Result<StatelogSearchResult>`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L522))

### logRow

```ts
logRow(
  address: string,
  log: string = "",
  maxChars: number = 0,
  events: boolean = true,
  olderLogs: string[] = [],
): Result<StatelogExpandedRow> raises <std::read>
```

Open one row of a statelog file by its address.

Open one row by the address `logOutline` or `logSearch` gave, as the logs
  viewer shows it, with the statelog events behind it. `maxChars` bounds
  `text`, the marker included. `events` is not capped, and for an LLM call
  it holds the call's whole message history, so pass `events: false` when
  a model calls this as a tool.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| address | `string` |  | A row address, `traceId/rowId`, as logOutline and logSearch return it. |
| log | `string` | "" | The statelog file, relative to the working directory or absolute. Empty reads this run's own log. |
| maxChars | `number` | 0 | Cut the text to at most this many characters, 0 for no cap or at least 100. |
| events | `boolean` | true | Include the statelog events behind the row, and a hosted row's provider items. They can be very large. |
| olderLogs | `string[]` | [] | Logs moved aside before this one, oldest first, read with it as one. |

**Returns:** `Result<StatelogExpandedRow>`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L561))

### logExport

```ts
logExport(
  log: string,
  endpoint: string,
  headers: Record<string, string> = {},
  select: StatelogTraceSelection = {},
  content: boolean = false,
  olderLogs: string[] = [],
): Result<StatelogExportResult> raises <std::read, std::http::fetch>
```

Send a statelog file's turns to an OpenTelemetry backend over OTLP/HTTP.

Send a log's runs to an OpenTelemetry backend, one trace per turn, as
  `agency logs export` does. Asks to read the log, then to POST to
  `endpoint`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| log | `string` |  | The statelog file, relative to the working directory or absolute. Empty sends this run's own log. |
| endpoint | `string` |  | The backend's full URL, such as https://host/v1/traces. |
| headers | `Record<string, string>` | {} | Headers to send, such as an Authorization header. |
| select | [StatelogTraceSelection](#statelogtraceselection) | {} | Which traces: trace (an id or unique prefix), last (how many), since (30m, 2h, 3d, or an ISO date), or all. With none, the most recent. |
| content | `boolean` | false | Also send prompts, replies, and tool arguments and results. |
| olderLogs | `string[]` | [] | Logs moved aside before this one, oldest first, read with it as one. |

**Returns:** `Result<StatelogExportResult>`

**Throws:** `std::http::fetch`, `std::read`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/statelog.agency#L599))
