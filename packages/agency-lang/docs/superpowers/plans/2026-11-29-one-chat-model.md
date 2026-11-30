# One Chat Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The agent has one chat model, set in one place, so a model pick always takes effect.

**Architecture:** Today a chat has two chat slots (`main` and `reasoning`) and a third way to name them, the "pin" (a bare model that fills both slots, but only where no slot entry exists). Remembered settings rewrite a pin as two slot entries, after which every later pick lands in the pin and changes nothing. This change removes the `reasoning` slot and removes the pin. The chat model is the `main` slot. A bare model (`--model X`, `/model X`, Perry's model answer) is `main=X`. Every brain, the coordinator, oracle and explorer included, runs on the main model.

**Tech Stack:** Agency (`.agency`), TypeScript, vitest; agency-lang's agent at `packages/agency-lang/lib/agents/agency-agent/`, the stdlib brains at `packages/agency-lang/stdlib/agents/`, and Perry at `/Users/adityabhargava/perry`.

**Spec:** No separate spec. The decisions below were made in conversation on 2026-11-29 and are the spec.

## Decisions

- The bug: `/Users/adityabhargava/.agency-agent/last-settings.json` held `{"slots":{"main":"google/gemini-4-neon","reasoning":"google/gemini-4-neon"}}`, written by `portableChoices` from a pin. A later pick sets `choices.pin`, and within one layer a slot entry beats the pin (`resolveSlot`, `flattenLayers`), so the pick does nothing.
- One chat slot, named `main`. `SLOTS` becomes `["main", "embedding", "router", "judge", "image"]`. The `fast`/`slow` aliases go. `SlotKind` becomes `"chat" | "derived"`.
- No pin anywhere: `pin` leaves `ModelFlags`, `ModelChoices`, `Preset`, `PresetInput`, `ModelSettings`, `RawLayer`, `Layer` and `DetectionInputs`. `parseModelFlag("X")` returns `{ slot: "main", model: "X" }`.
- `--fastmodel` and `--slowmodel` are removed. `--model X` and `--model main=X` mean the same.
- Built-in defaults are one model per provider: openai `gpt-5.6-sol`, anthropic `claude-opus-4-8`, google `gemini-3.5-flash`, openrouter `z-ai/glm-5.3` (the user's pick, replacing today's `deepseek/deepseek-r1` main and `z-ai/glm-5.2` reasoning defaults).
- Brains lose `reasoningModel` and `reasoningProvider`. `reasoningChoice` and `reasoningOptions` are deleted. The coordinator's own call, the oracle and the explorer use `settings.model` / `settings.provider` ("" is the ambient main model).
- No backwards compatibility. A preset with `pin` or `slots.reasoning` is invalid through the existing unknown-field and unknown-slot checks; the `pin` refusal says to use `slots.main`. Remembered settings whose slots name a slot outside `SLOTS` (an old `reasoning`) fail a new check in `checkedChoices`, and the run starts without them with the existing "could not be used" warning. The reader ignores an old `"pin": ""`. A file with a non-empty `pin` (only written when `settings.json` fixes the provider) reads as no last settings, as any malformed file does today: rare, and not worth a migration. Saved chats are not migrated.
- Perry's model picker, wire format and Swift UI already show one model and don't change.

## Global Constraints

- Agency failures pass on with `?`, never rebuilt with `failure(reason)`.
- Docstrings stay one line where they are tool descriptions; stdlib reference pages are regenerated with `agency doc`, never hand-edited.
- Run only the narrow tests named in each task, saving output to a file (`> $TMPDIR/<name>.log 2>&1`). Never the full agency suite locally: CI runs it.
- Before each commit: `pnpm run typecheck`, `pnpm run fmt:ts:check` and `pnpm run lint:structure` in `packages/agency-lang`; `pnpm run lint` and the formatter in Perry. No commit leaves the branch broken.
- Commit messages and PR bodies are written to a file and passed with `git commit -F <file>` / `gh pr create --body-file <file>`, never inline.
- `make` after any stdlib change (`pnpm run build` does not compile the stdlib).
- Perry: never change `src/agency/core.agency`.

## Review Focus

1. A session started from remembered settings that name a chat model, then given a bare `/model` pick, runs on the picked model, and the next start reads the file the pick wrote. (The original bug; Task 2 pins it through the file, not just the in-memory choices.)
2. A provider-fixed session (`--provider openrouter` or a preset with `provider`) reads a bare `z-ai/glm-5.3-flash` whole, as a model of that provider, not as provider `z-ai`. (Task 2 pins it.)
3. `--local` still fills the chat slot and leaves `embedding`/`router`/`image` as given, with no `reasoning` key in the resolved slots. (Task 1 pins it.)
4. A preset or `last-settings.json` still holding `pin` or `slots.reasoning` gives a readable refusal or the "could not be used" warning, never a crash. (Task 2 pins it.)
5. `/preset save` on a session with a chosen model writes `slots.main` with its provider when no provider is fixed, and never writes `pin`. (Task 2 pins it.)
6. A Perry chat saved before the bump (its restored choices still hold `pin` and `slots.reasoning`) resumes, and a model pick in it takes. Saved globals restore as plain keys, so a removed global such as `slowModel` is ignored. (Task 4's hand check covers the user's two stuck chats.)

---

### Task 1: One chat slot (remove `reasoning`)

**Files:**
- Modify: `lib/agents/agency-agent/lib/slots.agency` (`SLOTS`, `SLOT_ALIASES`, `SlotKind`, `SLOT_KIND`)
- Modify: `lib/agents/agency-agent/lib/models.agency` (`MODELS`, `ModelPlan`, `resolveDetected`, `planModels`, `priceDefault`, `takesSlashModelNames`, module comment)
- Modify: `lib/agents/agency-agent/lib/args.agency` (drop `fastmodel`, `slowmodel`; `--local` description)
- Modify: `lib/agents/agency-agent/lib/modelRequest.agency` (`flagSlots`, `modelFlagsFromArgs`, `DetectionInputs`, `detectionInputs`)
- Modify: `lib/agents/agency-agent/shared.agency` (delete `slowModel`, `slowProvider`, `getSlowModel`, `getSlowProvider`, `setSlowModel`; `applyResolved`; `currentProvider`; `resolveHostedModels`; `configureLocalModel`)
- Modify: `lib/agents/agency-agent/lib/answer.agency` (`cliSettings`, and the `agencyAgent(...)` call in `answerTurn`)
- Modify: `lib/agents/agency-agent/lib/session.agency` (`chatModels`, `sharedMaxTokens`)
- Modify: `lib/agents/agency-agent/lib/compaction.agency` (`conversationWindow`), `lib/grounding.agency`, `lib/header.agency`, `lib/repl.agency` (prompt text), `lib/presetTools.agency` (docstring)
- Modify: `lib/agents/agency-agent/lib/presetRules.agency` (`PresetSlots`), `lib/presetSnapshot.agency` and `lib/lastSettings.agency` (their `reasoning` lines only; the pin goes in Task 2)
- Modify: `stdlib/agents/brains/settings.agency`, `stdlib/agents/agency.agency`, `stdlib/agents/brains/coordinator.agency`, `stdlib/agents/brains/coordinator/oracle.agency`, `stdlib/agents/brains/coordinator/explorer.agency`
- Modify docs: `docs/site/agent/models.md`, `docs/site/guide/custom-providers.md`, `docs/site/cli/local.md`, `docs/dev/agents/agent-brains.md`, `docs/dev/agents/agent-presets.md`; regenerate `docs/site/stdlib/agents/agency.md` and `docs/site/stdlib/agents/brains/settings.md` with `agency doc`
- Test: `lib/agents/agency-agent/tests/{slots,models,modelRequest,resolution,grounding,presetRules,agentTurn,memoryWiring,quietStartup,routing}.agency` and their `.test.json`
- Test: `tests/agency-js/llm-provider-defaults/` (`agent.agency`, `test.js`; regenerate `fixture.json`): the new `resolveDetected`/`planModels` signatures and the reworded error
- Test: the eleven brain tests in `tests/agency/agents/` (`brainCoordinator`, `brainCoordinatorResearchStep`, `brainCoordinatorRouting`, `brainCoordinatorTools`, `brainLearn`, `brainLearntest`, `brainMinimal`, `brainPrompt`, `brainScripttest`, `brainSimple`, `brainSpawntest`) and `tests/agency-js/{agent-global-instructions,coordinator-learn,learntest-brain}/agent.agency`: drop `reasoningModel`/`reasoningProvider` from the `AgentSettings` they build

**Interfaces:**
- Produces: `MODELS: Record<string, string>` (provider → its default chat model); `ModelPlan` deleted, `planModels` returns the existing `ModelSpec` (`{ model, provider }`, same file); `resolveDetected(model: string, provider: string): Result<string>`; `planModels(model: string, provider: string, detected: string): ModelSpec`; `type SlotKind = "chat" | "derived"`; `AgentSettings` without `reasoningModel`/`reasoningProvider`; `agencyAgent(...)` without those parameters; `type DetectionInputs = { pin: string; main: string }` (Task 2 drops `pin`).

- [ ] **Step 1: Update the slot, model and flag tests to the one-slot shape**

In `tests/slots.agency`, `tests/models.agency`, `tests/modelRequest.agency` and `tests/resolution.agency`, drop every `reasoning`, `slow`, `fast`, `--fastmodel` and `--slowmodel` case, and assert:
```
SLOTS == ["main", "embedding", "router", "judge", "image"]
canonicalSlot("slow") == "slow"            // no alias; isKnownSlot("slow") == false
planModels("", "", "openrouter").model == "z-ai/glm-5.3"
planModels("", "", "openai").provider == "openai-responses"
priceDefault("anthropic", "main", "standard").value.model == "claude-opus-4-8"
priceDefault("anthropic", "reasoning", "standard") is failure   // "Unknown slot 'reasoning'."
modelFlagsFromArgs({ flags: { model: "reasoning=x" } }) is failure   // "Unknown model slot 'reasoning' in --model. ..."
```
Add to `tests/memoryWiring.agency` (or the test that drives `configureLocalModel`) a node `localFillsOneChatSlot` asserting `Object.keys(getResolvedSlots()).includes("reasoning") == false` and `getResolvedSlots()["main"].provider == "mlx"` after `configureLocalModel("mlx:mlx-community/Qwen3-4B-4bit")`.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm run agency test lib/agents/agency-agent/tests/slots.agency > $TMPDIR/slots.log 2>&1` (and the same for `models`, `modelRequest`, `resolution`, `memoryWiring`)
Expected: FAIL on the `SLOTS` list, the OpenRouter default and the `reasoning` key.

- [ ] **Step 3: Make the agent one-slot**

Apply the Interfaces above. `resolveHostedModels` passes `resolveDetected(if inputs.pin != "" then inputs.pin else inputs.main, provider)` until Task 2 drops the pin. `applyResolved` calls `setLlmOptions` for the `chat` kind and nothing for `derived`. `currentProvider()` returns the main slot's provider, or "" with no main slot. `configureLocalModel` applies `{ main, embedding, router, image }`. `conversationWindow`, `grounding` and `chatModels` read `main` only. `sharedMaxTokens` returns `getCapabilities().maxTokens`. The header drops the Reasoning, Fast and Slow Model rows. The `/model` prompt's example becomes `router=openrouter/jev-1.14`. `resolveDetected`'s no-defaults error says `also pass --model.` with no mention of `--fastmodel/--slowmodel`. `presetSnapshot`'s `CHANGE_FIELDS` loses `slots.reasoning`, and its and `portableChoices`' qualified chat slots are `main` alone.

- [ ] **Step 4: Point the brains at the main model**

Delete `reasoningChoice` and `reasoningOptions` from `stdlib/agents/brains/settings.agency` (`make` regenerates `lib/stdlib/stdlibModules.data.ts`; don't edit it). `coordinatorOptions` spreads `modelOptions(settings.model, settings.provider)`, importing `modelOptions` from `std::llm` in place of `reasoningOptions`; the comment above the coordinator's `llm` call says it runs on the main model. Oracle and explorer pass `model: settings.model, provider: settings.provider`. Remove both parameters from `agencyAgent` and the two fields from `AgentSettings` and `cliSettings`. Run `make`.

- [ ] **Step 5: Update the docs**

Remove the reasoning slot, `--fastmodel`/`--slowmodel` and "Reasoning Model" from the hand-written docs listed above; say once in `agent/models.md` that every brain runs on the one chat model. Regenerate the two stdlib pages with `agency doc`.

- [ ] **Step 6: Run the task's tests**

Run each test file listed under **Test** once, output to `$TMPDIR/<name>.log`.
Expected: PASS. Then `grep -rnw "reasoningModel\|reasoningProvider\|slowmodel\|fastmodel\|getSlowModel\|slowModel" lib/agents stdlib/agents tests --include=*.agency --include=*.ts --include=*.js --include=*.json` finds nothing, and `grep -rnw reasoning` in the same places shows only prose about reasoning effort and model catalog tags.

- [ ] **Step 7: Run typecheck, format and lint**

Run: `pnpm run typecheck && pnpm run fmt:ts:check && pnpm run lint:structure`
Expected: all clean.

- [ ] **Step 8: Commit**

Write the message to `$TMPDIR/msg.txt` ("agent: one chat model slot; drop the reasoning slot and --fastmodel/--slowmodel"), then:
```bash
git add -A packages/agency-lang
git commit -F $TMPDIR/msg.txt
```

### Task 2: No pin (a bare model is the main slot)

**Files:**
- Modify: `lib/agents/agency-agent/lib/models.agency` (`parseModelFlag`)
- Modify: `lib/agents/agency-agent/lib/modelRequest.agency` (`ModelFlags`, `ModelChoices`, `noModelFlags`, `noModelChoices`, `modelFlagSlot`, `modelFlagsFromArgs`, `hasModelFlags`, `presetModelSettings`, `choosesAChatModel`, `DetectionInputs`, `detectionInputs`, `rawLayer`, `requestLayers`)
- Modify: `lib/agents/agency-agent/lib/resolution.agency` (`Layer`, `RawLayer`, `pinValue` deleted, `parseLayer`, `resolveSlot`, `flattenLayers`)
- Modify: `lib/agents/agency-agent/lib/settings.agency` (`ModelSettings`)
- Modify: `lib/agents/agency-agent/lib/presetRules.agency` (`PresetInput`, `Preset`, `PRESET_FIELD_KINDS`, `REPLACED_BY_LOCAL`)
- Modify: `lib/agents/agency-agent/lib/presetSnapshot.agency` (`CHANGE_FIELDS`, `ModelFields`, `namesAChatModel`, `detectedProviderFields`, `modelFields`, `sessionPreset`)
- Modify: `lib/agents/agency-agent/lib/lastSettings.agency` (`lastSettingsOf`, `portableChoices`, `checkedChoices`, `startWith`, `seedFromDefault` result)
- Modify: `lib/stdlib/agentLastSettings.ts` (`LastChoices`, `choicesIn`) and its test `lib/stdlib/agentLastSettings.test.ts`
- Modify: `lib/agents/agency-agent/lib/presetTools.agency` (the `savePreset` docstring: no `pin`; the chat model is `slots.main`)
- Modify: `lib/agents/agency-agent/lib/session.agency` (`trySwitchModel`)
- Modify: `lib/agents/agency-agent/shared.agency` (`resolveRequestAgainst`'s default layer, `resolveHostedModels`)
- Modify docs: `docs/site/agent/models.md`, `docs/dev/agents/agent-presets.md` (preset fields: no `pin`; the chat model is `slots.main`)
- Test: `lib/agents/agency-agent/tests/{lastSettings,presetSession,presetSnapshot,presetRules,presets,presetTools,settings,modelRequest,resolution}.agency` and their `.test.json`

**Interfaces:**
- Consumes: Task 1's `resolveDetected(model, provider)`.
- Produces: `type LastChoices = { slots: Record<string, string>; effort?: string }` (TS); `checkedChoices(last: LastSettings): Result<ModelChoices>`; `type ModelChoices = { slots: Record<string, string>; llmOptions?: LlmOptions; effort?: EffortChoice }`; `type ModelFlags = { slots: Record<string, string>; provider: string; local: string | null; effort: EffortChoice | null }`; `type RawLayer = { name: string; slots: Record<string, string> }`; `type Layer = { name: string; perSlot: Record<string, SlotValue> }`; `DetectionInputs` deleted, `detectionInputs` replaced by `detectionModel(request: ModelRequest): string` (the first chat model the choices, flags or preset name); `parseModelFlag(value: string): { slot: string; model: string }` with `slot` never "".

- [ ] **Step 1: Write the regression test for the bug**

In `tests/presetSession.agency`, add:
```
// A run started from remembered settings that name the chat model, then
// a bare pick: the pick takes. (The pin used to lose to the slot entry.)
node pickAfterRememberedStartTakes(): string {
  setEnv("ANTHROPIC_API_KEY", "test-key") with approve
  setEnv("GEMINI_API_KEY", "test-key") with approve
  setStartupModelFlags(noModelFlags(), {})
  setModelChoices({ slots: { main: "google/gemini-4-neon" } })
  applyModelRequest(currentModelRequest(modelChoices()), {})
  const picked = applyModelSpec("anthropic/claude-opus-4-8")
  if (picked is failure(reason)) {
    return "failed: ${reason}"
  }
  const main = getResolvedSlots()["main"]
  return "${main.provider}/${main.model}|${JSON.stringify(modelChoices().slots)}"
}
```
Expected output: `"anthropic/claude-opus-4-8|{\"main\":\"anthropic/claude-opus-4-8\"}"`.

Add `fixedProviderReadsSlashModelWhole`: `setEnv("OPENROUTER_API_KEY", "test-key") with approve`, `setStartupModelFlags({ ...noModelFlags(), provider: "openrouter" }, {})`, `setModelChoices(noModelChoices())`, `applyModelRequest(currentModelRequest(modelChoices()), {})`, then `applyModelSpec("z-ai/glm-5.3-flash")`; expected `"openrouter/z-ai/glm-5.3-flash"` from `"${main.provider}/${main.model}"`.

In `tests/lastSettings.agency`, add `pickIsRememberedThroughTheFile`, guarded like `changeAfterLocalIsNotRemembered` (`usingDefaultAgentHome()` → `"not sandboxed"`, a current record set): start with `{ slots: { main: "google/gemini-4-neon" } }` choices applied, `applyModelSpec("anthropic/claude-opus-4-8")`, `rememberSettings("", modelChoices())`, then `startWith(readLastSettings(), { preset: "", flags: noModelFlags(), saveSearchChoice: false, settings: {} })`. Expected: `"anthropic/claude-opus-4-8"` from `"${main.provider}/${main.model}"` of `getResolvedSlots()["main"]` after the start.

- [ ] **Step 2: Update the existing tests to the pin-free shape**

- `tests/lastSettings.agency` `portableChoicesKeepTheProvider`: input `{ slots: { main: "claude-future-9", embedding: "openai/text-embedding-3-small" } }`; expected detected `{"slots":{"embedding":"openai/text-embedding-3-small","main":"anthropic/claude-future-9"}}`, fixed unchanged, effort-only `{"slots":{},"effort":"low"}`.
- `tests/lastSettings.agency`: add `oldRememberedReasoningIsDropped`: `startWith({ preset: "", choices: { slots: { main: "claude-opus-4-8", reasoning: "claude-opus-4-8" } } }, ...)` succeeds with exactly the warning `Your last settings could not be used: they name the model slot reasoning, which no longer exists. Starting without them.`
- `lib/stdlib/agentLastSettings.test.ts`: the fixture drops `pin` and `slots.reasoning`; a file with `"pin": ""` reads to choices without `pin`; a file with `"pin": "x"` reads as null.
- `tests/settings.agency`: `sanitizeModelSettings({ pin: "x" })` returns `{}` and warns.
- `tests/presetRules.agency`: a preset `{ pin: "x" }` reports `has an unknown field 'pin': name the model in slots.main instead`; `{ slots: { reasoning: "x" } }` reports `has an unknown slot 'reasoning'`.
- `tests/presetSession.agency`: delete `mixedProvidersShareTheLowerCap`; two chat models can no longer differ.
- `tests/presetSnapshot.agency`: `sessionPreset` of a session that chose `claude-opus-4-8` with no provider fixed is `{ slots: { main: "anthropic/claude-opus-4-8" } }`, with no `pin` key; `presetChangeLines` never prints `pin`.
- Every other listed test: replace `pin: "X"` in choices, flags and presets with `slots: { main: "X" }`, and drop `pin: ""`.

- [ ] **Step 3: Run them to see them fail**

Run: `pnpm run agency test lib/agents/agency-agent/tests/presetSession.agency > $TMPDIR/presetSession.log 2>&1` and the same for `lastSettings`, `presetRules`, `presetSnapshot`.
Expected: FAIL; `pickAfterRememberedStartTakes` returns the gemini model.

- [ ] **Step 4: Remove the pin**

Apply the Interfaces above. `trySwitchModel` always writes `next.slots[parsed.slot]`. `resolveSlot` reads `perSlot` only. `flattenLayers` keeps the first value per slot, most immediate layer first. `lastSettingsOf` keeps `{ slots, effort? }`. `choicesIn` (TS) no longer requires `pin`, ignores `"pin": ""`, and returns null for a non-empty `pin`. `checkedChoices` fails with `they name the model slot <slot>, which no longer exists` for a slot key outside `SLOTS`; `startWith` sends that failure to `startWithout` with the same `Your last settings could not be used: …. Starting without them.` warning it gives a failed model start (not `?`, which would fail the whole start). `fieldProblems` adds `: name the model in slots.main instead` to the unknown-field line for `pin`. `portableChoices` qualifies `main` (from `resolved["main"]`) when no provider is fixed and `choices.slots.main` is set. `detectedProviderFields` does the same for a preset. `REPLACED_BY_LOCAL` becomes `["provider"]`: `local` with `slots.main` is already refused by the chat-slot check beside it. `resolveHostedModels` passes `detectionModel(request)` to `resolveDetected`. `sanitizeModelSettings` drops a `settings.json` `model.pin` with the same kind of warning it gives an unknown slot, saying to use `slots.main`, so a leftover pin is never ignored silently.

- [ ] **Step 5: Update the docs**

Preset examples and field lists in `docs/site/agent/models.md` and `docs/dev/agents/agent-presets.md` use `slots.main`; no `pin`.

- [ ] **Step 6: Run the task's tests**

Run each test file listed under **Test** once, output to `$TMPDIR/<name>.log`.
Expected: PASS. `grep -rnw "pin" lib/agents/agency-agent --include=*.agency` shows no model pin.

- [ ] **Step 7: Run typecheck, format and lint**

Run: `pnpm run typecheck && pnpm run fmt:ts:check && pnpm run lint:structure`
Expected: all clean.

- [ ] **Step 8: Commit and open the agency-lang PR**

Write the message to `$TMPDIR/msg.txt` ("agent: no model pin; a bare model is the main slot"), then:
```bash
git add -A packages/agency-lang
git commit -F $TMPDIR/msg.txt
git push -u origin one-chat-model
```
Open the PR with `gh pr create --body-file`. The body states the bug, the two removals, the new OpenRouter default (`z-ai/glm-5.3`), and that old presets and remembered settings holding `pin` or `reasoning` are refused: a preset with `pin` shows a problem line in the terminal agent until it is edited to `slots.main`. The release is the user's step.

### Task 3: Perry on the release

Blocked until the agency-lang release with Tasks 1–2 is out. Work in a Perry worktree, `.worktrees/one-chat-model`.

**Files:**
- Modify: `/Users/adityabhargava/perry/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` (agency-lang version)
- Modify: `/Users/adityabhargava/perry/src/agency/turn.agency` (drop `reasoningModel`, `reasoningProvider` from the settings it builds)
- Modify: `/Users/adityabhargava/perry/src/agency/sessionPause.agency` (comment: slots are main and router), `src/agency/sessionAnswers.agency` (example spec `router=openrouter/jev-1.14`)
- Modify: `/Users/adityabhargava/perry/src/engine/presets.ts` (`presetModel` reads `slots.main` only), `src/engine/settingsChoices.ts` (`presetChoice` model from `presetModel` alone), `src/engine/newChats.ts` (`agentShape` writes `{ provider, slots: { main: model } }` with a fixed provider, else `{ slots: { main: "<provider>/<model>" } }`; `choosesAChatModel` without `pin`; `{ slots: {} }` choices)
- Modify docs: `/Users/adityabhargava/perry/docs/dev/engine.md`, `docs/dev/session-core.md`
- Test: `src/engine/newChats.test.ts`, `src/engine/settingsChoices.test.ts`, `src/engine/realProgram.test.ts`, `src/engine/engine.test.ts`; stale examples only in `src/engine/slashCommands.test.ts` and `src/engine/settingsChange.test.ts`

**Interfaces:**
- Consumes: agency-lang's `ModelChoices` and `Preset` without `pin`; `AgentSettings` without the reasoning fields.

- [ ] **Step 1: Write the Perry regression test**

In `src/engine/realProgram.test.ts`, add `a model pick takes in a chat started from remembered settings`: write `last-settings.json` in the test home as `{"preset":"","choices":{"slots":{"main":"google/gemini-4-neon"}}}`, start a chat, send the settings change `{ provider: "anthropic", model: "claude-opus-4-8" }`, and expect the next pause's `models.main` to be `{ model: "claude-opus-4-8", provider: "anthropic" }`.

- [ ] **Step 2: Update the engine tests**

`newChats.test.ts`: a saved new-chat choice writes `slots.main` and never `pin` or `reasoning`; the two tests named for "provider and pin" become "provider and main". `settingsChoices.test.ts`: a preset `{ slots: { main: "anthropic/claude-opus-4-8" } }` lists model `claude-opus-4-8`, provider `anthropic`. Then sweep every Perry test: each preset or choice with `pin: "X"` becomes `slots: { main: "X" }`, and `fast`/`reasoning` slots are dropped (`realProgram.test.ts:152`, `engine.test.ts:1678`, `settingsChoices.test.ts`, `newChats.test.ts`). In `slashCommands.test.ts` and `settingsChange.test.ts`, change the `reasoning=` example text to `router=`. Afterwards `grep -rnw "pin\|reasoning" src --include=*.ts` finds no model pin or reasoning slot.

- [ ] **Step 3: Bump agency-lang and make the changes**

Bump to the release, `pnpm install`, then apply the file changes above. The compiled `turn` and `sessionAnswers` change, so chats stopped at an approval when this lands end; `core.agency`'s fingerprint test must still pass unchanged.

- [ ] **Step 4: Run the task's tests**

Run: `pnpm vitest run src/engine/newChats.test.ts src/engine/realProgram.test.ts src/engine/settingsChoices.test.ts src/engine/engine.test.ts src/engine/slashCommands.test.ts src/engine/settingsChange.test.ts > $TMPDIR/perry.log 2>&1`, plus the core fingerprint test.
Expected: PASS.

- [ ] **Step 5: Commit and open the Perry PR**

Write the message to `$TMPDIR/msg.txt` ("One chat model: agency-lang <version>, no reasoning slot or pin"), then:
```bash
git add -A
git commit -F $TMPDIR/msg.txt
git push -u origin one-chat-model
```
Open the PR with `gh pr create --body-file`; link the agency-lang PR.

### Task 4: The user's own files

Ask the user before touching anything in `~/.agency-agent`.

- [ ] **Step 1:** In `/Users/adityabhargava/.agency-agent/settings.json`, the `glm` preset's `"pin": "z-ai/glm-5.3-flash"` becomes `"slots": { "main": "z-ai/glm-5.3-flash" }`.
- [ ] **Step 2:** `/Users/adityabhargava/.agency-agent/last-settings.json` becomes `{"preset":"","choices":{"slots":{"main":"google/gemini-4-neon"}}}`.
- [ ] **Step 3:** Hand check in the built Perry app: a new chat starts on Gemini Neon; picking Claude Opus in Chat Settings changes the chat's model; a second new chat starts on Claude Opus; and one of the chats saved before the bump ("Agency agent introduction") opens, and a model pick in it takes.
