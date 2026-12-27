# Keep `agency.json` in an untrusted folder from loading JavaScript (#968)

Under `--agency-only`, an `agency.json` in the untrusted folder must never cause JavaScript to load. `agency run` already behaves this way, but nothing states or tests it, and `agency test run` has two paths where it is false. The fix is to close those two paths, then state the rule in the code and docs and test it.

## #1367 is already fixed

PR #1683 fixed it on 2026-12-22. That PR passes the config's folder to the compiler as the `configDir` option, and compiled files now hold each trusted folder as a path from the compiled file. `lib/compiler/trustedModules.build.test.ts` and `tests/agency-js/trusted-modules-cwd` cover it. The issue is still open and only needs closing.

The two issues do not share code. #968 does not need to know which file a config came from, because under `--agency-only` no `agency.json` is used to compile. So this plan is one small PR for #968.

## What happens today

I ran the built CLI (v0.61.2, the same commit as main) in a folder with this `agency.json` and a provider module that writes a marker file:

```json
{ "client": { "providerModules": ["./evil-provider.mjs"] } }
```

| Command | Was the JavaScript loaded? |
| --- | --- |
| `agency run --reject '*' clean.agency` | yes, as the issue says |
| `agency run --agency-only --reject '*' clean.agency` | no |
| the same with `-c agency.json` | no |
| `agency test run --agency-only --reject '*' clean.test.json` | no |
| `agency test run --agency-only --approve std::remove`, where the first case deletes its own compiled file | **yes** |
| `agency test run --agency-only --reject '*'` on a file with `expectedCompileError`, a splice, and `allowNonAgencyGenerators: true` in `agency.json` | **yes** |

The two "yes" rows under the flag come from the ordinary compiler:

1. **Missing compiled file.** `runTestFile` compiles through `compileAgencyOnly`, and each case reuses that `.js`. When the file is gone, `runAgencyNode` (`lib/cli/util.ts`) calls the ordinary `compile(config, ...)` with the folder's config. That writes the provider modules into the program.
2. **Expected compile error.** `runExpectedCompileError` (`lib/cli/test.ts`) starts a plain `agency compile`, which reads the folder's `agency.json` and runs splice generators. With `allowNonAgencyGenerators`, a generator can import any JavaScript. This one needs no approval from the person. It does need `agency-lang` to be findable from the folder, as in a project with it installed.

The eval grader runs agent-written tests with `agency test --agency-only --reject '*'`, so it can reach path 2.

## Steps

- **Add the failing tests first.** Effort: small. Impact: high.
- **Close path 1.** In `runAgencyNode`, when `agencyOnly` is set and there is no compiled file to reuse, call `compileAgencyOnly(agencyFile)` in place of `compile`. A refusal throws with the validator's errors, and the test case fails. Effort: small. Impact: medium.
- **Close path 2.** In `runTestFile`, pass `config.refuseSplices === true || options.agencyOnly === true` to `runExpectedCompileError`. The existing `--refuse-splices` handling does the rest. I checked that `--agency-only --refuse-splices` stops the generator today. Effort: small. Impact: high.
- **State the rule.** Add a comment beside `sandboxOptions` in `compileValidatedClosure.ts`: no `agency.json` setting is passed here, because `client.providerModules` names JavaScript that loads before any handler. Effort: small. Impact: medium, since #969 will change this code.
- **Update the docs.** Effort: small. Impact: medium.
  - `docs/dev/cli/test-cli-sandbox.md`: add provider modules and splice generators to "What keeps JavaScript beside the program from running".
  - `docs/dev/security/roadmap.md`: mark C2 fixed in the section and the table.
  - `docs/site/guide/custom-providers.md`: say that `--agency-only` ignores `providerModules`, and that `AGENCY_PROVIDER_MODULES` still works.
- **Close the issues.** The PR says `Fixes #968`. Close #1367 with a link to #1683.

## Key decisions

- **Ignore provider modules from every `agency.json`, including one passed with `-c`.** The issue also allows loading them from a config the person passes. That needs `--agency-only` to load the person's config, which is #969. The person can already set `AGENCY_PROVIDER_MODULES=./my-provider.mjs`, and a program cannot change that variable. The cost is that `-c` is still ignored without a message.
- **Fix the compile, and add no check in `loadProviderModules`.** By the time that function runs, the list mixes modules from the compiled file, from `AGENCY_CONFIG_OVERRIDES`, and from a parent run. The last two can come from the person, so a check there would block modules they chose.
- **Leave `agency run` without the flag alone.** Such a program can already import JavaScript directly, so ignoring provider modules would break custom providers and protect nothing. The docs will say that the flag is what makes an untrusted folder safe to run in.
- **Refuse splices in path 2, and keep the ordinary compile there.** Using `compileAgencyOnly` would also be safe, but it type-checks with different settings, so some expected error messages would change. With splices refused, the ordinary compile only parses, checks, and writes files.

## Risks and unknowns

- A test that expects an error from a splice, such as `AG8006`, gets `AG8016` under `--agency-only`. Running the generator is what we are stopping, so this change is intended.
- **Related gap, not fixed here.** With `--approve std::write`, a test case can overwrite its own compiled `.js`, and the next case runs that file. I confirmed that the next case loads the replaced file. It does not involve `agency.json`. The fix would be to compile again before every case, which is slower and rewrites files that parallel tests share. File it as a separate issue.
- #969 is out of scope. When it is planned, the person's config will reach `compileValidatedClosure`, and the tests below will fail if provider modules come with it.

## Files, largest diff first

1. `tests/agency-js/test-cli-agency-only/test.js` and `fixture.json`
2. `lib/cli/util.test.ts`
3. `lib/compiler/compileSandboxed.test.ts`
4. `docs/dev/security/roadmap.md`, `docs/dev/cli/test-cli-sandbox.md`, `docs/site/guide/custom-providers.md`
5. `lib/cli/util.ts`
6. `lib/cli/test.ts`, `lib/compiler/compileValidatedClosure.ts`

## Tests

- **`tests/agency-js/test-cli-agency-only`**. This test already writes a folder of planted JavaScript to the temp directory and records which marker files appear. Every planted module only writes a marker.
  - Add `client.providerModules` to the planted `agency.json`. The existing `run` and `test run` checks then cover #968 from the command line.
  - Add one `agency run` without the flag, which must load the provider. Without this control, a mistake in the planted files would look like a pass.
  - Add a test file with `expectedCompileError: "AG8016"`, a splice, and `allowNonAgencyGenerators: true`. The generator's marker must not appear. This fails on main.
- **`lib/cli/util.test.ts`**. Call `runAgencyNode` with `agencyOnly`, no compiled file, and a config that names a provider module. The node returns its value and the marker does not appear. This covers path 1 and fails on main. A second case imports a JavaScript file and must be refused.
- **`lib/compiler/compileSandboxed.test.ts`**. Call `compileAgencyOnly` on a file beside an `agency.json` that names a provider module. The compiled text must not contain `providerModules`. This one is fast and points at the exact function if #969 breaks the rule.

Run the two unit test files and `pnpm run agency test js tests/agency-js/test-cli-agency-only` after `make`, plus `pnpm run typecheck` and `pnpm run lint:structure`. CI runs the full suite.

## PRs

One PR, based on main.
