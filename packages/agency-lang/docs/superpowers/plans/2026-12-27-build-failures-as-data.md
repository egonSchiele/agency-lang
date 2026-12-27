# Return build failures as data (#883)

**Problem:** when one file fails to compile, `BuildSession` ends the whole process, so `agency test run --json` prints nothing, even for the files that were fine.

**Fix:** `BuildSession.compile` returns `{ ok: false, errors }`, and `compile` in `lib/compiler/defaultSession.ts` prints those errors and exits, so most commands do not change.

#884 stays open for the owner to close. The last section says why it is not worth building.

## What is still true today

I ran these on `main` at 65e72ba34.

**`buildSession.ts` has 11 `process.exit(1)` calls.** The issue listed 8. A twelfth, in `lib/cli/test.ts`, exits on the error `BuildSession` throws when a file in the group does not parse.

**`agency test run --json` still prints no document.** Here `good.agency` is fine and `broken.agency` has a parse error:

```
$ agency test run --json good.test.json broken.test.json
exit 1, empty stdout. good.test.json never ran.

$ agency test run --agency-only --json good.test.json broken.test.json
{"version":1,"files":[{"file":"good.test.json","status":"ran",...},
                      {"file":"broken.test.json","status":"compile-failed",...}],...}
```

These also give an empty stdout:

- An unknown import name, a missing import, or a call to `eval`.
- `type Result = number`, `goto nowhere()`, or a re-export cycle. Each throws a plain `Error`, and the run ends with a stack trace.
- A malformed `agency.json` beside one test. This one also loses the document under `--agency-only`.

`Omit<string, "a">` in strict mode throws a `TypeError` on purpose, and nothing catches it.

These callers also need control back:

| Caller | What happens today |
|---|---|
| `agency test js` | One broken test folder ends the whole run. It has a `catch` for this that never fires. |
| `agency compile --watch` | Survives by replacing `process.exit` with a function that throws. |
| Compile-time splices (`runGenerator.ts`) | A generator that calls `eval` ends the build before AG8008 is reported. |
| The language server | It expands splices through `prepareProgram`, so the same generator ends the server. |
| `agency eval` (`runAgent.ts`) | Expects a compile failure as an exception it can record. The exit ends the whole eval. |
| `agency coverage` | Expects a failure it can skip. The exit ends the report. |
| `agency pack` | The exit skips the `finally` that deletes generated files. |

**Related bugs in the same code:**

- **A failed file can look compiled.** `BuildSession` marks a file as done before compiling it. I compiled `a.agency`, which imports a broken `b.agency`, and then `b.agency` in the same session. The second call returned `b.js`, which did not exist.
- **A session keeps the import graph of a failed compile.** I fixed `b.agency` by importing a new `c.agency` and compiled again in the same session. The correct program was refused with "Symbol 'y' is not defined in './c.agency'". When `a.agency` already imported `c.agency`, the compile passed and the build manifest recorded no dependencies for `b.agency`.
- **Two things print to stdout under `--json`:** the compile of the judge, and everything `"verbose": true` prints.

## Steps (one PR)

1. **Throw inside `BuildSession`, return at its edge.** *Effort: medium. Impact: high, everything else needs it.*
   - The failure sites throw the existing `CompileClosureError` with the text they print today.
   - `BuildSession.compile` catches every exception and returns `{ ok: false, errors }`. When the exception is an internal bug, by the `isInternalBug` test that `prepareProgram` uses, the text includes the stack.
   - A plain `Error` such as "goto target 'nowhere' is not a node" gets the name of the file being compiled in front of it.
   - `readFile` moves to `lib/cli/commands.ts` with its exit. Only CLI commands need that behavior.
2. **Forget a failed compile.** *Effort: tiny. Impact: high.*
   - `compile` calls `setClosure(null)` when it fails, which drops the import graph and the list of compiled files.
   - Inside `compileGroups` the other files go on using the graph, so there `compileEntry` removes only the failed file from the list.
3. **Keep `compile` as the version that prints and exits.** *Effort: tiny. Its callers stay as they are.*

   ```ts
   export function compile(config, inputFile, outputFile, options): string | null {
     const compiled = getDefaultSession().compile(config, { entries: [inputFile], outputFile, ...options });
     if (!compiled.ok) {
       console.error(compiled.errors.join("\n"));
       process.exit(1);
     }
     return compiled.scriptPath;
   }
   ```

   `compileMany` in the same file has no callers, so it is deleted.
4. **Report each failed file in `agency test run`.** *Effort: medium. Impact: high.*
   - `compileGroups` returns the failures as an object from source path to errors.
   - It builds one shared import graph per group, as today. When that fails, it splits the files into two halves and tries each. A single file that fails is the broken one.
   - Each half that passes compiles with its own graph.
   - When two groups with different configs share a module, only the files that import that module fail.
   - `runTestFile` already has a block that reports `compile-failed` for `--agency-only`. Both kinds of run will use it.
   - `mergeFixture` returns a config error instead of exiting. `runTestFile` reports it as that file's `error`, with or without `--agency-only`.
   - The judge compile gets `quiet: true`, and `verbose` output goes to stderr.
5. **Switch the callers that need control** to `createBuildSession().compile(...)`: `watch.ts`, `runTsTestDir`, `compileToRun`, `compileAgent`, `coverage.ts` and `pack.ts`. `runGenerator.ts` already calls it. *Effort: small. Impact: medium.*
   - `runDriver` drops its `exit` listener, which exists only for this exit.
6. **Update the docs that describe the exit:** `test-cli-sandbox.md`, `splices.md`, `workflow-command.md`, `init-topsort.md`, `incremental-builds.md`, `TESTING.md`, and the docs that name a renamed function. *Effort: small.*

### One caller, before and after

`safeCompile` in `lib/cli/watch.ts` today:

```ts
const originalExit = process.exit;
let exitCalled = false;
process.exit = ((code?: number) => {
  exitCalled = true;
  throw new Error(`Compilation failed (exit code ${code ?? 1})`);
}) as never;
try {
  compile(config, target, undefined, { ts: options.ts, configDir: options.configDir });
} finally {
  process.exit = originalExit;
}
if (exitCalled) return false;
return true;
```

After:

```ts
const compiled = createBuildSession().compile(config, {
  entries: [target],
  ts: options.ts,
  configDir: options.configDir,
});
if (!compiled.ok) {
  console.error(color.red(`Error compiling ${target}:`));
  console.error(compiled.errors.join("\n"));
}
return compiled.ok;
```

## Decisions

- **One result type, in `lib/compiler`.** `AgencyOnlyCompile` and `CompiledToRun` hold the same information. `CompiledToRun` moves to `lib/compiler/compiledToRun.ts` with an `errors` list, and `AgencyOnlyCompile` is deleted.
- **The type keeps its parameter for the path.** `BuildSession` returns `CompiledToRun<string | null>`, because a folder has no single output. The review suggested one type with `scriptPath: string | null`. Every caller that runs a program would then have to handle a `null` that `compileToRun` already ruled out.
- **Reuse `CompileClosureError`.** The issue proposed a new `CompileFailed` error. Every failure here is about a file in the import closure, and parse failures already use this class. `runCli` prints its message without a stack, as it does for `ImportResolutionError`.
- **No error for "fails only when combined".** If both halves of a group pass, both compile. Each test runs as its own program, so a file that compiles alone should compile here too. The duplicate module id check already compares only files that one module reaches.
- **A broken file no longer stops `agency test run`.** The other files run, the broken one is listed as failed, and the command still exits 1. The issue asks for this, and `--agency-only` already does it. The cost is that you wait for the other tests before the command ends.
- **Warnings and progress lines still print from inside `BuildSession`.** Only failures become data.
- **Callers that keep the exit:** `agency compile`, `serve`, `serve agent`, `debug`, the bundled agent and its staged config, `agency test fixtures`, and the judge. Each compiles before its real work starts, except the judge, which compiles a file we ship.
- **Left out:** the issue's "one recorder per file" step. The dropped report entries it was meant to prevent are already fixed.

## Risks and unknowns

- **More manifest writes.** An exit used to skip saving the build manifest, and now a failed build saves it. A file is recorded only after its imports compile and its own output is written. A test covers it.
- **Stale `.js` files.** A file that compiled last week and fails today still has its old `.js`. `runTestFile` and `runTsTestDir` must return before running anything. Tests cover both.
- **The cost of splitting a group.** Compiling the 1,192 sources under `tests/agency` took 22.7s and 31.3s in two runs. With one broken file added it took 36.7s in one run, so the broken file cost roughly 5 to 14 seconds.
- **Small text changes.** `agency run --agency-only` loses its `Error: ` prefix on a refusal.

## Files, largest diff first

1. `lib/compiler/buildSession.ts`
2. `lib/compiler/buildSession.test.ts`, `lib/cli/precompile.test.ts`, `lib/cli/watch.test.ts`
3. `lib/cli/test.ts`, `lib/cli/precompile.ts`, `lib/cli/commands.ts`
4. `lib/cli/watch.ts`, `lib/compiler/compiledToRun.ts`, `lib/compiler/defaultSession.ts`
5. `lib/compiler/compileSandboxed.ts`, `lib/compiler/prepareProgram.ts`, `lib/compiler/splice/runGenerator.ts`, `lib/eval/run/seed.ts`, `lib/cli/workflow/runDriver.ts`, `lib/cli/coverage.ts`, `lib/cli/pack.ts`, `lib/cli/util.ts`, `lib/symbolTable.ts`, `scripts/agency.ts`
6. `tests/agency-js/test-cli-json`, `tests/agency-js/test-cli-broken-files`, and the docs

## Tests

- **`test-cli-json`:** a good file and a broken file give one document, with the good file run and the broken one `compile-failed`. The same for a malformed `agency.json`, with and without `--agency-only`. A `verbose` config still gives one line.
- **`buildSession.test.ts`, one test per kind of failure:** parse error, unknown import, `eval`, strict type error, missing file, `goto nowhere()`, `type Result = number`, a re-export cycle, and `Omit<string, "a">` with its stack. This catches a site that still exits.
- **The two import graph cases:** fix the helper by adding an import, compile in the same session, and check the recorded `deps`.
- **Two entries that share a broken helper both fail** in `compileGroups`, and an unrelated third one compiles.
- **A config conflict fails only the files that import the shared module.**
- **After a failed build, the next build compiles only what is missing.**
- **A broken file with an old `.js` beside it** is reported as failed and its cases do not run.
- **`runGenerator.test.ts` and `diagnostics.test.ts`:** a generator that calls `eval` gives AG8008, and the language server path returns.
- **`watch.test.ts`:** a failed compile keeps the watcher alive.
- **A new `agency-js` test for `agency test js`:** one good and one broken folder, with an old `.js` in the broken one.
- **`compileAgent`:** an agent that calls `eval` throws an error that `runAgent` can record.
- **`coverage.ts` and `pack.ts`:** the report skips the broken file, and a failed pack leaves no generated files.
- **The judge:** a unit test checks that it compiles with `quiet: true`. Tests in CI skip `llmJudge` cases, so the command line cannot cover it.

## #884: not worth building

The issue wanted `--agency-only` to go through `BuildSession`. The separate path still exists, but its reasons no longer hold:

- **Import support** is narrower on purpose. TypeScript, `pkg::` and splices are what the flag refuses.
- **The build cache** would not help. `resolveFreshness` turns it off for ordinary `agency run` and `agency test run` too.
- **Output beside the sources** is what #1720 may need to move away from, because an approved write can replace a compiled file before the next case runs.
- **Trust.** The validator checks the text of each file, and the compile must use that same text. `BuildSession` reads files from disk again, so a file could change between the check and the compile.

The separate path is slower on large programs, because it builds the import graph once per file. I timed `agency run` once or twice each on programs where each file imports the next:

| Files | Ordinary | `--agency-only` |
|---|---|---|
| 5 | 1.0s | 1.1–1.2s |
| 20 | 1.1s | 1.4s |
| 40 | 1.3–1.4s | 3.5–4.6s |

A new issue covers building that graph once per program, so closing #884 loses nothing.
