# Five small fixes in one pull request

Goal: fix #1160, #1339, #824, #708, and #1400 in one pull request, with one commit per issue. The fixes share no code. They ship together to save CI runs.

I checked each issue against main at `e99be0c47` (v0.61.2). Four are still open as written. Half of #708 is already fixed. All paths below are relative to `packages/agency-lang`.

## #1160: tag the image models that edit or redraw

- **Fix:** In `CURATED_LOCAL_MODELS`, give `flux2-klein-4b` the tags `["edits"]`. Give `z-image-turbo`, `chroma1-hd`, and `qwen-image-2512` the tags `["redraws"]`. The TAGS column of `agency local list` then shows them.
- **No JSON change:** `data/model-catalog.json` has no image models in it, so there is nothing to tag there. Adding them is a separate choice, listed at the end.
- **Files:** `lib/stdlib/modelCatalog.ts` (the tags, and the comments on `ModelTag` and `ModelInfo.tags`, which say only chat models have tags), `lib/stdlib/localModels.test.ts`, `lib/cli/diffusersImageServer.test.ts`, and the `tags` paragraph in `docs/site/cli/local.md`.
- **Test 1:** The catalog shape test requires empty tags on every model that is not a chat model. Change it to allow `edits` and `redraws` on image models only.
- **Test 2:** In `diffusersImageServer.test.ts`, a four-row table names each catalog image model's family, such as `"z-image-turbo": "ZImagePipeline"`. The test reads `FAMILIES` through the existing `rules()` helper. It expects `edits` for a family with a `reference` pipeline and `redraws` for one with an `img2img` pipeline. It also expects the table to name every image model in the catalog, so a new model cannot be missed.
- **Risk:** Low. SDXL models outside the catalog still report nothing. The issue lists that as optional, and this plan leaves it out.

## #1339: `call.inToolCall` in a subprocess

- **Fix:** Add `inToolCall?: boolean` to `SubprocessIdentity`, next to `underPolicy`. Both `RunInstruction` and `ResumeInstruction` include that type, so the value also survives a pause in the child. The issue names only `RunInstruction`, which would lose it on resume.
- **How it travels:** `invokeSubprocess` sends true when its run has a `toolInvocationStack`, or when its own parent sent true. The bootstrap stores it in `SubprocessRunInfo`. `RuntimeContext` copies it to `parentInToolCall`, the way it copies `depth` to `subprocessDepth`. The generated record becomes `__run.toolInvocationStack !== undefined || __run.ctx.parentInToolCall`. The child never gets a `toolInvocationStack`.
- **Why a context field:** A helper function would need a new import in all 92 generated fixtures. This way only `decorators.mjs` changes.
- **Files:** `lib/runtime/subprocessRunInfo.ts`, `lib/runtime/ipc.ts`, `lib/runtime/subprocess-bootstrap.ts`, `lib/runtime/state/context.ts`, `lib/backends/typescriptBuilder.ts`, `lib/backends/decoratorCallField.test.ts`, `tests/typescriptGenerator/decorators.mjs` (from `make fixtures`).
- **Docs:** `docs/site/guide/decorators.md` and `docs/dev/language/decorators.md` (only the subprocess half of each statement; MCP and `serve` still report false, which is #1340), and the message shapes in `docs/dev/runtime/subprocess-ipc.md`.
- **Test:** One new agency-js test, `tests/agency-js/subprocess-decorator-tool-call`, with a scripted model. A tool calls `runFunction` on an exported function that calls a decorated function, pauses on an interrupt, and calls the decorated function again. Both calls must see `true`, which covers the run and the resume. The same `runFunction` call made outside a tool must see `false`.
- **Risk:** Low. A subprocess started by a subprocess gets the value from the "own parent sent true" half of the expression, and this test does not cover that.

## #824: say when a served run paused

- **Fix:** Add `interrupted?: true` to `RouteResult`, and set it in `interruptResult()`. The node and resume routes both use that function, and `withUsage` keeps the field. The function route never pauses, so it never sets it.
- **Files:** `lib/serve/http/adapter.ts`, `lib/serve/http/adapter.test.ts`, and "The wire contract" in `docs/dev/hosting/hosted-agent-execution.md`.
- **HTTP responses do not change:** the standalone server sends only `status` and `body`. The field is for a host that calls the handler in process, as `usage` and `traceId` are.
- **Test:** In `adapter.test.ts`, use the real `hasInterrupts`. A paused node and a paused resume have `interrupted: true`. A node that returns `{ interrupts: [...], state: "..." }` as an ordinary value does not have the field.
- **Risk:** The field meets the issue's acceptance list, but an agent can still forge it one way. `hasInterrupts` accepts any non-empty array whose items have `type: "interrupt"`. A node that returns such a bare array is already reported as paused today, and it would get the field too. Closing that means the runtime must report the pause separately from the node's value, which is not a small change. The code comment and the PR will say so.

## #708: indent pipe chains in match arms

- **Already fixed:** #712 stopped `agency fmt` from collapsing block arms. An arm written as a block now stays a block, including one that holds a single `raise` or `if`. I ran the built CLI on both and the output was correct. The `[first] =>` arm after an expression arm, also mentioned in the issue, formats correctly too.
- **Still broken:** the `|>` lines of a long chain print at the same column as the arm patterns.
- **Fix:** In the `|>` branch of `lib/backends/agencyGenerator.ts`, print each `|>` line one level deeper. `flattenPipeChain` must also format every segment after the first at that deeper level, so a multi-line argument lines up with its own `|>`. This is about five lines.
- **Scope:** This indents every wrapped chain, including `const chopped = validated("greeting")` followed by `|>` lines. Indenting only the chains in match arms would need the printer to know it is inside an arm.
- **Files:** `lib/backends/agencyGenerator.ts`, `lib/backends/agencyGenerator.matchBlock.test.ts`, and `tests/formatter/roundtrip.agency`, which holds one chain in the old style.
- **Test:** Format the issue's `"git" =>` example with one multi-line argument in the chain. Check the exact text, and check that formatting it again changes nothing.
- **Risk:** Users' files with wrapped chains change the next time they run `agency fmt`. Only spaces change, and the parser already accepts the deeper form.

## #1400: explain `try llm(...)` with a declared `Result<T>`

- **Fix:** Add one diagnostic, `tryLlmReturnsText` (AG2026). `emitAssignabilityError` reports it in place of AG2001 when the value is `try llm(...)` and the expected type is a `Result`. Aliases such as `type Outcome = Result<Count>` resolve first, as `reportFailureDataError` already does.
- **Message:** "`try llm(...)` always returns text, so it does not fit '{expected}'. Put the `llm()` call in a function that returns '{success}', and use `try` on that function."
- **Files:** `lib/typeChecker/diagnostics.ts`, `lib/typeChecker/utils.ts`, `lib/typeChecker/diagnosticExplanations.ts` (with the issue's `count()` example), `lib/typeChecker/tryExpressionSynth.test.ts`, and `docs/site/diagnostics/` (from `make diagnostics-docs`).
- **Test 1:** An assignment and a `return` that expect `Result<Count>` each report AG2026 once and do not report AG2001.
- **Test 2:** These report nothing: `Result<string>` with `try llm(...)`, and the workaround in the message, `const result: Result<Count> = try count()`. I ran the workaround through the type checker and it passes.
- **Not covered:** Assigning to an existing variable (`result = try llm(...)`) goes through a different check and keeps its AG2005 message. Function arguments also keep their own message.
- **Risk:** Low. A file that hides this error with `@tc-ignore AG2001` must name AG2026 instead.

## Building and checking

Commit in this order: #1160, #824, #1400, #708, #1339. The last one has the most parts, so it is the easiest to drop if it runs into trouble.

1. Run `make` once after the code changes, then `make fixtures` and `make diagnostics-docs`.
2. Run the unit test files named above, the new agency-js test, and the existing `tests/agency-js/decorator-tool-call`. Save the output to a file. CI runs the full suite.
3. Run `pnpm run typecheck`, `pnpm run lint:structure`, and prettier on the changed `.ts` files.

The PR closes all five issues. None of them needs to come out of this batch.

## For the owner to decide

1. **#708:** Should every wrapped `|>` chain be indented, or only the ones in match arms? This plan indents all of them. The current style for ordinary statements is written into `tests/formatter/roundtrip.agency`, so it may have been chosen on purpose.
2. **#1160:** Should the image models be added to `data/model-catalog.json`? None of them are there today, and neither are the vision and ControlNet models or ten of the MLX models. This plan does not add them.
