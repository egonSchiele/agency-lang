# Plan: a served GGUF model's context, fit to memory

The agency-lang half of a plan reviewed and approved with the owner, written in Perry
(`docs/superpowers/plans/2026-12-14-served-context-window.md` on Perry's branch
`served-context-window`, with its review beside it).

## Why

A Perry chat on `unsloth/Qwen3.8-Flash-Next-GGUF:UD-Q4_K_XL`, served by `agency local serve`
on an M5 Ultra with 256 GB, stopped in its first turn: "request (38624 tokens) exceeds the
available context size (32768 tokens)". `LLAMA_SERVER_CONTEXT` started every GGUF model with
`-c 32768`. The model's file and Agency's catalog both say 262,144.

## What is built

- **Only `llama-server` (GGUF) changes.** MLX models grow their cache as they go.
- **No fixed size by default.** `-c` goes; `--fit on` starts from the model's own context and
  lowers it until the model fits. `--fit` is passed although recent builds default it on: the
  probe needs it, and a build without it would reserve the whole trained context.
- **The margin from memory actually available.** llama.cpp counts its whole GPU limit as free
  (measured on a 24 GB Mac: 18,185 MiB "free" of an 18,186 MiB limit with apps open). On a Mac
  `--fit-target = max(1,024 MiB, deviceFree - (available - reserve))`, with `deviceFree` from
  `llama-server --list-devices` (read once) and `available`/`reserve` the pool's own measure.
  Elsewhere, llama.cpp's own 1,024 MiB.
- **Added in review:** `--fit-ctx 32768`, so fit never gives less than the old fixed size, and
  the margin also keeps what the config's models not loaded yet are estimated to need.
- **A ceiling:** `maxContext` per model entry, at the top of the serve config, and
  `--max-context`. It becomes `-c`, used as given. Not taken by the load route. Refused on MLX.
- **"Update llama.cpp":** a `llama-server` whose `--help` lacks `--fit` is refused.
- **`GET /v1/models/{model}`:** `{ id, object: "model", contextWindow }`. A GGUF model's is
  read from `/props` (`default_generation_settings.n_ctx`) when it is ready, null before; an
  MLX model's is the `contextWindow` Agency knows (catalog, `client.modelAliases`). The id is
  the rest of the path, raw or encoded. Later facts go in the same answer (`ModelFacts`).
- `readiness.ts` and `servedContext.ts` are split out of `localServe.ts` to keep it under the
  line limit.

## Not in this plan

- Counting the context's cache in the memory check before a lazy load.
- One margin per device on machines with several.
- In-process GGUF keeps 32,768.

## Checks

Unit tests for the arguments, the margin, the probe, `/props`, the route and the config. The
opt-in `llamaServer.live.test.ts` on SmolLM2-135M: the endpoint reports 8,192 under `--fit`,
and 4,096 with a ceiling (passed locally with llama-server build 12774). Hand check after
release: the trace's model on the Mac Studio.
