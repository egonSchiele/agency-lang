# Keep `agency.json` in an untrusted folder from loading JavaScript (#968)

Under `--agency-only`, an `agency.json` in the untrusted folder must never cause JavaScript to load. `agency run` already behaves this way, but nothing states or tests it, and `agency test run` has three paths where it is false. The fix is to close those three paths, then state the rule in the code and docs and test it.

The review is in `2026-12-27-config-trust-review.md`. I reproduced both of its behavior findings, and this version accepts all of them.

## #1367 is already fixed

PR #1683 fixed it on 2026-12-22, and the issue is closed. The two issues do not share code. #968 does not need to know which file a config came from, because under `--agency-only` no `agency.json` should be used to compile.

## What happens today

I ran the built CLI (v0.61.2, the same commit as main) in folders with this `agency.json` and a provider module that writes a marker file:

```json
{ "client": { "providerModules": ["./evil-provider.mjs"] } }
```

| Command | Was JavaScript loaded? |
| --- | --- |
| `agency run --reject '*' clean.agency` | yes, as the issue says |
| `agency run --agency-only --reject '*' clean.agency`, with or without `-c agency.json` | no |
| `agency test run --agency-only --reject '*' clean.test.json` | no |
| Path 1: the same, when the compiled file is gone before a case starts | **yes** |
| Path 2: the same, on a folder with an `expectedCompileError` file | **yes** |
| Path 3: the same, with `--coverage` | **yes** |

All three paths use the ordinary compiler with the folder's config. None of them needs an approval from the person.

1. **Missing compiled file.** Each case reuses the `.js` that `runTestFile` compiled. When it is gone, `runAgencyNode` (`lib/cli/util.ts`) calls the ordinary `compile(config, ...)`, which writes the provider modules into the program. A test case can delete the file with an approved `std::remove`. An `expectedCompileError` file that names the same source also deletes it, with no approval.
2. **Expected compile error.** `runExpectedCompileError` (`lib/cli/test.ts`) starts a plain `agency compile`, which reads the folder's `agency.json`.
   - It runs splice generators. With `allowNonAgencyGenerators: true`, a generator can import any JavaScript.
   - It writes a `.js` for each imported file, with the provider modules inside. Only the entry's `.js` is deleted afterwards, so another test file running in parallel can load the rest. `test.parallel` in the same `agency.json` turns parallel runs on.
3. **Coverage report.** After the tests, `generateReport` (`lib/cli/coverage.ts`) compiles every `.agency` file with the ordinary compiler and imports the result into the CLI's own process. A file that imports JavaScript runs it there, with no policy.

The splice part of path 2, and path 3, need `agency-lang` to be findable from the folder, as in a project with it installed.

## Steps

- **Add the failing tests first.** Effort: small. Impact: high.
- **Close path 1.** Effort: small. Impact: high.
  - Two call sites each decide which compiler to use, and they disagree. Add one function, `compileToRun`, in `lib/cli/commands.ts`. It takes the config, the file, and the compile options with `agencyOnly`. It calls `compileAgencyOnly` or `compile`, and returns the path of the compiled file or one error message.
  - `runAgencyNode` and `run()` call it. `run()` has the same if/else written out today.
  - `runTestFile` keeps calling `compileAgencyOnly`. It compiles there only under the flag, since `precompileTestSources` has already done the ordinary compile, so it has nothing to choose.
- **Close path 2.** Under the flag, `runExpectedCompileError` compiles with `compileSandboxed` and compares its errors with the expected text. `compileSandboxed` takes nothing from `agency.json`, refuses splices, and writes nothing beside the sources. The deletes of the entry's `.js` stay with the ordinary compile, which is the one that writes it. Effort: small. Impact: high.
- **Close path 3.** Refuse `--agency-only --coverage` unless `--collect-only` is given, beside the check that refuses `--json --coverage` (`scripts/agency.ts`). Effort: small. Impact: high.
- **State the rule.** Add a comment beside `sandboxOptions` in `compileValidatedClosure.ts`: no `agency.json` setting is passed here, because `client.providerModules` names JavaScript that loads before any handler. Effort: small. Impact: medium, since #969 will change this code.
- **Update the docs.** Effort: small. Impact: medium.
  - `docs/dev/cli/test-cli-sandbox.md`: add provider modules, `expectedCompileError`, and `--coverage` to "What keeps JavaScript beside the program from running".
  - `docs/dev/security/roadmap.md`: mark C2 fixed in the section and the table.
  - `docs/site/guide/custom-providers.md`: say that `--agency-only` ignores `providerModules`, and that `AGENCY_PROVIDER_MODULES` still works.
- **File two separate issues.** Both are listed under "Risks". Effort: small. Impact: medium.

## Key decisions

- **Ignore provider modules from every `agency.json`, including one passed with `-c`.** The issue also allows loading them from a config the person passes. That needs `--agency-only` to load the person's config, which is #969. The person can already set `AGENCY_PROVIDER_MODULES=./my-provider.mjs`, and a program cannot change that variable. The cost is that `-c` is still ignored without a message.
- **Fix the compile, and add no check in `loadProviderModules`.** By the time that function runs, the list mixes modules from the compiled file, from `AGENCY_CONFIG_OVERRIDES`, and from a parent run. The last two can come from the person, so a check there would block modules they chose.
- **Leave `agency run` without the flag alone.** Such a program can already import JavaScript directly, so ignoring provider modules would break custom providers and protect nothing.
- **Judge an expected compile error with the sandbox compile.** It already decides whether every other test file compiles under the flag. The cost is that some messages differ from the ordinary compile's.
- **Refuse the coverage report, and do not make it safe.** Compiling with `compileAgencyOnly` would not be enough, because the import into the CLI could still find a planted `node_modules/agency-lang`. The person can collect under the flag and report later on code they trust.

## Risks and unknowns

- Under the flag, a test that expects a splice error such as `AG8006` now sees "contains a compile-time splice, which sandboxed compilation refuses".
- Under the flag, an `expectedCompileError` compile runs in the test runner's process with no timeout. `runTestFile` already calls `compileAgencyOnly` that way.
- **Separate issue: a test case can replace its own compiled file.** With `--approve std::write`, one case overwrites its `.js` and the next case runs it. This does not involve `agency.json`. Compiling before every case would fix it, but that is slower and rewrites files that parallel tests share.
- **Separate issue: `--coverage` deletes the folder that `coverage.outDir` names**, even outside the project. No JavaScript loads. Path 3's fix does not cover it, because `--collect-only` also cleans first.
- #969 is out of scope. When it is planned, the person's config will reach `compileValidatedClosure`, and the tests below will fail if provider modules come with it.

## Files, largest diff first

1. `tests/agency-js/test-cli-agency-only/test.js` and `fixture.json`
2. `lib/cli/commands.ts`, `lib/cli/util.ts`, `lib/cli/test.ts`
3. `lib/cli/util.test.ts`, `lib/compiler/compileSandboxed.test.ts`
4. The three docs
5. `scripts/agency.ts`, `lib/compiler/compileValidatedClosure.ts`

## Tests

- **`tests/agency-js/test-cli-agency-only`**. This test already writes a folder of planted JavaScript to the temp directory and records which marker files appear. Every planted module only writes a marker.
  - Add `client.providerModules` to the planted `agency.json`. The existing `run` and `test run` checks then cover #968 from the command line.
  - Add one `agency run` without the flag, which must load the provider. Without this control, a mistake in the planted files would look like a pass.
  - Add a test file whose first case deletes its own compiled file, with `--approve std::remove`. The second case must load nothing. This covers path 1. Fails on main.
  - Add an `expectedCompileError` file with a splice and `allowNonAgencyGenerators: true`. The generator's marker must not appear. Fails on main.
  - Add an `expectedCompileError` file whose entry compiles without errors and imports a helper. The helper must have no `.js` afterwards. Fails on main, and does not depend on timing.
  - Run `agency test run --agency-only --coverage`. It must exit 2 and load nothing. Fails on main.
- **`lib/cli/util.test.ts`**. Call `runAgencyNode` with `agencyOnly` and no compiled file, on a source that imports a JavaScript file. It must be refused. Fails on main.
- **`lib/compiler/compileSandboxed.test.ts`**. Call `compileAgencyOnly` on a file beside an `agency.json` that names a provider module. The compiled text must not contain `providerModules`. This one is fast and points at the exact function if #969 breaks the rule.

Run the two unit test files and `pnpm run agency test js tests/agency-js/test-cli-agency-only` after `make`, plus `pnpm run typecheck` and `pnpm run lint:structure`. CI runs the full suite.

## PRs

One PR, based on main.
