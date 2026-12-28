# Review: return build failures as data (#883), and close #884

The approach is right, and closing #884 is sound. Three things need fixing in the plan before it is built. As written, some ordinary mistakes in a tested file would still leave `agency test run --json` with an empty stdout.

I ran every example below with the built CLI, or with the built `BuildSession`, at main's commit. Paths are relative to `packages/agency-lang`.

## Must fix

### 1. Many ordinary compile errors are plain `Error`s, and the plan would still throw them

Step 1 catches `CompileClosureError`, `ImportResolutionError` and `CallbackLiftError`, and says "any other exception is a compiler bug". That is not true today. These two programs contain user mistakes, and each one ends the run with an uncaught stack trace and an empty stdout:

| Mistake | Thrown from |
|---|---|
| `type Result = number` | `lib/symbolTable.ts:583`, a plain `Error` |
| `goto nowhere()` | `lib/backends/typescriptBuilder.ts:3675`, a plain `Error` |

```
$ agency test run --json good.test.json gotobad.test.json
exit 1, 0 bytes on stdout
Error: goto target 'nowhere' is not a node
```

With `agency compile` I got the same uncaught stack trace from a re-export cycle (`symbolTable.ts:344`) and from an empty `pkg::` import (`importPaths.ts:365`). The two examples in the table also fail at different stages. `type Result` fails while the shared import graph is built. `goto` fails later, in the per-file compile, so both places need the catch.

`prepareProgram.ts:140-151` already records this lesson. Its comment says the import code "raises a plain `Error` for plenty of real user mistakes", and `isInternalBug` separates bugs by class.

**Change:** `BuildSession.compile` and `compileGroups` should return every exception as a failure. When `isInternalBug(error)` is true, put the stack in the error text so it is not lost. Do not rethrow those, because the type checker raises `TypeError` on purpose for some user mistakes. For example, `Omit<string, "a">` in strict mode throws one from `lib/typeChecker/builtinGenerics.ts:105`, and nothing catches it. Add `goto nowhere()` and `type Result = number` to the "one test per kind of failure" list.

### 2. After a failure, the session keeps the old import graph

Step 2 removes the failed file from `compiledFiles`. The session also holds `currentClosure`, which has the symbol table, the parsed programs and the initialization order from the failed attempt. `ensureCompiledClosure` (`buildSession.ts:369-370`) reuses it whenever it already contains the entry file. If the failure came after the graph was built, as an `eval` refusal or a strict type error does, the next compile in that session mixes new source with the old graph.

I simulated step 2 by deleting the entries from `compiledFiles`, then fixed the broken helper and compiled again in the same session.

- **A correct program is refused.** The fixed `b.agency` imports `y` from a new `c.agency`. The second compile fails with "Symbol 'y' is not defined in './c.agency'". A new session compiles it.
- **The build manifest gets a wrong entry.** The fixed `b.agency` imports `c.agency`, which `a.agency` already imported. The second compile succeeds and records `b.agency` with no dependencies. A new session records `["c.agency"]`. A later `agency compile` would then treat `b.js` as up to date after `c.agency` changes.

The plan's test "fixing the helper makes both pass in the same session" passes or fails depending on how the helper is fixed, so it may not catch this.

**Change:** when `compile` returns a failure, call `setClosure(null)`. That also clears `compiledFiles`. Removing single files from `compiledFiles` is still needed inside `compileGroups`, where the other files go on using the graph. In the test, break the helper with `eval`, fix it by adding an import, and check the recorded `deps`.

### 3. A bad `agency.json` beside one test still ends the whole run

`mergeFixture` (`lib/cli/commands.ts:145`) calls `loadConfig`, which prints and exits at line 118. `groupTestSources` calls it before anything compiles, and `runTestFile` calls it again (`lib/cli/test.ts:934`).

```
$ agency test run --json good.test.json badcfg/x.test.json
exit 1, empty stdout. good.test.json never ran.

$ agency test run --agency-only --json good.test.json badcfg/x.test.json
exit 1, empty stdout. good.test.json ran and passed, and its result is lost.
```

The second case matters more, because `agency.json` there belongs to an untrusted folder. Step 6 would remove the documented hole while this one stays open.

**Change:** have `mergeFixture` return the error that `readConfig` already gives it, and report that file with status `error`. `runTsTestDir` needs the same handling (`test.ts:1338`). If you would rather leave this out, `test-cli-sandbox.md` must say the document is still missing in this case.

## Should fix

### 4. The language server does reach `BuildSession`, and today it dies there

The plan says "`std::agency` and the language server do not use `BuildSession`." The language server calls `prepareProgram` (`lib/lsp/diagnostics.ts:103`), which calls `expandSplices`, then `runGenerator`, then `createBuildSession().compile` (`runGenerator.ts:270`). I called `prepareProgram` on a file whose splice generator contains `eval`. The process ended with exit code 1 inside the call. In an editor, opening that file would stop the language server.

The planned change to `runGenerator.ts` fixes this. Correct the statement, add the language server to the table of callers, and add a test that calls `prepareProgram` or `runDiagnostics` on such a file and gets AG8008 back. `docs/dev/compiler/incremental-builds.md` makes the same claim ("the LSP (it never calls `compile()`)") and should join the docs in step 6.

### 5. Checking files one at a time is slow. Split the group in half instead

The plan leaves this cost as an unknown. I measured it on 1,192 sources under `tests/agency`:

| Work | Time |
|---|---|
| One graph per file | 33.9s |
| One graph for all of them, files already parsed | 1.9s |

So one typo in a large suite adds about half a minute.

**Change:** when the shared graph fails, split the files into two halves and try each. A single file that fails alone is a bad file. If both halves pass and the whole fails, the files only fail when combined. With one broken file, the group sizes shrink by half each time, so the total should be a few seconds.

### 6. One config conflict should not fail the whole suite

The plan gives the conflict error to "every file in groups whose configs conflict". Nearly all tests share one group, `<base config>`. One helper shared with one fixture folder would report over a thousand unrelated files as `compile-failed`.

**Change:** `findCrossConfigConflicts` names the shared module. Fail only the test sources that import it, and compile the rest.

### 7. Two callers of `compile` should not keep the exit

- **`lib/cli/coverage.ts:80`.** `getSourceMap` expects a failure it can skip, and `generateReport` prints "could not compile, skipping". The exit defeats both. In a folder with one good and one broken file, `agency coverage report .` printed only the compile error and no report. This gets worse with the plan: `agency test run --coverage` will now get past a broken file, run the other tests, and then exit while writing the report.
- **`lib/cli/pack.ts:118`.** The `finally` that deletes generated files never runs. After a failed `agency pack main.agency`, `ok.js` was left beside `ok.agency`.

Both are changes of a few lines, and both files are missing from the plan's file list.

### 8. Where the result type lives, and what `null` means

#1722 defines `CompiledToRun` in `lib/cli/commands.ts`. `commands.ts` imports from `buildSession.ts`, so `BuildSession` importing the type back would make the compiler depend on the CLI. Say in the plan that the type moves to `lib/compiler/`.

I would also drop the type parameter. Use `scriptPath: string | null` in the one type, and let `compileToRun` turn `null` into an error. It already does that in #1722 ("No output file generated."). The name `CompiledToRun` also reads oddly as the result of `agency compile` or `agency pack`. #1722 has not merged, so renaming it now is cheap.

### 9. `verbose: true` also breaks `--json`

`logTime` (`buildSession.ts:820`) and the symbol table print to stdout when the config sets `verbose`. With `{"verbose": true}` beside one passing test, `--json` printed 7 lines instead of 1. This is the same kind of bug as the judge line that step 4 fixes. Either send those lines to stderr here, or file an issue.

### 10. Tests to add

- **The judge fix has no test.** `llmJudge` cases are skipped under the test LLM client, so CI cannot cover it from the command line. Test that `runAgencyJudge` compiles with `quiet: true`, or say in the PR that it was checked by hand.
- **`agency test js` should have an automated test.** The plan checks it by hand. One good and one broken folder, run from an existing `tests/agency-js` test, would cover it.
- **`compileAgent` has none.** A unit test on `runAgent` with a source that calls `eval` should give an error result. On main that compile calls `process.exit`.
- **`watch.test.ts` needs more than one replacement.** Its tests mock `compile` from `defaultSession.js` and check its arguments. After step 5, `watch.ts` no longer calls that function. `resetCompilationCache()` in `watch.ts` also becomes unused and should go.

## Every caller, and whether printing and exiting is still right

| Caller | Verdict |
|---|---|
| `scripts/agency.ts:516` (`agency compile`) | Keep. The exit stops the loop at the first bad input, as today. The child process that `expectedCompileError` files use also relies on exit 1 and stderr. |
| `lib/cli/serve.ts:43`, `serveAgent.ts:102` | Keep. Both compile once, before the server starts. |
| `lib/cli/debug.ts:175` | Keep. It compiles before the debugger opens. |
| `lib/cli/runBundledAgent.ts:272` | Keep. It compiles before the agent starts. |
| `lib/cli/stageConfiguredAgent.ts:76` | Keep. Its `exit` listener still removes the temp folder. |
| `lib/cli/util.ts:457` (`executeNode`) | Keep. Only the interactive `agency test fixtures` path uses it. |
| `lib/cli/util.ts:525` (the judge) | Acceptable. It compiles a file we ship, but a failure there would end a suite partway through. |
| `lib/cli/commands.ts:332`, `util.ts:301` | Changed through `compileToRun`. Correct. |
| `lib/cli/watch.ts:65`, `test.ts:1340`, `lib/eval/run/seed.ts:154` | Changed. Correct. |
| `lib/compiler/splice/runGenerator.ts:270` | Changed. Correct. See item 4. |
| `lib/cli/precompile.ts:124` (`compileGroups`) | Changed. See items 1, 5 and 6. |
| `lib/cli/coverage.ts:80`, `pack.ts:118` | Should change. See item 7. |

No switched caller goes on to run something it should not, provided each returns or throws on `ok: false`. That check matters most in `runTestFile` and `runTsTestDir`, because an old `.js` may sit beside the source. The plan tests this for `runTestFile`. Give `runTsTestDir` the same test.

## #884: closing it is sound

- **The cache would not help.** `resolveFreshness` (`buildSession.ts:131-146`) returns `always` for `agency run`, which passes an import strategy, and for `agency test run`, which passes `allowTestImports`.
- **Output location.** #1720 does list a private output folder as one fix, and #884 would tie the output to the ordinary build's location beside the sources.
- **The symlink bug is real.** I reproduced it with a `main.js` link to a text file in another folder. The text file was overwritten. I agree it needs its own small PR now. The repo rule is to refuse symlinks, so that PR could refuse one at the output path.
- **Speed.** I see the same direction with a smaller gap. For a chain of 40 files, compile time alone was 0.36s ordinary and 1.0s with `--agency-only`.

The "Trust" reason needs rewording. `BuildSession` does not read `agency.json`. It uses the config its caller passes, so a caller could pass `{}`. #884 also proposed running the validator first, and the validator refuses splices. The stronger argument is that `BuildSession` would have to compile the exact text that was validated, and today it reads files from disk again.

One part of #884 deserves its own issue: building the import graph once per program in `compileValidatedClosure`. Open it before closing #884 so it is not lost.

## Checked and found correct

- `buildSession.ts` has exactly 11 `process.exit(1)` calls (lines 381, 419, 453, 458, 562, 637, 683, 699, 724, 753 and 793), and `test.ts:1215` is the twelfth. Apart from `loadConfig` in item 3, I found no other exit in the parser, splice expansion, type checker, graph builder or dependency preparation.
- `compileMany` in `defaultSession.ts` has no callers.
- **The parse cache is safe after a failure.** It stores only successful parses and checks the file's time and size.
- **Saving the manifest after a failure is safe within one compile.** A file is recorded only after its imports compile and its own output is written. The exception is the reused graph in item 2.
- **A new session per call costs little.** Graders pass `preferCompiled`, so they reuse the `.js` after the first compile.
- **Report shape.** `compile-failed` exists in version 1 of the document. `fileFailed` counts it, so the command exits 1 even when the file declares no cases. Files are split into shards before compiling, so totals per shard stay right.
- **`expectedCompileError` files** stay out of the shared compile and are unaffected.
- **`CompileResult` in `lib/compiler/compile.ts` should stay separate.** It carries generated code and modules, where this type carries a path. `AgencyOnlyCompile` and `CompiledToRun` hold the same information, and merging them is clean.
- **Repo rules.** The plan adds no dynamic imports, maps, sets or interfaces.
- **Size.** One PR is reviewable. If it grows, split after step 4: the session and `agency test run` first, then the other callers.
