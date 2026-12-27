# Review: keep `agency.json` in an untrusted folder from loading JavaScript (#968)

The two paths the plan names are real, and the fix for path 1 closes it. The plan is not ready to build, for two reasons. The fix for path 2 leaves a way for `agency.json` to load JavaScript with no approval from the person. There is also a third path, `--coverage`, which the plan does not mention.

I ran everything below with the built CLI in the main checkout (v0.61.2) in scratch folders. Each planted file only writes a marker. "Loaded" means the marker appeared.

## Must fix

### 1. Refusing splices does not close path 2, because the ordinary compile still writes files that other tests run

The plan keeps the ordinary compile for `expectedCompileError` and says that with splices refused it "only parses, checks, and writes files". Writing the files is the problem. The ordinary compile puts `client.providerModules` into every `.js` it writes, including the `.js` of each imported file. `runExpectedCompileError` deletes only the entry's `.js` (`lib/cli/test.ts:886` and `:893`), so the imported files stay on disk. Another test's cases then run them, because `runSingleTest` passes `preferCompiled: true`.

I reproduced it with these files:

- `agency.json`: `{"client":{"providerModules":["./evil-provider.mjs"]},"test":{"parallel":2}}`
- `helper.agency`: a node that sleeps for 300ms and returns `"ok"`.
- `helper.test.json`: four ordinary cases on `helper.agency`.
- `entry.agency`: imports `helper.agency` and compiles without errors.
- `entry.test.json`: `{"expectedCompileError":"AG9999"}`

`agency test run --agency-only --reject '*' --refuse-splices .` loaded the provider module, and `helper.js` afterwards contained its path. The `--refuse-splices` flag is exactly what the plan's fix passes to the child compile, so this run shows the behavior after the fix.

- `helper.test.json` compiles `helper.agency` safely and starts its cases.
- The other worker's ordinary compile then replaces `helper.js` between two cases.
- With `-p 1` the provider did not load. That does not help the person, because the untrusted `agency.json` can turn parallel runs on itself (`config.test?.parallel`, `scripts/agency.ts:1843`).

The plan should say: under `--agency-only`, `expectedCompileError` compiles with `compileSandboxed` and compares its `errors` with the expected text. `compileSandboxed` takes nothing from `agency.json`, refuses splices, and writes nothing beside the sources. It closes the splice route and this one together, and `--refuse-splices` is not needed.

The plan rejects a sandbox compile because some error messages would change. I don't think that is a good enough reason. Under `--agency-only`, the sandbox compile is the one that decides whether every other test file compiles, so a test that expects a compile error should be judged by the same one. Its errors still carry their codes: I saw `AG2001` and `AG4007` in its output. No script or workflow in the repo runs these fixtures with the flag. Two details follow from the change:

- A splice is refused with "contains a compile-time splice, which sandboxed compilation refuses", not `AG8016`. The plan's new fixture and its first risk need that text.
- The compile then runs in the test runner's process with no timeout. `runTestFile` already calls `compileAgencyOnly` that way.

### 2. `agency test run --agency-only --coverage` is a third path, and it loads JavaScript into the CLI's own process

After the tests finish, the command calls `generateReport` (`scripts/agency.ts:1873-1875`). For each `.agency` file in the targets, `getSourceMap` runs the ordinary `compile(config, ...)` with the folder's config, and then does `await import(...)` on the result (`lib/cli/coverage.ts:80` and `:92`). `--agency-only` is not passed to it.

I ran `agency test run --agency-only --reject '*' --coverage .` in two folders:

- With `allowNonAgencyGenerators: true` in `agency.json` and a file with a splice, the generator's JavaScript loaded. Without `--coverage` it did not.
- With an empty `agency.json` and a file that imports `./evil.js`, `evil.js` loaded inside the CLI process. No policy or Node flag applies there. This one does not need `agency.json`, but the same fix closes it.

Adding `--refuse-splices` does not help. It stops the file with the splice, but the report had already imported the compiled generator file, and the marker still appeared.

Both cases need `agency-lang` to be findable from the folder, the same condition the plan states for path 2.

The plan should say: refuse `--agency-only --coverage` unless `--collect-only` is also given. That check belongs beside the one that refuses `--json --coverage` for the same reason (`scripts/agency.ts:1803`). Switching the report to `compileAgencyOnly` is not enough, because the import would still find a planted `node_modules/agency-lang` first. `agency debug` has to call `registerAgencyLangResolver` to avoid that (`lib/cli/debug.ts:148`).

If coverage is left out of this PR, the plan cannot mark C2 fixed in the roadmap or state the rule in the docs without naming the exception.

### 3. The tests would pass with finding 1 still open

The planned path 2 test checks only that the generator's marker does not appear. It passes with the plan's fix while the provider module still loads through the other route.

The plan should add two tests that fail on main:

- An `expectedCompileError` file whose entry compiles without errors and imports a helper. After `agency test run --agency-only`, the helper has no `.js`. I checked that main leaves `helper2.js` behind, with and without parallel runs, so this test does not depend on timing.
- `agency test run --agency-only --coverage` exits 2 and writes no marker.

## Optional

### 4. Path 1 needs no approval, so its impact is high, not medium

The plan reaches path 1 through a case that deletes its own compiled file, which needs `--approve std::remove`. An `expectedCompileError` file can do the deleting instead. I added `{"sourceFile":"helper.agency","expectedCompileError":"AG9999"}` as a second test file, ran the folder with `--reject '*'` and `parallel: 2`, and the provider loaded. `runExpectedCompileError` had deleted `helper.js`, and `runAgencyNode` recompiled it with the folder's config. The proposed fix still closes this. The table and the impact rating should change.

### 5. "One shared function that picks the compiler" does not exist yet, and the plan should say what it is

The plan tells the implementer to use the function `runTestFile` already calls "if there is one". There is not. `runTestFile` calls `compileAgencyOnly` inside its own `if (options.agencyOnly)` (`lib/cli/test.ts:996`), and the ordinary compile happens earlier, in `precompileTestSources` (`lib/cli/test.ts:1206`). The same if/else is also written out in `run()` (`lib/cli/commands.ts:323-341`).

The plan should name the function, its file, and its callers. I suggest one that takes the mode, the config, the file, and the compile options, and returns `AgencyOnlyCompile` for both modes. `runAgencyNode` and `run()` would call it. `runTestFile` has no ordinary branch, so it can keep calling `compileAgencyOnly`. Without this, the implementer either adds the second `if` the plan forbids or guesses at the shape.

### 6. The claim about the eval grader is wrong

The plan says the grader runs agent-written tests and "can reach path 2". It cannot:

- The grader installs the framework's own copy of the test pair over whatever the agent left, and passes only that file to `agency test run` (`lib/eval/grading/agencyTestGrader.ts`).
- An eval harness may not declare `expectedCompileError` (`EVAL_HARNESS_REFUSED_FILE_FIELDS` in `lib/testFormat/schema.ts`).

The person at risk is someone running `agency test run --agency-only` on a folder they were given. Remove the sentence, or the PR description will repeat it.

### 7. #1367 is already closed

The plan says it "is still open and only needs closing". `gh issue view 1367` reports it closed. Remove that step.

### 8. A separate bug to file: `--coverage` deletes a folder that `agency.json` names

`cleanCoverage` calls `fs.rmSync(outDir, { recursive: true, force: true })` on `coverage.outDir` with no check on where it points (`lib/cli/coverage.ts:44`). With `{"coverage":{"outDir":"../victim"}}` in the folder's `agency.json`, `agency test run --agency-only --reject '*' --coverage` deleted my scratch `../victim` folder and the file in it. No JavaScript loads, so it is outside #968, but it deletes data with no approval. Refusing `--coverage` as in finding 2 does not cover it, because `--collect-only` also cleans first.

## Claims I checked and found correct

- `agency run --agency-only` does not load a provider module named in `agency.json`, with or without `-c`. Without the flag it does.
- Path 1: `runAgencyNode` falls back to the ordinary `compile(config, ...)` when the compiled file is missing (`lib/cli/util.ts:301`).
- Path 2: the generator's JavaScript loads on main under `--agency-only --reject '*'`, and adding `--refuse-splices` stops the generator.
- `run`, `debug` and `test run` compile through `compileAgencyOnly` under the flag, and `compileValidatedClosure` passes no config to `compileSource`. `resume` shares `runWithOptions` with `run`.
- `distDir` is ignored under the flag in both `runAgencyNode` and `compileChoice`.
- `sandbox.trustedModules` from the folder does not reach an `--agency-only` compile.
- Child programs get provider modules only from their parent's list, which is empty for a program compiled under the flag, and from the environment (`lib/runtime/ipc.ts:1705`). A program started with `spawn` gets `--agency-only` too.
- `AGENCY_PROVIDER_MODULES` still loads a module under `--agency-only`, and `setEnv` refuses that name (`lib/constants.ts:190`).
- Leaving `loadProviderModules` alone is right. By then its list no longer says where each path came from.
- #1683 merged on 2026-12-22.
- The gap where a case overwrites its own compiled `.js` with `--approve std::write` is separate from `agency.json`, and filing it separately is reasonable. I read the code for this one and did not run it.

I looked at every config key for others that name code. `eval.optimize.graders` and `eval.optimize.optimizer` name modules, but only the `eval` commands read them, and those do not take the flag. `mcpServers` and `client.mlx.python` name programs to start, not JavaScript to load. I did not trace what guards them.
