# AgencyConfig

## Overview

`AgencyConfig` (`lib/config/config.ts`) defines all compiler and runtime configuration options for Agency. It is typically loaded from an `agency.json` file, with an optional `agency.local.json` merged over it, but can also be passed programmatically. The CLI accepts a `-c` / `--config` flag to load one specific file instead.

For basic usage examples, see [`docs/misc/config.md`](../../misc/config.md).

## Config resolution (single source of truth)

The effective config for a program is assembled from three sources, defined and
documented in one place — the "Config resolution" section at the bottom of
`lib/config/config.ts`. In increasing precedence:

1. **Config files** — a `ConfigTarget` (`lib/config/target.ts`): the `-c` file
   alone, or `agency.json` with `agency.local.json` merged over it. The base.
2. **CLI flags** — `--trace` / `--log-file` / `--strict`, mapped onto config by
   `applyCliFlags()`. This is the only definition of what each flag means.
3. **`AGENCY_CONFIG_OVERRIDES`** — a JSON `Partial<AgencyConfig>` in the
   environment (`readConfigOverrides`). Used to push config into a process whose
   config was baked at compile time and can't be re-derived from source (the
   precompiled built-in agents, `agency pack` bundles). It is the env-transport
   twin of the subprocess IPC `configOverrides` message, and both are applied by
   the single runtime merge `applyRuntimeConfigOverridesToContextArgs`.

Where applied: sources 1⊕2 at the CLI (baked into the generated program);
source 3 at runtime, in the `RuntimeContext` constructor. Inspect the resolved
result with `agency config show` (secrets masked; `--show-secrets` to reveal).

The runtime merge has three entry points: the `AGENCY_CONFIG_OVERRIDES`
variable, the IPC message a parent sends a child, and
`withRuntimeConfigOverrides`, for a host that imports compiled modules itself.
All three apply the same fields, including the `client` settings. A child
started by `run` receives its parent's settings through the IPC message; see
"What a child inherits" in `docs/dev/runtime/subprocess-ipc.md`.

## Config files

### Config paths

`lib/config/paths.ts` matches dotted config paths, where `*` matches any one key:

```ts
matchesConfigPath("mcpServers.*.env.*", ["mcpServers", "fs", "env", "TOKEN"]); // true
matchesConfigPath("mcpServers.*", ["mcpServers", "fs", "env"]); // false
```

Two tables are lists of these paths. `CONFIG_MERGE_RULES` (`lib/config/merge.ts`) lists the fields a local file replaces whole. `SECRET_CONFIG_PATHS` (`lib/config/config.ts`) lists the fields `agency config show` masks. A test in `lib/config/config.test.ts` checks that every path in both tables exists in `AgencyConfigSchema`.

### The merge

`mergeConfig(base, override)` returns a new object. Here is the default behavior:

```json
// agency.json
{ "log": { "host": "https://h", "projectId": "team" }, "coverage": { "exclude": ["a/**"] } }

// agency.local.json
{ "log": { "projectId": "me" }, "coverage": { "exclude": ["b/**"] } }

// result
{ "log": { "host": "https://h", "projectId": "me" }, "coverage": { "exclude": ["b/**"] } }
```

1. Objects merge key by key, at every depth.
2. An array in the override replaces the base array.
3. Any other value in the override replaces the base value.
4. A `"__proto__"` key is dropped from both sides. Every other key name is copied.

A value at a `CONFIG_MERGE_RULES` path replaces the base value whole. With the rule `mcpServers.*`, a local server named `search` replaces the base `search` entry, and a base server the local file does not name is kept.

To add a rule, add a row to `CONFIG_MERGE_RULES` and a row to the table in `docs/site/guide/agency-config-file.md`. A test in `lib/configMerge.test.ts` checks that the guide lists every rule.

### Config targets

A `ConfigTarget` (`lib/config/target.ts`) says where config comes from:

```ts
type ConfigTarget =
  | { kind: "file"; path: string } // -c foo.json, or ~/agency.json
  | { kind: "project"; dir: string }; // dir/agency.json with dir/agency.local.json over it
```

| Function | What it gives back |
| --- | --- |
| `readConfig(target)` | The config to use. For a project, the merge of both files. |
| `configFiles(target)` | The files `readConfig` reads that exist. |
| `writeTarget(target)` | The one file a writer reads and writes: the named file, or `dir/agency.json`. |
| `configTarget(cliConfig, fallback)` | A file target when `-c` was given, and `fallback` otherwise. |

Each command builds its target once. Most commands fall back to `projectTarget(process.cwd())` through `getConfigTarget()` in `scripts/agency.ts`. The `agency local` commands fall back to `defaultAliasTarget()`, which is the nearest project above the current directory, or `~/agency.json` alone. The language server and `@agency-lang/mcp` find the project with `findProjectRoot`, which counts a directory with either file.

`readConfig` validates each file, merges them, and validates the result again. The second pass checks rules that span both files. It also puts keys back in schema order. `deriveConfigKey` (`lib/compiler/buildManifest.ts`) is `JSON.stringify(config)`, so two equal configs must print the same way. A test in `lib/cli/precompile.test.ts` splits one config across the two files to guard this.

### Writers

A command that edits config gets its file from `writeTarget` and reads only that file. If a writer read the merged config and wrote it back, it would copy local values into `agency.json`. No command writes to `agency.local.json`.

### Test fixtures

`mergeFixture` (`lib/cli/commands.ts`) merges a fixture directory's config files over the CLI config. It applies `--refuse-splices` again after the merge, so a fixture cannot cancel it. `agency test`, `agency test js`, and the precompile step all use it. A config file it cannot read is returned as an error, and only that fixture fails.

### MCP servers

The server schema lives in `lib/config/mcpServers.ts`. `@agency-lang/mcp` imports it, and `readConfig`, from the `agency-lang/config` export (`lib/config/public.ts`). The stdlib MCP module (`lib/stdlib/mcp.ts`) handles unvalidated server maps, such as the agent's `settings.json`, with its own `RawMcpServers` type.

### Secrets

Config is compiled into the generated program, so values from `agency.local.json` can end up in build output. The local file is not a place for secrets.

### Every command translates its flags in the same place

`applyCliFlags` is the only definition of what a flag means, and every command
that turns a flag into a setting calls it — `run`, `compile`, `typecheck`, and
the bundled agents. Do not hand-write `config.x = y` in a command action. The
one exception is the root `-v` / `-c`, handled inside `getConfig()` itself, so
it is still applied in exactly one place for every command.

`typecheck` was the last holdout and was migrated in the change that added this
section. Its `--strict` was hand-written rather than shared — but its narrower
meaning was correct, and is preserved. See the next section.

### The same flag name may mean different things on different commands

`--strict` is the live example. On `run`/`compile` it sets both `strict` and
`strictTypes`, because the compile path has a gate that only opens on `strict`.
On `typecheck` it sets `strictTypes` alone: that command runs the checker
unconditionally and computes its own exit code, so it never reaches the gate.

Setting `strict` on `typecheck` would therefore be **inert**, not harmful —
`typechecker.strict` has exactly one reader in the repo, the gate itself
(`lib/compiler/compile.ts`). The narrow field is still the right call for a
different reason: a setting that reads as meaningful and does nothing is a
trap, and it would quietly begin to matter the day `typecheck` grows a compile
path.

The two meanings are two fields on `CliFlags` (`strict` and `strictTypes`), not
a branch inside `applyCliFlags`. The command picks the meaning it wants by
choosing a field; the helper never needs to know which command called it.

### `--refuse-splices`

`refuseSplices` declines compile-time generator execution: a file containing a
`$( ... )` fails with `AG8016` instead of the generator being run. It is off
by default and matters to builds and to the editor. Commands that only check
code, such as `agency tc`, refuse splices whatever the setting says, so
`"refuseSplices": false` in a project's `agency.json` cannot turn generators
on. `agency tc` still accepts the flag and ignores it. See
`docs/dev/language/splices.md`.

Worth knowing when adding any refusing flag: because it is config, anything
that merges another config **over** the CLI-derived one cancels it. That is how
`agency test run` beat this flag until both of its merge sites re-applied the
CLI intent. A subprocess inherits only the settings listed in "What a child
inherits" in `docs/dev/runtime/subprocess-ipc.md`, and `refuseSplices` is not
one of them, so a flag like this has to be forwarded to a subprocess
explicitly.

### `--platform`

`platform` names the platform the program is checked against, `node` by
default or `browser`. It turns on the capability check and changes nothing in
the emitted code; see `docs/dev/language/capabilities.md`. `compile` and
`typecheck` take the flag. `run` always runs on Node and does not. `pack` keeps
its own `--target node`, because it can only produce a Node bundle today.

## Flags that are NOT config

Not every flag becomes a setting, and forcing one to be a setting is a mistake.
There are three channels, and most new flags belong to one of the first two:

- **Config** (this document) — a value the compiler reads, or one that gets
  baked into the generated program. Goes through `applyCliFlags`.
- **Resolved objects passed as arguments** — `--policy` / `--approve` /
  `--reject` become an interrupt policy object via `resolveRunPolicy`,
  `--max-cost` / `--max-time` become a budget via `resolveBudget`, the test
  runner's output sink is a live object with methods, and `--agency-only`
  selects a different compile path (through the closure validator) rather than
  setting a value.
- **Forwarded verbatim to a child command line** — `agency doctor` accepts
  `--trace [file]` and `--log-file <path>` and translates neither. It pushes
  them back onto an argv for a child `agency` invocation (`lib/cli/doctor.ts`),
  where `applyCliFlags` runs in that process instead. A wrapper command that
  shells out belongs here, and the flag's meaning is still defined in exactly
  one place — just not in this one.

The test for which channel a flag belongs in: *is it a plain value the compiled
program needs baked in, or is it a live object, or a choice of code path, or is
this command a wrapper that re-invokes `agency`?* The first is config; the next
two are arguments; the last is forwarding. `agency run` and `agency test run`
both use the first two channels, which is expected, not drift.

## What `--model` means

`agency run --model` and the `agency <file>` shorthand set the run's default
model. The value is parsed by `resolveModelFlag` in `lib/cli/modelFlag.ts` and
mapped by `applyCliFlags`:

| you write | `client.defaultModel` | `client.defaultProvider` |
| --- | --- | --- |
| `gpt-5-mini` | `gpt-5-mini` | **deleted** |
| `anthropic/claude-opus-4-8` | `claude-opus-4-8` | `anthropic` |
| `openrouter/anthropic/claude-sonnet-4` | `anthropic/claude-sonnet-4` | `openrouter` |

The split is on the **first** slash only, which is what lets an OpenRouter model
identifier survive as the model name.

With no model anywhere (no flag, no `client.defaultModel`), codegen bakes
`DEFAULT_MODEL` and `DEFAULT_PROVIDER` from `lib/config/config.ts` together
(`gpt-6-luna` through `openai-responses`; the provider is named because the
inferred route for an OpenAI model is the base `openai` client, which has no
hosted web search). A configured model without a provider is baked alone, so
smoltalk infers the provider for the model the user named. The same constant
is the fallback in the optimizer's mutator and
`SimpleOpenAIClient`. Note that the gpt-5 family rejects
`temperature`; a program that sets it must also name a model that accepts it.

Three things about this are easy to get wrong later.

**A bare model drops the provider rather than leaving it.** The code generator
emits a provider only when `client.defaultProvider` is truthy, so clearing it is
how smoltalk is allowed to infer the provider from the model name. If your
`agency.json` sets `defaultProvider` to route through a proxy, a bare `--model`
bypasses that proxy; name it (`--model litellm/gpt-4o-mini`) to keep it.

A bare `--model` leaves `client.openRouter` in place. Only the OpenRouter client
reads it, so on a model routed anywhere else it does nothing.

The mapping removes the key rather than setting it to `undefined`. Either would
satisfy the generator; removing it keeps the resolved config free of dangling
fields, which is what `agency config show` and any other consumer sees. The test
asserts the key is absent, so that contract cannot drift unnoticed.

**Model-only changes between text models keep the provider.** For example,
a run using `openai-responses` keeps that provider when
`setModel("gpt-5-mini")` replaces another text model.

Switching to a known decision model, or from a decision model to a known
text model, selects the new model's registry provider. Repeating the current
model keeps its provider. An explicit provider in
`setLlmOptions({ model, provider })` or per-call options takes precedence.
The shared selection rules live in `lib/runtime/llmConfig.ts`; see
[decision models](../llm/decision-models.md).

`baseUrl` merges by provider within each layer. A call with
`baseUrl: { openAiCompat: "http://localhost:8000/v1" }` overrides that
provider's URL and preserves other providers' URLs. The merge creates a
new object, so the call does not change the defaults for subsequent calls.
The same option is available on the TypeScript `agency.llm()` helper.

**Only a bare name is validated.** It is checked against the hosted **text**
models from `_listHostedModels()` — not smoltalk's `getAllModels()`, which also
returns image, embedding and speech models. A prefixed name is never checked,
because `client.providerModules` can register a provider under any name at
startup, so at flag-parse time a custom provider and a typo are the same thing.
The escape for a model missing from the baked catalog is the prefix form; note
that `agency models refresh` prints JSON to stdout and persists nothing, so it
cannot affect a later process's validation.

## All options

Every field is optional, and the schema is `.loose()`, so an unknown key in
`agency.json` loads rather than erroring. The list below follows the
`AgencyConfig` interface and `AgencyConfigSchema` in `lib/config/config.ts`; read
those for the full per-field commentary.

### Basic

| Option | Type | Description |
|--------|------|-------------|
| `verbose` | `boolean` | Enable verbose compilation logging |
| `logLevel` | `"debug" \| "info" \| "warn" \| "error"` | Compiler log level |
| `outDir` | `string` | Output directory for compiled files |
| `distDir` | `string` | Directory of pre-compiled JS. The debugger imports from here instead of compiling on the fly. |
| `allowNonAgencyGenerators` | `boolean` | Let a compile-time splice generator import JavaScript. Off by default, because a generator that reaches an npm package is unchecked. See [`docs/dev/language/splices.md`](../language/splices.md). |
| `platform` | `"node" \| "browser"` | The platform to check the program against (default: `node`). A function that needs a capability the platform lacks is a compile error. See [`docs/dev/language/capabilities.md`](../language/capabilities.md). |
| `instrument` | `boolean` | Emit `debugStep()` instrumentation in compiled output (default: true) |

### Type checking

Type-checker settings live under `typechecker`, not at the top level.

| Option | Type | Description |
|--------|------|-------------|
| `typechecker.enabled` | `boolean` | Run the type checker during compilation and print warnings (default: false) |
| `typechecker.strict` | `boolean` | Type errors are fatal, which implies `enabled` (default: false) |
| `typechecker.strictTypes` | `boolean` | Untyped variables are errors instead of implicit `any` (default: false) |
| `typechecker.undefinedFunctions` | `"silent" \| "warn" \| "error"` | An unresolvable function call (default: `warn`) |
| `typechecker.undefinedVariables` | `"silent" \| "warn" \| "error"` | An unresolvable variable reference (default: `silent`) |
| `typechecker.strictMemberAccess` | `"silent" \| "warn" \| "error"` | A property that exists on only some members of an un-narrowed union (default: `error`) |
| `typechecker.matchExhaustiveness` | `"silent" \| "warn" \| "error"` | A `match` over a closed type that misses a case and has no `_` arm (default: `"error"`). Only statement match sites honor this value. An expression match is hard-checked per site regardless of the setting. |
| `typechecker.definiteReturns` | `"silent" \| "warn" \| "error"` | A function with a non-void return type can reach the end of its body without returning (default: `warn`) |

### LLM and runtime

| Option | Type | Description |
|--------|------|-------------|
| `maxToolCallRounds` | `number` (positive int) | Max LLM-to-tool iterations before halting a tool loop (default: 10). Also `agency run/compile --max-tool-call-rounds <n>`, and at runtime via `setLlmOptions({ maxToolCallRounds })` / the agent's `--max-tool-call-rounds` flag. |
| (runtime only) `maxRepeatedToolCalls` | `number` | Refuse a tool call once the same call has returned the same result this many times in a row (default: 3; `0` disables). `llm(..., { maxRepeatedToolCalls })` and `setLlmOptions({ maxRepeatedToolCalls })`; not an `agency.json` key. See [`docs/dev/agents/tool-loop-guards.md`](../agents/tool-loop-guards.md). |
| (runtime only) `maxToolRejections` | `number` | Remove a tool for the rest of an `llm()` call once it has been rejected this many times in a row (default: 5; `0` never removes one). `llm(..., { maxToolRejections })` and `setLlmOptions({ maxToolRejections })`; not an `agency.json` key. See [`docs/dev/agents/tool-loop-guards.md`](../agents/tool-loop-guards.md). |
| (runtime only) `retryRejectedCalls` | `boolean` | Let the model make a rejected call again in the same `llm()` call: the retry reaches the tool and raises its interrupt again (default: `false`, where an identical retry is refused before it reaches the tool). For a program that may approve a call it rejected earlier. `llm(..., { retryRejectedCalls })` and `setLlmOptions({ retryRejectedCalls })`; not an `agency.json` key. See [`docs/dev/agents/tool-loop-guards.md`](../agents/tool-loop-guards.md). |
| `client.maxToolResultChars` | `number` | Max chars of a single tool result fed back to the model (default: 100000; `0` disables). Also `--max-tool-result-chars <n>`, `llm(..., { maxToolResultChars })`, and `setLlmOptions({ maxToolResultChars })`. A longer result is cut, unless the `llm()` call sets `spillToolResultsOver`. |
| `client.maxToolSchemaChars` | `number` | Warn (statelog `warn` event, `warnType: "toolSchemaSize"`) when one tool's serialized JSON schema exceeds this many characters (default: 2000; `0` disables). Warned once per tool name per run. Schemas ride on every request, so an oversized tool is a standing cost rather than a one-off. |
| `maxCallDepth` | `number` (positive int) | Max logical function-call nesting depth before the runaway-recursion guard throws `CallDepthExceededError` (default: 2048). Catches unbounded recursion, especially the async kind, which grows the promise chain until the process OOMs with no diagnostic. Raise it for programs that legitimately recurse very deeply. Note: recursing through the stdlib higher-order functions (`map`/`filter`/`reduce`/`flatMap`) consumes ~2 depth levels per user level, one for the call and one for the callback dispatch, so HOF-style recursion gets roughly half the budget a `for`-loop equivalent gets. |
| `failurePropagation` | `"off" \| "warn" \| "on"` | How a failure value passed where a Result is not accepted behaves (default: `on`) |
| `checkpoints.maxRestores` | `number` | Max restores of a single checkpoint before `CheckpointError` (default: 100) |
| `spawn.interrupts.preemptivelyCreateCheckpoint` | `boolean` | Save the checkpoint of a question held under `--wait-for-response` to `~/.agency/held/`, so a process that dies while holding can be resumed (default: `false`). See `docs/dev/runtime/spawn.md`. |
| `budget.maxCost` | `number` | Dollars of LLM spend for the run. `< 0` disables, `0` is a real limit. Must be finite. A `--max-cost` flag wins over it. |
| `budget.maxTime` | `string` | Duration string such as `30s`, `5m`, `1h`. `<= 0` disables. |
| `client` | `Partial<SmolConfig>` | Smoltalk client defaults: `logLevel`, `defaultModel`, `defaultProvider`, the `apiKey` and `baseUrl` per-provider maps, `providerModules`, `modelAliases`, `modelsDir`, and a nested `statelog` block |
| `client.openRouter` | `{ provider?: {...} }` | Which companies OpenRouter may send each call to, for every call in the run: `order`, `only`, `ignore`, `allowFallbacks`, `requireParameters`, `dataCollection`, `sort`, `quantizations`, as in smoltalk's `OpenRouterProviderPreferences`. Baked into the smoltalk defaults; a `setLlmOptions` or per-call `openRouter` replaces it whole. Other providers ignore it. |

> **Breaking change (smoltalk 0.6.0):** the flat `client.openAiApiKey` /
> `googleApiKey` / `anthropicApiKey` fields are removed. Nest keys under
> `client.apiKey` instead — `{ "apiKey": { "openAi": "…", "anthropic": "…" } }`
> — and custom provider URLs under `client.baseUrl`. Each key still falls back
> to its conventional env var (`OPENAI_API_KEY`, etc.). See
> `guide/custom-providers` for the hosted providers and `defaultProvider`.

### Logging and tracing

| Option | Type | Description |
|--------|------|-------------|
| `observability` | `boolean` | Activate statelog. When false (the default) the StatelogClient is a complete no-op: no events, no network calls. |
| `log` | object | Statelog configuration: `host`, `projectId`, `apiKey`, `debugMode`, `logFile`, `requestTimeoutMs` (default 1500), `maxValueChars` (default 100000, `0` for no cap), `metadata`, and `code`. See [`docs/dev/hosting/statelog.md`](../hosting/statelog.md) |
| `trace` | `boolean` | Write an execution trace |
| `traceFile` | `string` | Trace file path (default: `<program>.trace`) |
| `traceDir` | `string` | Directory for auto-generated `<timestamp>_<id>.agencytrace` files |
| `viewer` | object | Thresholds for `agency logs view`: `slowMs` (5000), `fastMs` (100), `expensiveUsd` (0.01) |

### Commands

| Option | Type | Description |
|--------|------|-------------|
| `test.parallel` | `number` | Test files to run in parallel (default: 1) |
| `doc.outDir` / `doc.baseUrl` | `string` | Output directory and source-link base URL for `agency doc` |
| `coverage` | object | `outDir`, `threshold`, `perFileThreshold`, `exclude` |
| `pack` | object | `format` (`esm`/`cjs`), `target`, `external` |
| `eval` | object | `runsDir`, `optimizeRunsDir`, `sourceCacheRoot`, `limits.wallClockSec`, `limits.memoryMb`, `limits.maxCostUsd`, and the `optimize` block. See [`docs/dev/evals/eval-tracking.md`](../evals/eval-tracking.md) |

## Example

```json
{
  "verbose": false,
  "outDir": "dist",
  "maxToolCallRounds": 15,
  "typechecker": {
    "enabled": true,
    "strictTypes": true
  },
  "client": {
    "defaultModel": "gpt-4o",
    "logLevel": "error",
    "apiKey": { "openAi": "sk-...", "anthropic": "sk-ant-..." }
  },
  "observability": true,
  "log": {
    "host": "https://agency-lang.com",
    "projectId": "my-project"
  }
}
```
