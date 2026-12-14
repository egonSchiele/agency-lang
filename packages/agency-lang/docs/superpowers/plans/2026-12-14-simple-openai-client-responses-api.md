# SimpleOpenAIClient: send Responses API requests

Ticket: ADI-406. Goes on PR #1656, which changes the default model.

## Background

`SimpleOpenAIClient` (`lib/runtime/simpleOpenAIClient.ts`) is the small
`LLMClient` that calls OpenAI with `fetch` and no smoltalk. A program picks it
with `setLLMClient(new SimpleOpenAIClient())`, or from TypeScript with
`__setLLMClient(...)`. It sends every request to Chat Completions
(`/v1/chat/completions`).

Two problems, one of them new:

1. **The new default models need the Responses API for tools.**
   `gpt-6.1-terra` takes tools only through the Responses API. `gpt-6-luna`
   takes them over Chat Completions only at reasoning effort `none`, which the
   client never sends. The client falls back to `DEFAULT_MODEL`, so after
   #1656 its tool calls fail on the default.

2. **The client's tool loop is already broken, on every model.** I checked
   this while sizing the work. The client turns each message into JSON with
   smoltalk's `toJSON()`. That method writes an assistant's tool calls as
   `toolCalls` with `arguments` as an object. The client looks for
   `tool_calls`, so it drops them. For a history of a user message, an
   assistant tool call, and the tool's result, it sends:

   ```json
   { "role": "assistant", "content": null },
   { "role": "tool", "content": "5", "tool_call_id": "call_1" }
   ```

   I sent that body to OpenAI with `gpt-4o-mini`, and it was refused:
   `Invalid value for 'content': expected a string, got null.` With `""` as
   the content it is still refused: `messages with role 'tool' must be a
   response to a preceeding message with 'tool_calls'`. So the second request
   of any tool loop fails today. No test catches this, because no test
   makes a tool call through this client.

## The change

smoltalk already turns each message into Responses API input items, through
`toOpenAIResponseInputItem()` on every message class. For the same history it
returns:

```json
{ "type": "message", "role": "user", "content": "add 2 and 3" },
{ "type": "function_call", "call_id": "call_1", "name": "add", "arguments": "{\"a\":2,\"b\":3}" },
{ "type": "function_call_output", "call_id": "call_1", "output": "5" }
```

The client will use it instead of building messages itself. That fixes both
problems in one place, and the conversion stays smoltalk's job.

In `lib/runtime/simpleOpenAIClient.ts`:

- `text()` posts to `https://api.openai.com/v1/responses`.
- `buildRequestBody` sends:
  - `input`: `messages.flatMap((m) => m.toOpenAIResponseInputItem())`.
  - `tools`: each as `{ type: "function", name, description, parameters }`.
    The Responses API puts these at the top level, not under `function`.
  - `text.format`: `{ type: "json_schema", name: "response", schema, strict: true }`
    when the call has a `responseFormat`. This replaces `response_format`.
  - `max_output_tokens` in place of `max_tokens`, and `temperature` as before.
- Reading the reply:
  - The text is the `output_text` parts of the `message` items in `output`.
  - Tool calls are the `function_call` items: `call_id` becomes the id, and
    `arguments` is parsed from its JSON string.
  - Usage comes from `usage.input_tokens`, `usage.output_tokens`,
    `usage.total_tokens`, and `usage.input_tokens_details.cached_tokens`.
- `embed()` does not change. Embeddings have no Responses API form.

## Tests

- `lib/runtime/simpleOpenAIClient.test.ts`: give the client a fake network
  that records the request and returns a fixed reply. Check that:
  - a history with a tool call becomes `function_call` and
    `function_call_output` items with the same `call_id`;
  - tools are sent in the flat shape;
  - a `responseFormat` becomes `text.format`;
  - a reply with a `function_call` item becomes a `ToolCall` with parsed
    arguments, and a reply's `output_text` becomes the output.
- `tests/agency-js/simple-openai-client-tools/`: a real-model test. The
  TypeScript side sets the client with `__setLLMClient(new SimpleOpenAIClient())`,
  and the Agency side calls `llm()` with one tool. It checks that the tool ran
  and the answer uses its result. This is the test that would have caught
  problem 2. It runs in the post-merge Real-LLM suite.
- `docs/dev/llm/llm-clients.md` and `docs/dev/runtime/config.md`: say the
  client uses the Responses API, and drop the Chat Completions limit from
  config.md.

## Not in this change: top-level `setLLMClient` does nothing under `agency run`

While testing I found a third bug. A file with `setLLMClient(client)` at the
top level does not use that client in the run it starts. The top-level code
runs inside the run's own context, which copied the client when the run
began. `setLLMClient` then changes only the shared `__globalCtx`
(`lib/templates/backends/typescriptGenerator/builtinFunctions/setLLMClient.mustache`).
I gave the client a bad API key, and the program still answered through
smoltalk.

`tests/agency/setLLMClient.agency` uses exactly this pattern. It passes only
because its judge checks for a "4", which smoltalk's answer also contains.

This is a different mechanism (top-level code and per-run contexts), so it
is ticket ADI-407 rather than part of this change. The agency-js test
above sets the client from TypeScript, so it does not depend on this bug.
