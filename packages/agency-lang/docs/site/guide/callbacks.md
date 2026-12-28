---
name: Callbacks
description: Documents Agency's callback hooks (e.g. `onNodeStart`) that can be registered from Agency files via `callback(...)` or passed in from TypeScript when invoking a node, including scoping rules and the no-interrupts-in-callbacks restriction.
---

# Callbacks

Agency exposes a number of hooks. It's possible to write callbacks for these hooks in Agency or TypeScript. Here are both options.

## Callbacks in Agency

```ts
callback("onNodeStart") as data {
  print(`Node ${data.nodeName} started.`)
}
```

Callbacks are scoped to the function or node they reside in. Callbacks in the global scope are always active.

## Callbacks in TypeScript

```ts
import { main } from "agency"
const callbacks = {
  onNodeStart: (data) => {
    console.log(`Node ${data.nodeName} started.`)
  }
}

const result = main(param1, param2, { callbacks })
```

The last argument to `main()` is an options object. You can pass in a `callbacks` object here.

Callbacks last for one call. If the run stops on an [interrupt](/guide/interrupts-from-typescript) and you resume it, pass the callbacks again, or none of them will be called for the rest of the run:

```ts
let result = await main(param1, param2, { callbacks })
while (hasInterrupts(result.data)) {
  const responses = result.data.map(() => approve())
  result = await respondToInterrupts(result.data, responses, { callbacks })
}
```

`resumeFromCheckpoint` and `rewindFrom` take `callbacks` in their options the same way.

Note that:
- Callback bodies cannot raise interrupts. 
- A model call in a callback counts toward the [guards](/guide/guards) around the code that called it. If a guard runs out there, your handlers are asked for more budget as usual. If none of them approves, the callback stops. After `onThreadEnd`, the guard asks again before the work goes on. After any other callback, the guard fails.
- Callbacks can't change the flow of execution.

## List of hooks

### onAgentStart
Called when an agent starts executing.

- `nodeName`: the name of the entry node
- `args`: the arguments passed to the agent
- `messages`: the initial message history
- `cancel(reason?)`: call this to cancel the agent at any point.

### onAgentEnd
Called when an agent finishes executing.

- `nodeName`: the name of the entry node (the same node reported by `onAgentStart`)
- `result`: the result of running the agent

### onNodeStart
Called when a graph node begins executing.

- `nodeName`: the name of the node

### onNodeEnd
Called when a graph node finishes executing.

- `nodeName`: the name of the node
- `data`: the data returned by the node

### onLLMCallStart
Called before an LLM call is made. Side-effect only — the callback's return value is ignored, and it cannot alter the messages sent to the LLM.

- `prompt`: the prompt — either a string, or an array of text/attachment parts (redacted for logging)
- `tools`: the tools available to the LLM, each with `name`, `description`, and `schema`
- `model`: the model being used
- `provider`: the provider the call asked for, or undefined when it named none
- `messages`: the messages that will be sent

### onLLMCallEnd
Called after an LLM call completes. Side-effect only — the callback's return value is ignored, and it cannot alter the messages stored in the thread.

- `model`: the model that was used
- `provider`: the provider the call asked for, or undefined when it named none
- `result`: the full prompt result from the LLM
- `usage`: token usage statistics (if available)
- `cost`: estimated cost (if available)
- `timeTaken`: how long the call took in milliseconds
- `messages`: the messages that were sent

### onLLMRetry
Called just before the backend waits to retry an LLM call after a transient failure (see [retries and timeouts](/guide/llm-part-2#retries-and-timeouts)). Side-effect only — it cannot change whether the retry happens.

- `attempt`: the retry attempt number, starts at 1 (retry 1, 2, …)
- `maxRetries`: the configured max retry count
- `delayMs`: how long the backend will wait before this retry
- `reason`: why we're retrying — `"timeout"`, `"connectionLost"`, `"streamInterrupted"`, `"rateLimit"`, `"serverError"`, or `"overloaded"`
- `detail`: the raw provider message
- `model`: the model the call asked for
- `provider`: the provider the call asked for, or undefined when it named none

### onLLMTimeout
Called whenever an LLM call exceeds its per-call deadline (`timeout`), whether or not a retry follows.

- `limitMs`: the deadline that was exceeded
- `attempt`: the 0-based attempt that timed out
- `model`: the model the call asked for
- `provider`: the provider the call asked for, or undefined when it named none

### onLLMError
Called when an LLM call gives up: the provider's error can't be retried, or the retries ran out. The call then fails with `message`. Not called when the call is cancelled.

The call's failure carries these fields in its `data`, except `model` and `provider`, so to act on one call, check its result: `if (isFailure(r) && r.data.kind == "quota")`. Use this callback to watch every call from your app without changing your Agency code, for example to log errors. When several calls run at once, the events can't be matched to their failures.

- `attempts`: how many attempts were made, the first included
- `message`: the message the call fails with
- `model`: the model the call asked for
- `provider`: the provider the call asked for, or undefined when it named none or an empty one. An app that sends calls to several providers reads these two to tell whose failure this is.
- `status`: the HTTP status, when there was one
- `kind`: what the provider's error was, when the client recognized it: `"quota"` (the account's allowance or credit is used up), `"auth"`, `"rateLimit"`, `"overloaded"`, `"contentPolicy"`, `"contextWindow"`, `"structuredOutput"` or `"requestTimeout"`
- `code`: the provider's error code, such as OpenAI's `insufficient_quota`
- `param`: the request field the provider blamed, when it named one

### onUsage
Called each time something is paid for: a model call, an embedding, an image, speech, or a charge your code adds. It is also called for what a [child process](/stdlib/agency#run) spends, and for what a [connected agent](/guide/connecting-agents#running-an-agent-you-own-somewhere-else) spends if it gave you the `parent` scope. Without that scope, an agent never says what it spends.

You can pass this one only from TypeScript, in the `callbacks` option:

```ts
let total = 0;
const callbacks = {
  onUsage: ({ entry, priced }) => {
    total += entry.cost.totalCost;
    if (!priced) {
      console.log(`${entry.model} gave no price`);
    }
  },
};
```

Use it to keep a total that is right however the run ends. `onLLMCallEnd` covers model calls only, and it isn't called for a connected agent's call that takes the run over its budget. `onUsage` is called for that charge too, before the run stops. Neither is called for a model call that was cancelled before it answered.

- `entry`: what was paid for, as in the run's `usage.entries`. `kind` is `"completion"`, `"decision"`, `"embedding"`, `"image"`, `"transcription"`, `"speech"` or `"manual"`. It also has the `model`, the `cost` and the `tokens`.
- `priced`: false when the provider gave no price, so `entry.cost` is 0. A price of 0 counts as a price.
- `provider`: the provider a `"completion"` or `"decision"` call asked for. It is undefined when the call named none, and for every other `kind`. For a connected agent's call, it is whatever that agent sent.

### onLog
Called with each line of the run's [log](/cli/logs), as it is written. It is also called for the lines of a child process, and for those of a connected agent that gave you the `parent` scope.

You can pass this one only from TypeScript. Nothing is sent unless logging is on (`"observability": true` in `agency.json`). For a connected agent's lines, logging must be on where that agent runs. No log file is needed.

```ts
import { appendFileSync } from "node:fs";

const callbacks = {
  onLog: ({ line }) => appendFileSync("all-runs.jsonl", line + "\n"),
};
```

- `traceId`: the trace id of the run that wrote the line. A connected agent's run has an id of its own, which starts with yours.
- `line`: the event as JSON, as a log file would hold it, with no line break at the end

A line can be lost when a connected agent's connection drops or is very slow.

A connected agent's `traceId` and `line` are whatever that agent sent. Check them before you save them beside your own runs' lines: read each one with `parseStatelogLine`, and check its trace id with `isServedUnder`. Both come from `agency-lang/logs`:

```ts
import { isServedUnder, parseStatelogLine } from "agency-lang/logs";

/** Whether `line` is one event of a run that the run `mine` started. */
function isFromMyAgent(line: string, mine: string): boolean {
  const parsed = parseStatelogLine(line, 1);
  return (
    !line.includes("\n") &&
    parsed.kind === "event" &&
    isServedUnder(parsed.entry.event.trace_id, mine)
  );
}
```

### onOAuthRequired
Called when an MCP server needs OAuth authorization before it can be used.

- `serverName`: the name of the server requesting authorization
- `authUrl`: the URL the user must visit to authorize
- `complete`: a `Promise<void>` that resolves once authorization finishes
- `cancel()`: call this to cancel the authorization flow

### onFunctionStart
Called when a function (tool) begins executing. Fires for every Agency `def` — both your own functions and the auto-imported stdlib functions (`print`, `sleep`, `range`, `fetch`, …). It does *not* fire for language built-ins such as `interrupt`, `checkpoint`, `llm`, or `fork`, which compile to dedicated constructs rather than function bodies.

- `functionName`: the name of the function
- `args`: the arguments passed to the function
- `moduleId`: the module the function belongs to

### onFunctionEnd
Called when a function (tool) finishes executing.

- `functionName`: the name of the function
- `timeTaken`: how long the function took in milliseconds

### onEmit
Called when agency code invokes `emit(...)`. Receives whatever value was passed to `emit`. You can use this to emit generic event data. Note you'll need to import `emit` first:

```ts
import { emit } from "std::statelog"
```

### onToolCallStart
Called when the LLM invokes a tool call.

- `toolName`: the name of the tool being called
- `toolCallId`: the model's id for this call, or undefined when the model gives none, which Gemini can do
- `args`: the arguments passed to the tool

To match a call's end to its start, compare `toolName`, `toolCallId` and `args` together. The id alone isn't enough, because it is unique only within one model reply. When a tool runs a subagent, the subagent's own calls can have the same id while that tool is still running.

### onToolCallEnd
Called when a tool call finishes.

- `toolName`: the name of the tool
- `toolCallId`: the id `onToolCallStart` got for this call
- `args`: the arguments passed to the tool
- `result`: the result returned by the tool
- `timeTaken`: how long the tool call took in milliseconds

### onStream
Called during streaming LLM responses. The data is a tagged union with one of these types:

- `{ type: "text", text }` — a chunk of streamed text
- `{ type: "commentary", text }` — a chunk of a progress note the model wrote before its answer, such as "I'm checking the docs." (OpenAI only)
- `{ type: "tool_call", toolCall }` — a streamed tool call
- `{ type: "done", result }` — streaming is complete
- `{ type: "error", error }` — an error occurred during streaming

### onTrace
Called for each trace line emitted during execution. Providing this callback automatically activates tracing for the execution. Receives a `TraceEvent` object:

- `runId`: a unique id identifying this run (useful for distinguishing concurrent requests)
- `line`: the trace line, one of:
  - `{ type: "header", ... }` — trace metadata (first line)
  - `{ type: "chunk", hash, data }` — content-addressed data block
  - `{ type: "manifest", ... }` — checkpoint reference (one per step)
  - `{ type: "footer", checkpointCount, chunkCount, timestamp }` — emitted when execution completes

### onThreadStart
Called when a thread or subthread begins.

- `threadId`: the thread's id in slug form (e.g. `"t3"`)
- `threadType`: either `"thread"` or `"subthread"`
- `parentThreadId`: the parent thread's id in slug form, when present
- `label`: the label from `thread(label: "...") { ... }`, if any
- `isResumption`: `true` when the thread is entered via continue/session

### onThreadEnd
Called when a thread closes.

- `threadId`: the thread's id in slug form
- `label`: the thread's label, if any
- `eagerSummarize`: whether the thread was opened with `thread(summarize: true)`
- `messages`: a `MessageJSON[]` snapshot of the thread at close
