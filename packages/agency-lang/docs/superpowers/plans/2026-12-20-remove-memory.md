# Remove the memory feature and the agent's embedding slot

**Goal:** delete `std::memory`, everything in the runtime, compiler, and agent that exists only to support it, and the agent's `embedding` model slot. This is a clean breaking change with no backwards compatibility. The TypeScript helpers, `std::embedding`, and local embedding serving all stay.

One PR based on main, built in a worktree at `packages/agency-lang/worktrees/remove-memory`. This plan gets copied into `docs/superpowers/plans/` in that worktree as the first commit.

## Steps

Each step is one commit, in this order so the build passes after each.

1. **Agent stops using memory.** Remove the `memory` capability field and its `/settings` row, the enable plan and pause-on-provider-change code in `session.agency` and `shared.agency`, `disableMemory` at startup, `memoryTools()` in the toolkits, the `setMemoryId` calls and `memory: true` in the coordinator brains, and the `memoryWiring` test. *Effort: medium. Impact: the agent no longer imports `std::memory`.*
2. **Delete the embedding slot.** Remove `embedding` from `SLOTS`, the `--model embedding=...` parsing and its `--local` rules, the embedding argument to `configureLocalModel`, the preset field `slots.embedding`, and the key-status checks. *Effort: medium. This is the step with the most scattered edits.*
3. **Delete the memory module.** Remove `lib/runtime/memory/`, `lib/stdlib/memory.ts`, `stdlib/memory.agency`, `lib/templates/prompts/memory/`, and the five memory test folders. *Effort: small. About 5,900 lines.*
4. **Unhook the runtime.** Remove recall injection from `prompt.ts`, `runPostTurnMemory` from `promptRequest.ts`, the manager cache from `state/context.ts`, the frame stack and `memoryId` from `stateStack.ts`, the save-on-exit loop in `node.ts`, and `agency.memory.*`. *Effort: medium.*
5. **Unhook the compiler, config, policy, and statelog.** Remove the `memory` block from `config.ts` and its emission in `typescriptBuilder.ts`, the `memory` option on `llm()`, the `Memory` effect set, the `std::memory::*` policy entries, the four `memory*` span types and client methods, and the two places the logs viewer reads them. *Effort: small.*
6. **Docs.** Delete the guide page, the agent page, and the generated stdlib page. Remove the memory section from `ts-helpers.md`, the sidebar entries, and mentions in the `llm` guides, `agency-config-file.md`, `agent/models.md`, and the dev docs. Add a changelog entry. *Effort: small.*
7. **Verify.** `make`, `pnpm test:run`, `pnpm run lint:structure`, `pnpm run fmt:ts`, `make -j siblings`, a handful of relevant agency tests (fork, agents, guards), and a smoke run of the built `agency agent`.

## Decisions

- **One PR, not two.** Nearly all of it is deletion on one topic, and the commits above let you review it in pieces.
- **No tolerance for old data.** An `agency.json` with a `memory` block, a preset with `slots.embedding`, or a policy naming `std::memory::*` gets whatever the normal unknown-key behaviour is. Old checkpoints and old log files with memory events are not specially handled either.
- **Keep the fork inheritance of `std::llm` defaults.** `inheritMemoryFrom` in `stateStack.ts` copies both memory state and the `setLlmOptions` defaults into a fork branch. The second half stays, renamed to `inheritLlmDefaultsFrom`.
- **Keep every TypeScript helper except `agency.memory`,** including the ten with no caller outside tests.
- **Keep `DEFAULT_EMBEDDING_MODEL`,** which the LLM clients use. `MEMORY_COMPACTION_DEFAULT_THRESHOLD` goes.

## Risks

- **Perry breaks on upgrade.** `explainBrain.agency` and `leadBrain.agency` import `setMemoryId`, and a Swift test fixture lists the memory effects. This PR does not touch Perry; it needs a follow-up there before it takes the new version.
- **The embedding slot is woven into model switching.** Removing it touches presets, `--local`, and `/model`. I expect agent tests to need updates beyond the obvious ones.
- **Memory state in `stateStack.other`.** Tests for forks, guards, and resume mention memory; some may assert on the serialized shape and need fixture rebuilds (`make fixtures`).
- **I have not checked every eval and test fixture that mentions memory,** such as `tests/agency/agents/toolkits.agency` and `brainCoordinator`. Some will need edits.

## Files, largest diff first

- `lib/runtime/memory/**`, `lib/stdlib/memory.ts`, `stdlib/memory.agency` (deleted)
- `tests/agency/memory*`, `tests/agency-js/memory-fork-*` (deleted)
- `docs/site/guide/memory.md`, `docs/site/agent/memory.md`, `docs/site/stdlib/memory.md` (deleted)
- `lib/agents/agency-agent/shared.agency`, `lib/session.agency`, `lib/capabilities.agency`, `lib/modelRequest.agency`, `lib/slots.agency`, and their tests
- `lib/runtime/state/context.ts`, `lib/runtime/state/stateStack.ts`
- `lib/statelogClient.ts`, `lib/statelog/spans.ts`
- `lib/runtime/agency.ts`, `prompt.ts`, `promptRequest.ts`, `runBatch.ts`, `node.ts`
- `lib/config/config.ts`, `lib/backends/typescriptBuilder.ts`, `lib/typeChecker/builtins.ts`
- `stdlib/agents/lib/toolkits.agency`, `stdlib/agents/brains/**`, `stdlib/effectSets.agency`
- `lib/runtime/builtinPolicies.ts`, `effectSets.data.ts`, `lib/serve/agent/answeringPolicy.ts`
- `docs/site/guide/ts-helpers.md`, other docs, `CHANGELOG.md`, `CLAUDE.md` index if a dev doc goes
