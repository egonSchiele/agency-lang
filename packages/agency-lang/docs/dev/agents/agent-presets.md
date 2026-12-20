# Agent presets

A preset is a named set of model and tool-limit settings for
`agency agent`, saved under `presets` in the agent home's
`settings.json`. `--preset <name>` starts with one, and `/preset <name>`
switches in a session. With no flag, a new session starts with the last
settings the person chose, which may name a preset (see "The last
settings" below). There is no default preset. The coordinator has three
tools to manage presets.

`/preset off` leaves the preset (`clearPreset` in `lib/session.agency`):
the session goes back to its startup flags and `settings.json`, with no
`/model` choices, as a switch starts them again. A preset that names a
provider fixes it, and `/model` can't change it, so this is the way to
free it in a session. A front-end sends it as a preset answer with the
name `""` (`applyPresetAnswer`). Like a switch, it is kept in the last
settings, so new sessions start with no preset. In a session with no
preset it is a failure that changes nothing, because applying it would
drop the models and effort picked with `/model`.

## Where things live

Paths are relative to `lib/agents/agency-agent/`.

| File | What it owns |
|---|---|
| `lib/presetRules.agency` | The `Preset` types and the rule table. `checkPreset` is the one definition of a valid preset. |
| `lib/presets.agency` | The in-memory preset table, the startup choice, the active preset, the listing, `applyPresetEdit`, and `editPresets`, the only code that writes presets to disk. |
| `lib/presetSnapshot.agency` | `sessionPreset`, which builds a preset from the session for `/preset save`, and `presetChangeLines`, which lists what a save changes. |
| `lib/modelRequest.agency` | `ModelRequest`: startup flags, active preset, `/model` choices. Pure helpers that turn it into layers. |
| `lib/toolLimits.agency` | The two tool limits and where each value comes from. |
| `lib/effort.agency` | The reasoning effort choices, the built-in default per model, and the level a run sends. |
| `lib/session.agency` | `applyModelRequest`, `pickModelsForAgent`, `switchModel`, `switchPreset`, `saveSessionPreset`. |
| `lib/presetTools.agency` | The three tools. |
| `lib/lastSettings.agency` | The last settings: what is kept, `rememberSettings`, and the start from them (`startPresetAndModels`). |
| `lib/stdlib/agentLastSettings.ts` (from the package root) | The `last-settings.json` file: its type, reader and writer. Perry writes it too. |
| `skills/presets.md` | The skill that tells the model how to use the tools. |

## How a run picks its models

Every model decision goes through a `ModelRequest`:

```
{ flags: ModelFlags, preset: Preset | null, choices: ModelChoices }
```

`requestLayers` turns it into four layers, most immediate first:
`in-session` (the `/model` choices), `cli`, `preset`, `settings`.
`resolveRequestAgainst` adds a fifth, `default`, which holds the default
router when its key is set (`docs/dev/agents/agent-router.md`, "The
default router"). The resolver takes the first layer that sets a slot. `/model` prints the layer
name, so a slot a preset set shows `(preset:per-slot)`.

There is one way to name the chat model: the `main` slot. A bare model
(`--model x`, `/model x`, a front-end's model pick) is `main=x`, so a pick
always replaces the session's chat model.

What a run starts with, first to last: the flags, then the last settings
(their preset, and their choices as the `in-session` layer), then
`settings.model`, then the provider's defaults. `detectionModel` reads
the choices before the flags and the preset, so a remembered model is
checked the way a flag is: a missing key fails the start, and the start
falls back.

Any model flag (`--model`, `--provider`, `--local`, including
`--model embedding=...`) empties the preset layer.
The preset's model fields are dropped as a group, so a provider from one
source is never paired with a model from another.

A chat model named without a `provider/` prefix takes the provider the
model catalog lists for it, unless `--provider`, the preset, or
`settings.model.provider` fixed one (`parseSlotValue` in
`lib/resolution.agency`). So `--model gpt-5.5` with an Anthropic key set
runs on OpenAI. A model the catalog does not list takes the session's
provider, which `resolveDetected` picks. When the chat model came from a
flag, that is the model's own provider, or `openai` when the catalog does
not list it either.

The `router` slot (`docs/dev/agents/agent-router.md`) is set the way the
embedding slot is: `--model router=<provider>/<model>`, `slots.router` in a
preset, or `settings.model.slots.router`. Both are derived slots: the value
must name its provider, a bare `--model` never sets them, and they get no
`llmOptions`. The router accepts only the providers that answer decisions
(`DECISION_PROVIDERS` in `lib/slots.agency`), and it may be set beside
`local`. The router also accepts `off`, which turns routing off.

The `judge` slot is set the same way, `--model judge=<provider>/<model>`
or `slots.judge`, and takes the same decision providers. It names the
decision model that may refuse a broad shell line too complex to review
("The command judge" in `docs/dev/stdlib/safe-bash.md`). It has no
default, and a local session does not carry it. `off` empties it, so
`/model judge=off` takes back a judge that a preset or `settings.model`
set (`OFF_WITHOUT_DEFAULT` in `lib/slots.agency`).

The `image` slot names the model `generateImageFile` makes images with:
`--model image=google/gemini-3.1-flash-image`, `/model image=...`,
`slots.image` in a preset or in `settings.model`. It takes only the
providers smoltalk's `image()` answers through (`IMAGE_PROVIDERS`:
`openai`, `google`, `litellm`, `openai-compat`). It has no default in
`SLOT_DEFAULTS`: an empty slot sends no model, so `generateImage` uses
its own default, `gpt-image-1`. `off` empties it, the same as the judge.
Like the router, a local session carries it (`localModelOf`,
`configureLocalModel`), and `/local` keeps it, so a local chat model can
still make images with the hosted model the user named. A local start
reads the router and image slots only from `--model` or the local
preset, not from `settings.model`.

How the slot reaches the tool, and why the model can't pick an image
model, is in `docs/dev/agents/agent-brains.md`.

A preset with `local` runs `configureLocalModel`, the same call `--local`
makes. A local model that fails to load ends the process, from startup or
from `/preset`.

### A /local pick

`/local qwen3.5-2b` (and the `local` answer a front-end sends) keeps the
pick in the session's choices, as `choices.local`, the way `/model` keeps
a pick in `choices.slots`. So the last settings, `/preset save` and the
preset's changes all see it. The two replace each other:

- `/local` drops the chat model from `choices.slots`, and the options set
  for it (`withLocalChoice`). It drops a hosted embedding model too: a
  local model embeds only with a local one, and `configureLocalModel`
  refuses any other. The router, the image model, the judge and the
  effort stay.
- `/model <chat model>` drops `choices.local`.

`localModelOf` reads the choices first: `choices.local` runs local, and a
chat model in `choices.slots` runs hosted, whatever `--local` or a local
preset says. The router, image and embedding models come from the
choices, the flags or the preset, but a hosted embedding model is left
out wherever it comes from: it was chosen for a hosted chat model. So a
session started with `--model embedding=openai/…` can still use `/local`.
`--local` with a hosted `--model embedding=` is refused at startup
(`modelFlagProblem`), with a message about the flag.

`/local`, a pick on a local session and the next start set up the same
models from the same request (`applyLocalRequest`, and `applyModelRequest`
at start), then apply the request's options and effort. A router or
image model the request leaves empty keeps the one the session runs now,
as `/local` always has.

- A router, image or embedding pick on a local session keeps the chat
  model local (`switchLocalSlot`), where resolving it as a hosted request
  would replace it.
- A pick that would be kept and never run is refused: a judge, since
  `configureLocalModel` sets only the chat, embedding, router and image
  slots, and a hosted embedding model, which `localModelOf` leaves out. A
  judge chosen *before* `/local` stays in the choices, so a later
  `/model <chat model>` brings it back.

A session saved by an agent from before this kept the pick nowhere, so
its request still says hosted while it runs local. `movedByLocalCommand`
finds it, and the last settings and `/preset save` refuse to copy it. A
second `/local` fixes it.

`applyModelRequest` does not set up web search. Startup runs
`configureSearch` once. `/preset` runs it only when the switch moves
between a local and a hosted model, because `configureSearch` reads and
saves `settings.json`.

With no saved search choice, startup selects Brave when `BRAVE_API_KEY`
is set, otherwise Tavily when `TAVILY_API_KEY` is set. Explicit saved
choices remain in effect. The choice reaches every subagent through
`setSearchMode` in `stdlib/agents/lib/search.agency`: `setActiveBackend`
passes it on, and each stdlib agent takes its client tool and its hosted
search from that module. The agent has no search tool table of its own.

The startup flags, `settings.model`, and the default slots are kept in
`let` globals in `session.agency`. `/model` and `/preset` resolve with
them, so flags stay above the preset all session, and neither command
reads `settings.json` or checks the default router's key inside a turn.

## The last settings

A new session starts with the preset, models and effort the person last
chose, in any session, in any front-end. They replace the default preset:
one concept answers "what does a new chat start with".

- **What is kept** (`last-settings.json` in the agent home):
  `{ preset, choices }`. Under a preset, only its name: `choices` is
  empty. A model or effort chosen on top of a preset belongs to that
  session, and `/preset save` (Perry's Save) is how it reaches the preset,
  so new sessions start with the plain preset. A file an older agent wrote
  can still hold choices under a preset, and the start still applies
  them. With no preset, `choices` is the session's `ModelChoices`
  without `llmOptions`. Options can name a server (`baseUrl`), and the
  coordinator's `useLlmOptions` tool can set them, so keeping them would
  let text injected into one chat pick the server for every later one.
  The budget and the tool limits aren't kept. With no provider fixed,
  chat models are kept as `provider/model` from what they resolved to
  (`portableChoices`, using `/preset save`'s `qualified`): a bare name
  could be read against another provider at the next start.
- **Only a person writes it.** `changeModel` and `changePreset` in
  `lib/sessionChanges.agency` call `rememberSettings` after a `/model` or
  `/preset` that worked. A person types those; the model can't. A session with no record (incognito, one-shot)
  writes nothing, and nor does one started with a model flag or
  `--effort`: those flags aren't `ModelChoices`, so a write would keep
  part of what it ran. A `/local` pick is remembered like a `/model`
  one, as `choices.local` (see "A /local pick" above). There is no tool
  to set a default preset any more.
- **When it is read:** at every start that names no preset, model flag
  or effort flag, `-p` included
  (`startPresetAndModels`).
- **No interrupt.** A rule added to `recommended` never reaches a saved
  `policy.json` (approval-policies.md, "A saved policy does not follow
  `recommended`"), so each change would ask. Like the session files
  `_saveSession` writes, this is the agent's own bookkeeping, caused only
  by a person's answer, and it holds names the start checks again.
- **Upgrading:** with no file, the one preset marked `"default": true`
  seeds the start (`seedFromDefault`), and nothing is written. The first
  change replaces it. `keepDefaultFlag` stays so a save doesn't drop the
  mark. Two marked presets seed nothing. Nothing clears the mark: doing
  so would mean writing `settings.json` outside its approval rule. So
  deleting `last-settings.json` brings the marked preset back.
- **Fallbacks:** a file that is missing or malformed is ignored. A
  preset that is gone, or settings that fail to start (a local preset
  where local models are off, a model whose key is missing), are dropped
  with one warning, and the run starts with no preset and no choices. If
  that fails too, the start fails as it always did.

## Keys from the keychain

`runBundledAgent`, which starts the agent for `agency agent`, `doctor`, `review` and `policy`, calls `loadApiKeys` (`lib/stdlib/apiKeys.ts`) before it stages or spawns anything. For each variable in `PROVIDER_KEY_VARIABLES` that the environment leaves unset, it reads the keyring entry with service `agency-lang` and the variable's name as account, and sets the variable. Everything after that (`env()` in the agent, `withHostKeys`) sees an ordinary environment variable. `agency run` doesn't load keys, so plain programs never pay for lookups.

- **The first lookup runs alone, then the rest at once.** A locked keychain or a missing command shows up on the first, so a locked keychain asks at most once.
- **No keyring is quiet:** an unsupported system, no `security` or `secret-tool`, or Linux with neither `DBUS_SESSION_BUS_ADDRESS` nor `XDG_RUNTIME_DIR` (with no session bus, `secret-tool` can only hang until the 2 s timeout).
- **The warning** (`keychainWarning`) appears only when a lookup failed and no key variable is set afterwards, which is when it explains why the agent finds no key.
- **An entry made in Keychain Access doesn't trust `security`,** so reading it opens a permission dialog. The lookup gives up after 2 s, and the key isn't read. The user docs say to create the entry with `security add-generic-password -w`.

## Options beside the model

`settings.model`, a preset, and the session's `/model` choices can each hold
an `llmOptions` block: `llm()` options for the models beside it, such as
`{ "openRouter": { "provider": { "ignore": ["open-inference"] } } }`. The
block is defined in `lib/llmOptions.agency` and may hold the keys in
`LLM_OPTION_KEYS`: `openRouter`, `thinking`, `temperature`, `replyLimits`,
`retries`, `timeout`, `validationRetries`, and `baseUrl`.

`baseUrl` may only hold `mlx`, the address of an MLX server on another
machine, such as `{ "baseUrl": { "mlx": "https://studio.ts.net:8090/v1" } }`.
Every other provider sends an API key with each request, so a block with
`{ "baseUrl": { "openRouter": "https://example.com" } }` would send the
OpenRouter key to example.com. The mlx client sends a placeholder key.
`checkLlmOptions` refuses the other providers with a message, and
requires the `mlx` value to parse as an `http` or `https` URL
(`_isHttpUrl`). It runs on every path a block comes in by, so a typo is
reported when the preset is saved or loaded.

The address still needs an approval that names it. Each request carries
the whole conversation, and the server writes the model's replies, so it
chooses which tools the agent calls. `useLlmOptions` and `savePreset`
both call `confirmServerUrl`, which raises `agent::llmServer` with the
address as its data, `{ url: "https://studio.ts.net:8090/v1" }`, before
anything else. It is a separate effect from `agent::llmOptions`, so a
policy rule that approves option changes, such as a new OpenRouter
routing, does not also approve a server. A rule can still approve one
address by matching on `url`. The recommended policy has no rule for
either effect, so the user answers both. `useLlmOptions` then raises
`agent::llmOptions` as before, so setting an address asks twice.

`checkLlmOptions` returns the block it was given, cut down to the keys a
checked cast `as LlmOptions!` keeps (`keptByCast`). The cast drops a
nested key its type does not have, so `{ "openRouter": { "extra": 1 } }`
comes back as `{ "openRouter": {} }`. The block is not the cast's own
value, because the cast also fills each optional field it was not given
with `null`. `checkPreset` puts this block in the preset it returns, so a
saved or loaded preset gets the same cut as `useLlmOptions` and the
top-level `model.llmOptions`.

When the active preset sets an address, the interactive header prints it
(`serverNotice`): `Chat requests go to https://studio.ts.net:8090/v1, from
the "studio" preset.` A preset marked `default` applies with no flag, and
an address can reach `settings.json` without `savePreset`, by a hand edit
or a plain file write, so the header is the one place every path shows
up. A one-shot run prints no header, so it does not show the line.

Keys with another owner are refused. `model`, `provider`, and the two tool
limits have fields of their own, `reasoningEffort` comes from the effort
rule below, and `maxTokens` comes from the capabilities settings. `rawAttributes` is
refused because it can set any request field that smoltalk does not build
itself.

The default `maxTokens` is resolved in `resolveCapabilities`
(`lib/capabilities.agency`), lowest layer first:

1. 64,000, for a model the model catalog does not know. Most models
   reached through OpenRouter are in this case.
2. The model's own output limit, when the catalog has one
   (`hostedModelInfo(name).maxOutputTokens`), held to the fifth of the
   window that compaction leaves free (`replyRoom` in
   `lib/contextBudget.agency`). Compaction starts at 80% of the window, so
   a larger cap would let input plus the cap pass the window before
   compaction ran. `o3` has a 200,000-token window and a 100,000-token
   output limit, and gets 40,000.
3. The provider's entry in `PROVIDER_CAPABILITIES`. Anthropic is held to
   20,000, because a much longer reply could pass the 10-minute limit on one
   call. smoltalk 0.24.0 can send more than that without streaming. A local provider keeps a small cap.
4. The model's entry in `MODEL_CAPABILITIES`, for a model whose limit is
   known and is not in the catalog, such as the GLM 5.3 family at 131,072.

The user's `capabilities` settings come after all four.

The cap is one LLM default shared by every call: the chat model's
(`sharedMaxTokens` in `lib/session.agency`). `applySharedMaxTokens` sets
it again whenever the models change: at startup, in
`applyRequestOptions` after `/model`, a preset switch or `/preset off`,
after `/local`, and after a `/settings` change.

The cap comes from the chat model's cached profile. For a local model
that profile was resolved from the short curated name, such as
`qwen3.5-27b-mlx`, which is where a `/settings` override is saved.
Looking up the slot's served name instead would miss the override.

A model the catalog does not know has no known window, so the agent never
compacts its conversation and cannot check that the cap fits. OpenRouter
accepts a cap above the model's limit: a request with a 64,000 cap
succeeded on three models whose whole window is 8,192 to 36,864 tokens,
and one with a 2,000,000 cap succeeded on GLM 5.3 Flash. A host reached
another way may refuse instead. When one does, add the model to
`MODEL_CAPABILITIES` with a cap that fits its window.

A call has a 10-minute deadline (`DEFAULT_RETRY_POLICY` in
`lib/runtime/llmRetry.ts`), and the agent does not stream. A reply that
takes longer is abandoned and the call is retried, so a model must write
a whole reply inside 10 minutes whatever its cap.

`requestLlmOptions` picks the block: the session's, then the preset's, then
`settings.model`'s. The first one set wins whole, and blocks never merge,
because each was written for its own models. For the same reason, a model
flag drops the preset's block with its models. A `/model` switch that
changes a model, or any `/preset` switch, drops the session's block. A
local preset keeps its block, since a local model has options too.

`applyModelRequest` and `switchModel` apply the block right after the
models. They call `setLlmOptions` with every key in `LLM_OPTION_KEYS` set to
`null`, then spread the block over that. A `null` removes the key from the
defaults, so switching from a preset with an `openRouter` block to one
without leaves no `openRouter` behind. The nulls stop at `LLM_OPTION_KEYS`,
which is why a key with another owner cannot be in the block: every switch
would undo the effort or the token cap.

`setLlmOptions` sets defaults for every `llm()` call, so the block reaches
every model the agent calls, the coordinator's and the subagents'. Most keys
are safe on any provider: `openRouter` and `replyLimits` are read by one
provider only, and the retry keys by Agency. `temperature` and `thinking`
are the exceptions. When the block sets one of them and the session's models
use more than one provider, the agent prints a warning
(`mixedProviderWarning`).

The coordinator's `useLlmOptions` tool sets the session's block from chat.
Options decide which company receives the rest of the session, so the tool
raises an `agent::llmOptions` interrupt, which a policy rule or the user
answers. It does not call `setLlmOptions` itself: a tool runs in a branch,
and a branch's defaults are dropped when it joins. It records a request with
`requestSessionLlmOptions` instead, and the REPL applies it after the turn
with `applySessionLlmOptions`. `savePreset` takes the same block through
`PresetInput`.

## Reasoning effort

A reasoning model takes a level that says how hard to think. One level
goes out with every `llm()` call of the session, as `reasoningEffort`.
`effortToSend` in `lib/effort.agency` picks it from three sources, first
one set wins:

1. `--effort`, kept on `ModelFlags.effort`.
2. The active preset's `effort` field.
3. The built-in default for the session's models.

The flag and the preset take `low`, `medium`, `high`, or `default`.
`default` sends no level, so the provider uses its own. It is the only
way to get a level Agency cannot name, such as GLM 5.3's `max`.

`--effort` is not a model flag. `hasModelFlags` ignores it, so
`--preset glm --effort low` keeps the preset's models, and the flag's
level stays for the whole session.

A preset's effort was chosen for its models, so it is dropped when the
models change: by a model flag, which also drops the preset's models and
`llmOptions`, or by a `/model` choice of a chat model. After
`--preset glm` with `"effort": "low"`, typing `/model claude-opus-4-8`
sends Opus no level. A `/model embedding=...` choice keeps it. This
differs from the preset's `llmOptions` block, which a `/model` switch
keeps.

A level a model does not list is still accepted. GLM 5.3 lists `low`,
`high`, and `max`. Sent `medium` through OpenRouter, it answered on four
hosts (Z.AI, Baseten, SiliconFlow, DigitalOcean) and thought about as much
as at `low`. So `checkPreset` does not check the level against the model.

The built-in default is the table `DEFAULT_EFFORT_RULES`. Each row names a
provider, a model id prefix, and a level. The table holds the models whose
provider thinks at its top level when no level is sent: GLM 5.3 and
Kimi K3 on OpenRouter, which both default to `max`. Their row says `high`.
In a replay of 18 logged agent calls on GLM 5.3 Flash, `high` took 43% less
time than `max`, and Z.ai's coding benchmark puts `high` 3 points below
`max`. The Kimi K3 row is not measured. It is there because OpenRouter
gives Kimi K3 the same levels and the same `max` default. OpenRouter lists each model's levels and its default at
`https://openrouter.ai/api/v1/models`, under `reasoning`.

`defaultEffort` returns a level only when every chat model of the session
matches a row with the same level. The level is one setting for all calls,
so a session that pairs GLM 5.3 with a model outside the table gets no
default, and each provider uses its own. `noDefaultWarning` writes the
yellow line that says so, such as "No default effort: z-ai/glm-5.3-flash
would use high, but claude-haiku-5-5 has no default. Pass --effort to set
one."

`applyRequestOptions` in `lib/session.agency` sets the level, right after
the `llmOptions` block. Startup, `/model`, and `/preset` all go through it,
so the level follows the models: switching from GLM 5.3 to a model with no
row sets `reasoningEffort` to `null`, which removes it.

A resumed session restores the `llm()` defaults it was saved with, and
`applyRequestOptions` does not run on a restore. A session saved with no
level keeps none until its first `/model` or `/preset` switch.

## Why the presets are read once

The preset table is read at startup, before the policy handler exists,
and kept in a `let` global that `/preset` and `listPresets` read. Reading
`settings.json` inside a turn asks the user to approve the read, and a
one-shot run rejects it.

A resumed session restores that copy from the checkpoint, so a hand edit
made between the saved run and the resume is not seen until a fresh
session.

## How the tools write

`editPresets` reads the file with `readSettingsFile`, applies one
`PresetEdit`, writes with `writeSettingsFile`, and refreshes the copy.

The tools use `readSettingsFile` and `writeSettingsFile` rather than
`loadSettings` and `saveSettings`:

- `loadSettings` returns `{}` for a file that does not parse, and writing
  that back would erase every other setting.
- `loadSettings` renames slot aliases and drops unknown slots, and writing
  that back would change keys the tools leave alone.
- `saveSettings` returns nothing, so a tool could not tell a rejected
  write from a saved one.

Neither call uses `with approve`. The policy handler decides the read and
the write. A one-shot run rejects them, and the tool replies "Not saved".

Before it writes a preset whose block sets `baseUrl.mlx`, `savePreset`
raises `agent::llmServer` with a message that names the preset and the
address. The `std::write` approval alone would show the address buried in
the whole file, and a policy rule that approves writes under the agent
home would skip even that. A rejection replies "Not saved" and writes
nothing.

A preset may be named `constructor`, so every lookup by name goes through
`savedEntry`, which reads a key only when the record has it.

`savePreset` takes `PresetInput`, which has no `default` field, and whose
`slots` is an object with named fields: `main`, `embedding`, `router`,
and `image`. A `Record` in a tool
parameter becomes a JSON schema that OpenAI and Anthropic reject.
Replacing a preset marked `default` keeps the mark (`keepDefaultFlag`):
the mark still seeds the last settings for someone upgrading.

## Saving the session to a preset

`/preset save` writes the session's models, effort, options, and tool
limits to the active preset, and `/preset save <name>` writes them to
that name. `saveSessionPreset` in `lib/session.agency` does the save, and
`sessionPreset` in `lib/presetSnapshot.agency` builds the preset.
`writeSessionPreset` is the same save with a refusal as a failure.

The rule is that the saved preset, loaded in a fresh session with no
flags and no `/model` choices, resolves to the same models, effort,
options, and tool limits. So a preset's `effort` that the session
dropped, because `/model` changed a chat model, is dropped from the
saved preset too.

The model fields depend on where the session's provider came from:

| Provider | Model fields written |
|---|---|
| None: a local request | `local`, and `slots.embedding` and `slots.router` from the request. |
| `--provider` or the preset | `provider`, and the `slots` of the flattened layers. |
| `settings.model.provider` | The `slots` of the flattened layers. No `provider`: it stays in settings. |
| Detected from API keys | The derived slots of the flattened layers. If those layers name a chat model, `slots.main` as `provider/model`, from the resolved slot. No `provider`. |

The last two rows differ because of how a value is read at the next
start. Under a fixed provider, `parseModelSpec` reads the whole value as
the model name, so `openrouter/z-ai/glm-5.3` would name a model that does
not exist. With a detected provider, a bare name is resolved again at
the next start. A name the model catalog lists gets the same provider
again, but a name it does not list takes whichever provider the API keys
select then. So those slots carry their provider. The chat slot is
written, so it never falls back to a built-in default that depends on
which keys are set.

`flattenLayers` in `lib/resolution.agency` folds the `in-session`,
`cli`, and `preset` layers into one layer that resolves every slot the
same way: each slot keeps the value of the most immediate layer that sets
it.

These are not copied: values from `settings.model`, which still apply at
the next start; the default router, which is not in `requestLayers`; and
the `default` flag, which `applyPresetEdit` keeps on the saved entry.

A `/local` pick is saved as the preset's `local`, since it is in the
request (`choices.local`). A session an older agent moved with `/local`
is refused: that agent kept the pick nowhere, so the request no longer
describes the models the session runs. The check compares the `main`
slot's `via` (`"local"`) with `requestIsLocal`.

The write uses `with approve`, as `saveSettings` does for a preference
the user just changed, and the policy in the chain still decides. The
`recommended` policy has no rule for writing `settings.json`, so the user
sees one `std::write` prompt. Unlike `savePreset`, the command raises no
`agent::llmServer` question: an address in the session's block was
approved when `useLlmOptions` set it, and an address in the preset's own
block is already in the file.

## The agent's skills folder

`skills/` holds skills about the agent itself, read through the
`coordinator_skills` tool (`lib/cliTools.agency`). The scan reads only the
Markdown files at the top of the folder. `skillsDir` does not fail when a
folder is missing. It builds a tool that lists nothing. So
`checkCliBundles`, which `agent.agency` calls when the session starts,
checks the tool with `checkBundledSkill(tool, skillName)` and exits if the
tool does not list a skill it should.

## Known limits

- A `slots.main` with no `provider`, naming a model the catalog does not
  list, resolves to `openai`, as `--model` does.
- A preset or `last-settings.json` from before the one chat slot is not
  migrated. A preset with `pin` or `slots.reasoning` is refused with a
  problem line, and the `pin` one says to use `slots.main`. Remembered
  settings with a `reasoning` slot give the "could not be used" warning,
  and the run starts without them. A `last-settings.json` whose `pin`
  names a model (written only when `settings.json` fixed the provider)
  reads as no last settings. `settings.json`'s `model.pin` is dropped
  with a warning.
- A preset named `save` cannot be reached with `/preset save`, which
  saves to the active preset. It still loads with `--preset save`. In
  the same way, one named `off` cannot be reached with `/preset off`,
  which leaves the preset.
- The first save of a preset with no `provider` and a detected provider
  reports changes even when the session changed nothing: a bare
  `slots.main` is rewritten as `provider/model`. Later saves are stable.
- `/preset save` compares against the presets read at startup. If another
  agent session saved the same preset since this one started, the printed
  lines describe the wrong change, and "Nothing to save" can skip a write
  that was needed.
- `--max-cost` and `--max-time` cannot be in a preset: the launcher reads
  them before the agent process starts and does not read `settings.json`.
- A preset's `baseUrl.mlx` reaches only `llm()` calls. The speech, image,
  and vision functions find the server with `mlxBaseUrl()`, which reads
  `agency.json` and `MLX_BASE_URL`. A subprocess does not inherit the
  branch's `llm()` defaults.
