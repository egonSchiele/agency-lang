# Models and settings

The agent picks a model provider automatically from the API keys in your environment. Set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`, and the agent will pick it up automatically.

You can also keep a key in your system keyring (the macOS Keychain, or the Secret Service on Linux). The agent reads it when the variable isn't set in your environment. A key in the environment always wins. Create the entry with this command, which asks for the key, so it never shows up in your shell history or in `ps`:

```bash
security add-generic-password -s agency-lang -a ANTHROPIC_API_KEY -w
```

The service is `agency-lang`, and the account is the variable's name. On Linux, use `secret-tool store --label agency-lang service agency-lang account ANTHROPIC_API_KEY`. Create it with these commands, not in Keychain Access: an entry made there doesn't trust the `security` command, so reading it asks for permission each time, and the agent gives up on it after 2 seconds. A key from the keyring becomes part of the agent's environment, just like one from your shell profile, so the commands the agent runs can see it.

You can also set an explicit model and provider:

```bash
agency agent --provider anthropic
agency agent --model claude-opus-4-8
```

## Model slots

The agent has one chat model, in the **main** slot. Every brain and subagent runs on it. The other slots point away from it:

- **embedding** — computes vector embeddings, needed for [memory](/agent/memory)
- **router** — a small model that sends a plain message straight to the coder or the researcher
- **judge** — a decision model that may refuse a shell command too complex to review
- **image** — the model the agent makes images with

If you set a provider, Agency will use its default model for that provider:

```bash
agency agent --provider google
```

`--model` sets the chat model:

```bash
agency agent --model claude-opus-4-8
```

You can also target a slot through `--model` using `slot=model`:

```bash
agency agent --model router=openrouter/jev-1.14
```

Agency will print the models its going to use at startup. You can also run `/model` to see the models it's currently using.

## Switching models mid-session

You can switch models without restarting by using `/model`. Run it bare to see the current slots
and pick from the catalog, or set a slot directly:

```
/model                                    # show current, then pick
/model claude-opus-4-8                    # set the chat model
/model router=openrouter/jev-1.14         # set another slot
```

You can use `/models` to list the hosted catalog with prices and context sizes. Pass a provider
to filter: `/models anthropic`.

## Local models

The agent can run a local model through [`smoltalk-llama-cpp`](https://www.npmjs.com/package/smoltalk-llama-cpp). Install it first:

```bash
npm i -g smoltalk-llama-cpp
```

Then launch the agent with `--local`, or switch mid-session with `/local`:

```bash
agency agent --local                 # guided setup: pick from a catalog
agency agent --local qwen3.5-2b      # a curated short name
agency agent --local ./model.gguf    # a local .gguf file
```

You can also just start to agency agent with `agency agent --local`, and it will guide you through the entire process. If you pick a model that you haven't downloaded, Agency will download it for you from hugging face.

`--local` runs the chat model locally and downloads it on first use. It is mutually exclusive with a `--model` chat model. Local models have no embedding endpoint, so memory falls back to its default behavior.

The ability to use local models is an important feature of Agency, and it's only possible because of important contributions by a few people:

- [Georgi Gerganov](https://github.com/ggerganov) (llama.cpp)
- [HuggingFace](https://huggingface.co) (hosts models for download)
- [Catai](https://github.com/withcatai) (node-llama-cpp)