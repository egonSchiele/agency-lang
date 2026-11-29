---
name: presets
description: Create, change, delete, or list agent presets (saved provider, model, and tool-limit settings).
---

# Presets

A preset is a named set of settings the agent can start with: a provider,
models, two tool limits, and `llm()` options. Presets live in the agent's
settings.json. A preset does not change your prompt, your tools, or the
approval policy.

A new chat starts with the preset, models, and effort the user last
chose, in any chat. There is no default preset. To have new chats start
with a preset, the user switches to it with `/preset <name>`, and
`/preset off` leaves it. You can't do either for them.

## Fields

Set only the fields the user asked for.

- `provider`: the provider, such as `anthropic`, `openai`, `google`, `openrouter`.
- `pin`: one model for normal work and deep reasoning.
- `slots`: a model per purpose. `main` is normal work, `reasoning` is deep
  reasoning, `embedding` is memory embeddings and must be written
  `provider/model`, such as `openai/text-embedding-3-small`. `router` is a
  decision model that sends a turn straight to the researcher or the
  coder, and must be written `provider/model`, such as
  `openrouter/jev-1.14`. `image` is the model `generateImageFile` makes
  images with, and must be written `provider/model`, such as
  `openai/gpt-image-1` or `google/gemini-3.1-flash-image`. Its provider is
  `openai`, `google`, `litellm`, or `openai-compat`. `off` clears it, so
  images use the default model.
- `local`: a local model name, `hf:` URI, `.gguf` path, `mlx:` URI, or
  model directory. With `local`, do not set `provider`, `pin`,
  `slots.main`, or `slots.reasoning`. `slots.embedding`, `slots.router`,
  `slots.image`, the tool limits, and `llmOptions` may be set with it.
- `maxToolCallRounds`: the most tool-call rounds in one turn, a whole number above zero.
- `maxToolResultChars`: the most characters of one tool result you see.
  `0` means no cap.
- `effort`: how hard a reasoning model thinks on every call: `low`,
  `medium`, `high`, or `default` for the provider's own level. The
  `--effort` flag overrides it.
- `llmOptions`: `llm()` options for the preset's models, the same fields
  `useLlmOptions` takes. The common one is `openRouter.provider`, which
  picks the companies OpenRouter may send calls to, such as
  `{ openRouter: { provider: { ignore: ["open-inference"] } } }`.
- `llmOptions.baseUrl.mlx`: the address of an MLX server on another
  machine, such as `{ baseUrl: { mlx: "https://my-mac.tailnet.ts.net:8090/v1" } }`.
  It only matters with an `mlx:` model in `local`. When the user gives
  an address but no model, ask which model that server is serving.
  Saving a preset with an address asks the user first.

## Tools

- `listPresets()`: the saved presets and the active one.
- `savePreset(name, preset)`: create or replace one.
- `deletePreset(name)`: delete one.
- `useLlmOptions(options)`: set `llm()` options for this session only,
  from the next turn. Nothing is saved. The user approves the change, and
  a `/model` or `/preset` switch drops it.

Every preset change asks the user to approve reading and writing settings.json.

## Steps

1. Call `listPresets` first when the request replaces or deletes a
   preset, or names one you have not seen.
2. Before replacing a preset that exists, tell the user what it holds now
   and ask whether to replace it.
3. After a save, tell the user how to use it in the words of the tool's
   reply: it gives the commands that work for that name. Saving does not
   switch the current session.
4. Report what the tool replied. A reply that starts with "Not saved"
   means nothing was saved.

## Example

User: make me a preset called cheap that uses openrouter with deepseek r1 for normal work

```
savePreset("cheap", { provider: "openrouter", slots: { main: "deepseek/deepseek-r1" } })
```

User: make it my default

Say that new chats start with whatever the user last chose, so running
`/preset cheap` now makes new chats start with it until they pick
something else.

User: use fireworks only for glm, and save that as a preset called glm-fw

```
useLlmOptions({ openRouter: { provider: { only: ["fireworks"], allowFallbacks: false } } })
savePreset("glm-fw", { provider: "openrouter", pin: "z-ai/glm-5.3-flash", llmOptions: { openRouter: { provider: { only: ["fireworks"], allowFallbacks: false } } } })
```

User: save a preset called studio that uses qwen3 coder on my mac studio at https://my-mac.tailnet.ts.net:8090/v1

```
savePreset("studio", { local: "mlx:mlx-community/Qwen3-Coder-Next-4bit", llmOptions: { baseUrl: { mlx: "https://my-mac.tailnet.ts.net:8090/v1" } } })
```
