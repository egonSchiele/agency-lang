---
name: LLM Calls, Part 2
description: More about LLM calls in Agency, including retries, timeouts, backoff, and other options.
---

# LLM calls, Part 2

Remember that LLM calls look like this.

```ts
const response = llm("What is the capital of France?")
print(response)
```

Read the section on [LLM calls](/guide/llm) if you need a refresher.

## When a tool call fails

LLMs are often flaky. A tool the model calls can fail: it might get the arguments wrong, or the tool itself might hit an error partway through. When that happens, the model sees the failure and can try again on its next turn.

The question is: should it be *allowed* to try again? For most tools, yes — retrying a failed read or a failed calculation is harmless. But some tools are dangerous to re-run. If a tool charged a credit card and then failed, blindly calling it again might charge the card twice. Agency lets you say which tools are which.

By default, a tool that fails stays callable. The model can call it again. This is the right default for the common case, but note what it does *not* say: it does not promise the tool is safe to re-run automatically. A human or an automated system should not assume an unmarked tool can be blindly repeated.

### `destructive`

Mark a tool `destructive` when re-running it could cause real damage — charging a card, sending an email, deleting a file:

```agency
destructive def chargeCard(amount: number): string {
  // ... talk to the payment provider ...
  return "charged"
}
```

A `destructive def` marks the whole body as destructive. Once the body starts, a failure anywhere removes the tool. The model cannot call it again: the operation may have half-finished, so its state needs a manual check.

One exception: a call that fails before the body starts (wrong or missing arguments) ran nothing, so the tool stays callable.

#### `destructive { }` regions

Marking a whole function is often too coarse. Most tools validate their arguments and ask for confirmation first. Rejecting that confirmation should leave the tool callable. Wrap only the effectful part in a `destructive { }` region, and keep the prep and the gate outside it:

```agency
def write(filename: string, content: string): Result {
  const path = resolvePath(filename)
  // Rejecting this gate is retryable: nothing has happened yet.
  return interrupt std::write("Write to this file?", { path: path })
  destructive {
    return try _write(path, content)
  }
}
```

Entering the region commits the tool. A failure inside it, or after it, removes the tool. A failure before it stays retryable, whether a validation refusal or a rejected gate. The region adds no new scope, so a variable declared inside it is visible afterward. A function with a `destructive { }` region is reported as destructive to clients, the same as a `destructive def`.

### `idempotent`

Mark a tool `idempotent` when re-running it is always safe, no matter how many times it happens — reading a record, looking something up, a pure calculation:

```agency
idempotent def add(a: number, b: number): number {
  return a + b
}
```

An `idempotent` tool stays callable after a failure (like the default), but the marker also records a promise you can rely on elsewhere: automated systems may re-run it freely.

### Choosing a marker

| Marker | Re-callable after a failure? | Meaning |
|---|---|---|
| *(unmarked)* | Yes | Re-callable, but not promised safe to repeat blindly. |
| `idempotent` | Yes | Always safe to re-run. |
| `destructive` | Only if the body/region never started | Dangerous to repeat; locked out once a destructive region is entered. |

These markers are about *retry safety* only. They are independent of [interrupts](/guide/interrupts), which gate whether a tool runs at all.

## Retries and timeouts

You can set timeouts for LLM calls, you can retry them multiple times, and you can set a backoff for how long to wait before retrying.

```ts
llm("Write a haiku about summer", {
  // max retry attempts (default 2; 0 disables)
  retries: 2,

  // per-attempt deadline (default 10min; 0 disables)
  timeout: 30s,

  backoff: {
    initial: 500ms,
    factor: 2,
    max: 10s
  },
})
```

### What's retried

Connection drops (ECONNRESET, fetch failed, …), `5xx`, `429`. A `429` is for rate limiting, and usually comes with a `Retry-After` header, saying how long to wait before retrying. If the LLM returns a `Retry-After` header, we ignore the backoff and use the header's value instead.

### What's not retried

`400`/auth errors, if a [guard](/guide/guards) fires, and a used-up allowance or credit (OpenAI's `insufficient_quota`, or a ChatGPT plan's usage limit). Those last ones come as a `429`, but waiting won't help, so they fail at once.


### When the call fails

When the retries run out, or the error can't be retried, the call returns a `Failure`, which is covered in the chapter on [error handling](/guide/error-handling). Its `data` says what went wrong, as far as the provider said:

- `attempts`: how many attempts were made
- `status`: the HTTP status, when there was one
- `kind`: `"quota"` (the account's allowance or credit is used up), `"auth"`, `"rateLimit"`, `"overloaded"`, `"contentPolicy"`, `"contextWindow"`, `"structuredOutput"` or `"requestTimeout"`, when the client recognized the error
- `code`: the provider's error code, such as OpenAI's `insufficient_quota`
- `param`: the request field the provider blamed

```ts
const r = try llm("Summarize this.")
if (isFailure(r) && r.data.kind == "quota") {
  print("The plan's usage is used up.")
}
```

## Other options to llm()

You can pass an options object as the second parameter, or use named arguments. All options are optional, and are grouped below by purpose.

### Model & sampling

| Option | Type |
|---|---|
| `model` | `string` |
| `provider` | `string` |
| `apiKey` | `{ openAi?, google?, anthropic?, ollama?, openRouter?, deepInfra?, liteLlm?, openAiCompat?, typesafe? }` |
| `baseUrl` | `{ ollama?, openRouter?, deepInfra?, liteLlm?, openAiCompat?, mlx?, typesafe? }`, with a string URL for each provider you override. |
| `maxTokens` | `number` |
| `temperature` | `number` |
| `reasoningEffort` | `"none" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"`. A level the model does not have becomes the nearest one it has. |
| `thinking` | `{ enabled: boolean, budgetTokens?: number }` |
| `stream` | `boolean` |

You can choose a server for one call:

```ts
node main() {
  const reply = llm("Hello", {
    model: "my-model",
    provider: "openai-compat",
    baseUrl: { openAiCompat: "http://localhost:8000/v1" },
  })
  print(reply)
}
```

`baseUrl` overrides the named providers' configured URLs for this call. Other providers keep their configured URLs, and later calls without `baseUrl` use their defaults. You can also write it as a named argument: `llm("Hello", baseUrl: { openAiCompat: "http://localhost:8000/v1" })` when the provider and model are already configured.

### Tools & context

| Option | Type | Description |
|---|---|---|
| `tools` | `any[]` | Tools the model may call. |
| `hostedTools` | `string[]` | Provider tools to enable (e.g. `["web_search"]`). |
| `memory` | `boolean` | Enable [memory](/guide/memory). |
| `maxToolResultChars` | `number` | The most characters from one tool result that are sent back to the model (`0` for no limit). A longer result is cut at the limit, unless the call sets `spillToolResultsOver`. |
| `spillToolResultsOver` | `number` | Save a tool result in the run when it is longer than this many characters or longer than `maxToolResultChars`, and send the model a short preview and a name to read the rest with. The LLM then uses the `readSpill` tool from `std::spill` to read the rest of the result. |

### Resilience

| Option | Type | Description |
|---|---|---|
| `retries` | `number` | Transport retries: the provider failed to answer. |
| `timeout` | `duration` | Per-attempt deadline. |
| `backoff` | `{ initial?: duration, factor?: number, max?: duration }` | Wait between transport retries. |
| `validationRetries` | `number` | Retries when a structured-output response fails schema validation. Each retry sends the validation error back to the model. Disabled by default (0). Independent of `retries`. |

See [retries and timeouts](#retries-and-timeouts) for more info.

### Escape hatch

| Option | Type | Description |
|---|---|---|
| `metadata` | `any` | Any arbitrary data to pass through to the API directly. |

Agency uses [Smoltalk](https://github.com/egonSchiele/smoltalk) behind the scenes for making LLM calls. Check out the [Smoltalk docs](https://egonschiele.github.io/smoltalk/).

## References
- There are several LLM-related [callbacks](/guide/callbacks).
- [std::llm](/stdlib/llm)
- [std::thread](/stdlib/thread)

TO add: streaming, custom LLM clients.
