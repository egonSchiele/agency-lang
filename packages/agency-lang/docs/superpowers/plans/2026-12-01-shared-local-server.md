# One local server for several apps: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `agency local serve` takes a JSON config, can load and unload
models while it runs, and serves GGUF chat models through `llama-server`.

**Architecture:** A zod schema defines one model entry. The config file,
`serve()` and the load route all use it. The pool and the front door stop
fixing their model list at startup. GGUF models become a third chat
runtime: a `llama-server` process behind the same front door, started
through a small Node wrapper so it dies with the server.

**Tech Stack:** TypeScript, zod 4, vitest, commander, Node `http`;
`llama-server` from llama.cpp (an external install).

**Spec:** `/Users/adityabhargava/agency-lang/.worktrees/serve-load-unload-gguf/packages/agency-lang/docs/superpowers/specs/2026-12-01-shared-local-server-design.md`.
Read it first. This plan argues from it and doesn't repeat its reasons.

All paths below are relative to `packages/agency-lang/`.

## Global Constraints

- Breaking changes are allowed. The CLI flags listed in the spec's part 1
  are removed, not deprecated.
- The model entry's field is `model`, never `name`.
- `engine` values are exactly `mlx`, `mlx-vlm`, `llama-cpp`. Kind values
  are exactly `chat`, `embedding`, `speech`, `image`, `vision`.
- Both schemas are `.strict()`.
- The admin routes (`/v1/agency/*`) keep `adminRefusal`: local host only,
  and a POST must be `content-type: application/json`.
- No new route ends or stops a request its caller didn't make.
- `serve` never downloads a model.
- `llama-server` is looked for only when a GGUF model is planned or loaded.
- Order for finding it: config `llamaServer`, `client.llamaCpp.server`,
  `AGENCY_LLAMA_SERVER`, `llama-server` on `PATH`. If none is found, the
  message says `brew install llama.cpp`.
- A GGUF model is served as `org/repo:QUANT` (its `hf:` URI without the
  prefix), or a loose file by its absolute path.
- Before each push: `pnpm exec prettier --check` on the changed files, and
  `pnpm lint:structure`. Run only the test files a task names; CI runs the
  rest.
- Three PRs, in order: Tasks 1–3 (config), 4–7 (load/unload/cancel), 8–10
  (GGUF). The spec and this plan go in the first PR.

## Review Focus

1. **A config file that isn't JSON, or doesn't exist.** The message names
   the file and the problem, and doesn't dump a stack. Tested in Task 1.
2. **One model named twice under two spellings** (a catalog name and its
   repo id). It's refused as a duplicate after resolving, not served twice.
   Tested in Task 2.
3. **The load route on a GGUF-only server for an MLX model whose Python
   lacks `mlx_lm`.** The answer is a 4xx/5xx with the install commands, and
   the server keeps running. Tested in Task 6.
4. **The caller of the load route hangs up mid-load.** The load finishes,
   and the model stays listed and ready. Tested in Task 6.
5. **Unload while a load of the same model is in progress.** That counts as
   busy: 409, and the load isn't ended. Tested in Task 7.

---

## PR 1: the config

### Task 1: The config schema and reading a config file

**Files:**
- Create: `lib/local/serveConfig.ts`
- Test: `lib/local/serveConfig.test.ts`

**Interfaces:**
- Produces:
  - `ModelEntrySchema` (zod), `ServeConfigSchema` (zod).
  - `type ServedModel = z.infer<typeof ModelEntrySchema>`.
  - `type ServeConfig = { port?: number; maxTokens?: number; python?: string; llamaServer?: string; logPrompts?: boolean; models: ServedModel[] }`.
    String entries are already turned into `{ model }`.
  - `parseServeConfig(raw: unknown, baseDir: string): ServeConfig`. Throws
    `Error` with one line per zod issue, as `<path>: <message>`.
  - `readServeConfig(file: string): ServeConfig`. Throws `Error` naming the
    file when it is missing or isn't JSON.
  - `checkModelEntry(raw: unknown): ServedModel`, used by the load route
    (Task 6).

- [ ] **Step 1: Write the failing tests** in `serveConfig.test.ts`:
  - `parses a full file`: the spec's example (part 1) parses; `models[0]`
    equals `{ model: "qwen3.5-2b" }`.
  - `refuses a misspelt key`: `{ models: [{ model: "a", lazzy: true }] }`
    throws a message containing `models[0]`.
  - `refuses an unknown engine`: `engine: "ollama"` throws, containing
    `models[0].engine`.
  - `refuses draftTokens without draft`: throws, containing `draftTokens`.
  - `refuses an empty models list`.
  - `takes relative paths from the file's folder`: with `baseDir` `/cfg`,
    `python: "./venv/bin/python"` becomes `/cfg/venv/bin/python`.
    `model: "./models/x"` becomes `/cfg/models/x`. `model: "org/repo"` and
    `model: "qwen3.5-2b"` are unchanged. `~/x` expands to the home folder.
  - `readServeConfig names a missing file`, and
    `readServeConfig names a file that isn't JSON`: messages contain the
    path.
- [ ] **Step 2: Run** `pnpm vitest run lib/local/serveConfig.test.ts`.
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the schemas, following the field tables in the
  spec's part 1. Put the `draftTokens`-needs-`draft` rule in a `.refine` on
  the entry. Resolve `model` as a path only when it starts with `./`,
  `../`, `/` or `~`. Resolve `python` and `llamaServer` when they are
  relative or start with `~`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Serve config: a zod schema for agency local serve`.

### Task 2: Per-model settings and the engine, in planning

**Files:**
- Modify: `lib/cli/serveArgv.ts` (`ServeTarget` only; the file is deleted
  in Task 3, so move `ServeTarget` to `lib/cli/localServe.ts` now)
- Modify: `lib/cli/localServe.ts`: `ServeSettings`, `ChatServerSettings`
  building in `serveTargets`, `Planned`, `planTarget`, `settingsFor`,
  `flagsNobodyTakes` (delete), `joinLazyPairs` (delete), `servingBanner`,
  and the messages that print `agency local serve --<flag>`.
- Test: `lib/cli/localServe.test.ts`

**Interfaces:**
- Consumes: `ServedModel` (Task 1).
- Produces:
  - `type Engine = "mlx" | "mlx-vlm" | "llama-cpp"`.
  - `ServeTarget = { model: string; kind?: ServeKind; engine?: Engine; lazy?: boolean; draft?: string; draftTokens?: number; limits?: ReplyLimits; prefillStep?: number }`.
    `runtime` and `flag` are gone.
  - `targetOf(entry: ServedModel): ServeTarget`.
  - `type ServerSettings = { port?: number; maxTokens?: number; python?: string; llamaServer?: string; logPrompts?: boolean }`.
    This replaces `ServeSettings`: the reply limits and `prefillStep` move
    off it.
  - `serveTargets(targets: ServeTarget[], settings: ServerSettings, deps?: ServeDeps): Promise<ServeHandle>`.
  - `Planned` gains `engine: Engine | null`, `limits: ReplyLimits` and
    `prefillStep: number | undefined`.

- [ ] **Step 1: Write the failing tests** (a new `describe("serveTargets from entries")`, reusing the `runServe` fixtures `recordedModel`, `fakeChild` and `deps`):
  - `gives each model its own reply limits`: two chat models, one with
    `limits: { hedgeLimit: 5 }`. Only that model's spawn args contain
    `--hedge-limit 5`.
  - `fills in mlx for an MLX chat model, and shows it in the banner`: the
    log contains `mlx` on that model's banner line.
  - `refuses llama-cpp for an MLX repo`: the error names the model and
    says `mlx`.
  - `refuses reply limits on a non-mlx model`: a speech model with
    `limits` throws, naming the model and the field.
  - `refuses draft on a model that isn't a chat model`.
  - `refuses one model named twice under two spellings`: the catalog name
    and the repo id of the same model throw "named twice".
    (Review Focus 2)
  - `serves a vision chat model on mlx-vlm when engine says so`.
  - `agency local list shows each chat model's engine` (in `local.test.ts`,
    beside the existing list tests).
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/localServe.test.ts -t "serveTargets from entries"`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `planTarget` works out the engine from the files when the entry gives
    none, and refuses a contradiction.
  - The per-model checks live in one function: `checkEntryFields(planned: Planned, target: ServeTarget): void`.
  - `settingsFor` builds each model's `ChatServerSettings` from its own
    `limits` and `prefillStep`. Machine defaults (`promptCacheBudget`,
    `prefillStepSize`) stay as they are.
  - Delete `flagsNobodyTakes` and `joinLazyPairs`, and their tests.
  - Change every message that prints a removed flag. Find them with
    `grep -rn "agency local serve --" lib --include=*.ts`. Each becomes a
    plain `agency local serve X` where the kind is read from the files, or
    the config entry (`{"model": "X", "kind": "embedding"}`) where it
    isn't. Update the message tests in `describe("messages")`.
- [ ] **Step 4: Run** `pnpm vitest run lib/cli/localServe.test.ts`.
  Expected: the new tests pass. The `runServe` tests that use removed
  flags fail; Task 3 ports them. Note which ones.
- [ ] **Step 5: Commit** `Serve: per-model settings and an engine for each chat model`.

### Task 3: The command line and `serve()` take the config

**Files:**
- Delete: `lib/cli/serveArgv.ts` and its tests (`valueFlagsOf`,
  `groupServeArgv`, `optionsByModel`, `argvAfterServe`, `targetsFromFlags`
  in `localServe.test.ts`)
- Modify: `scripts/agency.ts` (the `local serve` command, around line 2480)
- Modify: `lib/cli/localServe.ts`: `localServe`, `runServe` (replaced),
  `ServeFlags` (deleted), and the re-exports from `serveArgv.js`
- Modify: `lib/local/serve.ts`, and the package's `local` entry exports
- Modify: docs: `docs/site/cli/local.md`,
  `docs/site/guide/using-local-models.md`,
  `docs/site/guide/image-generation.md`,
  `docs/site/packages/lora/index.md`, `docs/site/stdlib/image.md`,
  `docs/site/stdlib/vision.md`, `docs/site/stdlib/agency/local.md`,
  `docs/dev/llm/mlx-local-models.md` (the `serveArgv`, lazy-pairs and
  flags paragraphs)
- Test: `lib/cli/localServe.test.ts`, `lib/local/models.test.ts` (or
  wherever `serve()` is tested: `describe("serve, from agency-lang/local")`)

**Interfaces:**
- Consumes: `readServeConfig`, `parseServeConfig` (Task 1);
  `serveTargets`, `targetOf`, `ServerSettings` (Task 2).
- Produces:
  - `serveConfig(config: ServeConfig, deps?: ServeDeps): Promise<ServeHandle>`
    in `localServe.ts`. This replaces `runServe`.
  - `localServe(values: string[], opts: { config?: string; port?: number; logPrompts?: boolean }): Promise<void>`.
  - `serve(config: ServeConfig | unknown, options?: { log?: (line: string) => void }): Promise<LocalServer>`.
    It parses with `parseServeConfig(config, process.cwd())` first.

- [ ] **Step 1: Write the failing tests.**
  - `localServe refuses names with --config`.
  - `--port overrides the file's port`.
  - `a name on the command line serves that model loaded at startup`.
  - `serve() takes a config object` (port `0`, one fake model).
  - `serve() refuses a bad config with the zod path`.
  - Port every `runServe(values, flags, deps)` test to
    `serveConfig({ models: [...] , ...settings }, deps)`. Same assertions.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/localServe.test.ts`.
  Expected: FAIL on the new tests.
- [ ] **Step 3: Implement.**
  - The commander declaration keeps `[models...]`, `--config <path>`,
    `--port <n>` and `--log-prompts`. Drop every other serve option. With
    no names and no config, the picker runs as today.
  - Delete `serveArgv.ts`.
  - Rewrite the docs' examples that use removed flags as config files. In
    `cli/local.md`, replace the long `serve` row of the subcommands table
    with the short command line, plus a "Config file" section that has the
    spec's field tables.
- [ ] **Step 4: Run** `pnpm vitest run lib/cli/localServe.test.ts lib/local`
  and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `Serve: names or a --config file on the command line; serve() takes the config`.
- [ ] **Step 6: Changelog, push, PR.** Add a changelog entry that marks the
  breaking change, then lint as in Global Constraints. The PR is titled
  "agency local serve: a JSON config". It includes the spec and this plan.

## PR 2: load, unload, cancel

### Task 4: One way to look up a served model by name

**Files:**
- Modify: `lib/cli/localServe.ts` (the handle's `load`, `unload`,
  `cancel`)
- Modify: `docs/site/guide/using-local-models.md` (the example around line
  684, and its `status()` output)
- Test: `lib/cli/localServe.test.ts`

**Interfaces:**
- Produces: `servedNameOf(served: string[], name: string, cacheDir: string): string | undefined`.
  Returns `name` itself if it is in `served`. Otherwise it resolves `name`
  the way `planTarget` does, and returns the served name if that is in
  `served`. Otherwise `undefined`. It never downloads and never throws for
  an unknown name.

- [ ] **Step 1: Failing tests:**
  - `finds a listed name as is`.
  - `finds a catalog name by its repo id`.
  - `finds a GGUF served name that _resolveModel can't resolve`. Use
    `unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M` in the served list.
  - `undefined for a name not served`.
  - `handle.unload("z-image-turbo") stops the model served as Tongyi-MAI/Z-Image-Turbo`.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/localServe.test.ts -t servedNameOf`.
  Expected: FAIL.
- [ ] **Step 3: Implement**, and use it in the handle's three methods. An
  unknown name throws the front door's `notServedMessage`.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `Serve: load, unload and cancel take a catalog name or a served name`.

### Task 5: The pool and the front door take models added at run time

**Files:**
- Modify: `lib/cli/modelPool.ts`
- Modify: `lib/cli/mlxServer.ts` (`startFrontDoor`: `served`, `inProgress`,
  the `/v1/models` route, `servedModelFor` calls)
- Test: `lib/cli/modelPool.test.ts`, `lib/cli/mlxServer.test.ts`

**Interfaces:**
- Produces, on `ModelPool`:
  - `add(plan: ModelPlan): void`. Throws if the model is already there.
  - `remove(model: string): Promise<void>`. Stops the model's process if it
    has one, then drops its record.
  - `models()`, which now reflects adds and removes.
- The front door calls `pool.models()` on every request. `inProgress[model]`
  is created on first use.

- [ ] **Step 1: Failing tests:**
  - modelPool: `add makes a model loadable`; `remove drops it from models()
    and stops its process`; `add of a served model throws`.
  - mlxServer: `serves a model added after the door opened`;
    `/v1/models lists an added model`; `a removed model gets a 404`.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/modelPool.test.ts lib/cli/mlxServer.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.** Plans now live only in `state.records`. The
  `plans` array goes; keep the plan order with insertion order.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Pool: add and remove models while serving`.

### Task 6: The load route and the handle's load

**Files:**
- Create: `lib/cli/loadModel.ts` (the shared load logic)
- Modify: `lib/cli/mlxServer.ts` (`adminRoutesFor`: a `POST
  /v1/agency/load` row; `notServedMessage` adds the route), and
  `lib/cli/localServe.ts` (the handle's `load`; how `startFrontDoor` gets
  the loader)
- Test: `lib/cli/loadModel.test.ts`, `lib/cli/mlxServer.test.ts`

**Interfaces:**
- Consumes: `checkModelEntry` (Task 1), `targetOf`/`planTarget` (Task 2),
  `servedNameOf` (Task 4), `pool.add`/`pool.remove` (Task 5).
- Produces:
  - `type LoadOutcome = { ok: true; model: string } | { ok: false; status: number; message: string }`.
  - `createLoader(deps: { pool: ModelPool; plan: (target: ServeTarget) => ModelPlan; checkRuntime: (plan: ModelPlan) => string | null }): (entry: ServedModel, from: "route" | "handle") => Promise<LoadOutcome>`.
    `checkRuntime` returns a message when the kind's Python modules or
    `llama-server` are missing.
  - `ServeHandle.load(model: string | ServedModel): Promise<string>`.
    Resolves with the served name, and throws an `Error` with the outcome's
    message.
  - `ServeHandle.models` becomes a getter over `pool.models()`. Test it:
    `handle.models includes a model loaded through the handle`.

Behaviour, as the spec's part 2 says:
- From `"route"`: `lazy: false` or `draft` gives 400. The entry is forced
  lazy.
- From `"handle"`: every field is honoured, and no `lazy` means pinned.
- A served model whose engine, kind or settings differ from the entry
  gives 409, naming how it is served.
- Two loads of one new model share one add and one load. Keep a
  `Record<string, Promise<LoadOutcome>>` of loads in progress, keyed by
  served name.
- A first load that fails calls `pool.remove`.
- Status codes reuse `STATUS_FOR_REFUSAL`. A bad entry or a name `serve`
  refuses gives 400.

- [ ] **Step 1: Failing tests** in `loadModel.test.ts` (fake pool):
  - `adds and loads a new model, answering its served name`.
  - `answers at once for a ready model`.
  - `two loads of one new model add it once`: `pool.add` is called once,
    and both outcomes are `ok`.
  - `a first load that fails removes the model`.
  - `not enough memory answers 503 and removes the model`.
  - `409 for another engine than the served one`.
  - `400 for lazy false from the route`, `400 for draft from the route`.
  - `the handle may pin a model`: the plan from a handle entry with no
    `lazy` has `lazy: false`.
  - `a missing runtime answers with its message and the server keeps
    serving`. `checkRuntime` returns the install text, the outcome isn't
    ok, and other models still answer. (Review Focus 3)
  - mlxServer: `POST /v1/agency/load from another host is refused`;
    `a load whose caller hangs up still finishes`: close the client
    mid-load, then `/v1/agency/status` shows the model `ready`. (Review
    Focus 4)
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/loadModel.test.ts lib/cli/mlxServer.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.** `checkRuntime` for MLX kinds reuses
  `checkPython` with `modulesFor(planned)`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Serve: POST /v1/agency/load, and the handle loads models it doesn't serve`.

### Task 7: The unload route, the cancel test, and the docs

**Files:**
- Modify: `lib/cli/mlxServer.ts` (a `POST /v1/agency/unload` row)
- Modify: `docs/site/cli/local.md` (routes, cancelling one request,
  `default_model` on a shared server), `docs/site/guide/using-local-models.md`
  (sharing one server between apps), `docs/dev/llm/mlx-local-models.md`
  (adding a model at run time), the doc comments on `ServeHandle`
- Test: `lib/cli/mlxServer.test.ts`

**Interfaces:**
- Consumes: `servedNameOf` (Task 4), `pool.status()`, and the loads in
  progress from Task 6.
- Produces: the route. It answers `200 {"model", "state": "stopped"}`,
  404, or 409.

- [ ] **Step 1: Failing tests:**
  - `unload answers 404 for a model not served`.
  - `unload answers 409 while a request runs, and the request finishes`.
  - `unload answers 409 while the model loads, and the load finishes`.
    (Review Focus 5)
  - `after unload a lazy model loads on its next request`.
  - `after unload a startup model is refused until loaded`.
  - `closing one request leaves another on the same model running`. Two
    streamed requests to one fake process, abort the first, and the second
    gets its whole body.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/mlxServer.test.ts`.
  Expected: FAIL on the new tests (the cancel one may pass already; keep
  it).
- [ ] **Step 3: Implement** the route, then write the docs. The busy check
  is `requestsInProgress > 0`, or the model is in the loads in progress,
  or its state is `loading`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Serve: POST /v1/agency/unload; document cancelling one request`.
- [ ] **Step 6: Changelog, lint, push, PR** "agency local serve: load and
  unload models while serving".

## PR 3: GGUF

### Task 8: The llama-server runtime

**Files:**
- Create: `lib/cli/llamaServer.ts` (finding the program, its arguments,
  readiness)
- Create: `lib/cli/llamaServerWrapper.mjs`, and add it to the `.mjs` copy
  in `Makefile`
- Modify: `lib/cli/localServe.ts`: `ChatRuntime` gains `"llama-server"`;
  `CHAT_RUNTIMES`; `ChatRuntimeSpec.modules` generalised to
  `check: (deps) => string | null`; `planModel` stops refusing GGUF;
  `serveChoices` includes GGUF chat models; `waitUntilLoaded` retries on
  503 for this runtime; the spawn passes `process.execPath` and the
  wrapper for this runtime
- Modify: `lib/stdlib/localModels.ts` (`_mlxServedName` handles GGUF), and
  `lib/config/config.ts` (`client.llamaCpp.server`, in the type and the
  zod schema)
- Test: `lib/cli/llamaServer.test.ts`, `lib/cli/localServe.test.ts`,
  `lib/stdlib/localModels.test.ts`

**Interfaces:**
- Produces:
  - `chooseLlamaServer(args: { configured?: string; agencyJson?: string; env?: string; which: (name: string) => string | null }): { path: string } | { missing: string }`.
    `missing` is the message containing `brew install llama.cpp`.
  - `llamaServerArgs(args: { file: string; port: number; contextSize?: number }): string[]`.
    It starts with `-m <file> --host 127.0.0.1 --port <port> --jinja`. The
    context size and the parallel slots are the builder's call; write the
    reason in a comment.
  - `LLAMA_SERVER_WRAPPER: string`, the wrapper's path. The wrapper runs
    as `node <wrapper> <llama-server> <args...>`, spawns the program with
    inherited stdout and stderr, kills it when its own stdin closes, and
    exits with its code.
  - `stopsOnClose: () => true` for this runtime, unless the live check
    (Task 10) shows that a request that isn't streamed keeps running.

- [ ] **Step 1: Failing tests:**
  - `chooseLlamaServer`: the order (config, agency.json, env, PATH); and
    `missing` when none is found.
  - `llamaServerArgs` starts as above.
  - `the wrapper stops llama-server when its parent goes`. Spawn the
    wrapper around `node -e "setInterval(()=>{},1000)"`, close its stdin,
    and check that both exit within 2 s. Model it on
    `exitWithParent.test.ts`.
  - `_mlxServedName gives org/repo:QUANT for an hf: GGUF, and the path for
    a loose file`.
  - runServe fixtures: `serves a downloaded GGUF model with llama-server`.
    The spawn program is `process.execPath`, its args start with the
    wrapper, and the readiness probe is `GET /health`.
  - `waits through 503 from /health`.
  - `refuses a GGUF model that isn't downloaded, naming the download
    command`, and nothing is downloaded.
  - `refuses a GGUF embedding model`.
  - `does not look for llama-server when no GGUF model is served`.
  - `the picker offers a downloaded GGUF chat model`.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/llamaServer.test.ts lib/cli/localServe.test.ts lib/stdlib/localModels.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.** Find the GGUF file through the downloaded
  models (`_listDownloadedModels`), never `_registerLocalModel`. Use
  file size + 1 GB as the memory estimate, as for any chat model.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Serve: GGUF chat models through llama-server`.

### Task 9: The request rule and the model card for served GGUF

**Files:**
- Create: `lib/cli/llamaServerRules.ts`
- Modify: `lib/cli/localServe.ts` (`rules` on the llama-server runtime),
  `lib/runtime/localDefaults.ts` (`localSamplingFor`)
- Test: `lib/cli/llamaServerRules.test.ts`,
  `lib/runtime/localDefaults.test.ts`

**Interfaces:**
- Produces: `LLAMA_SERVER_RULES: RequestRules`, in the shape of
  `MLX_VLM_RULES`.

- [ ] **Step 1: Failing tests:**
  - `drops hedge_limit, repeat_limit and limit_answers`.
  - `passes temperature, top_p, top_k, chat_template_kwargs and
    reasoning_effort`.
  - `reasoning_budget`: pass or drop, whichever Task 10's live check
    finds. Until then, drop it, and say so in a comment.
  - `localSamplingFor finds the card for org/repo:QUANT`.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/llamaServerRules.test.ts lib/runtime/localDefaults.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Serve: shape mlx requests for llama-server; served GGUF models get their card`.

### Task 10: The live check, and the GGUF docs

**Files:**
- Create: `lib/cli/llamaServer.live.test.ts`. It is skipped when
  `chooseLlamaServer` finds nothing, or the small catalog GGUF model isn't
  downloaded.
- Modify: `docs/site/cli/local.md`, `docs/site/guide/using-local-models.md`
  (a served GGUF model, reached through the `mlx` provider; what the name
  is; that "mlx" means the local server), `docs/dev/llm/mlx-local-models.md`
  (a llama-server section: the wrapper, readiness, the rule, the tested
  version), the changelog

- [ ] **Step 1: Write the live test.** Serve the smallest catalog GGUF chat
  model, then:
  - make a plain chat request;
  - make one with tools;
  - make one with tools and `response_format`, then a follow-up with
    `tool_choice: "none"` (smoltalk's two-request shape);
  - abort a request that isn't streamed, and check that a second request
    starts within a second.
- [ ] **Step 2: Run** `pnpm vitest run lib/cli/llamaServer.live.test.ts`
  on a Mac with `llama-server`. Record each "Not checked yet" item from the
  spec in the dev doc, with the version tested. If a request that isn't
  streamed keeps running, set `stopsOnClose` like mlx-vlm and document it.
  If `reasoning_budget` is read per request, flip Task 9's rule and its
  test.
- [ ] **Step 3: Write the docs.**
- [ ] **Step 4: Commit** `Serve: a live check of llama-server, and the GGUF docs`.
- [ ] **Step 5: Changelog, lint, push, PR** "agency local serve: GGUF
  models through llama-server".
