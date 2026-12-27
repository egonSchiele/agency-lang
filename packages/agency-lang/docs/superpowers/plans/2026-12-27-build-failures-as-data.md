# Return build failures as data (#883), and close #884

**Problem:** when one file fails to compile, `BuildSession` ends the whole process, so `agency test run --json` prints nothing, even for the files that were fine.

**Fix:** `BuildSession.compile` returns `{ ok: false, errors }`, and `compile` in `lib/compiler/defaultSession.ts` prints those errors and exits, so most commands do not change.

I recommend closing #884 without building it. The reasons are at the end. This plan assumes PR #1722 has merged.

## What is still true today

I ran these on v0.61.2, which is current `main`.

**`buildSession.ts` has 11 `process.exit(1)` calls.** The issue listed 8. A twelfth, in `lib/cli/test.ts`, exits on the error `BuildSession` throws when a file in the group does not parse.

**`agency test run --json` still prints no document.** Here `good.agency` is fine and `broken.agency` has a parse error:

```
$ agency test run --json good.test.json broken.test.json
exit 1, empty stdout. good.test.json never ran.

$ agency test run --agency-only --json good.test.json broken.test.json
{"version":1,"files":[{"file":"good.test.json","status":"ran",...},
                      {"file":"broken.test.json","status":"compile-failed",...}],...}
```

An unknown import name, a missing import and a call to `eval` also give an empty stdout.

These callers also need control back:

| Caller | What happens today |
|---|---|
| `agency test js` | One broken test folder ends the whole run. It has a `catch` for this that never fires. I ran this. |
| `agency compile --watch` | Survives by replacing `process.exit` with a function that throws. |
| Compile-time splices (`runGenerator.ts`) | A generator that fails to compile can end the build before AG8008 is reported. From reading the code. |
| `agency eval` (`runAgent.ts`) | Expects a compile failure as an exception it can record. The exit ends the whole eval. From reading the code. |

`std::agency` and the language server do not use `BuildSession`. They already get failures as data.

**Two related bugs turned up:**

- **A failed file can look compiled.** `BuildSession` marks a file as done before compiling it. I compiled `a.agency`, which imports a broken `b.agency`, and then `b.agency` in the same session. The second call returned `b.js`, which did not exist. Once the process survives a failure, this matters much more.
- **An `llmJudge` case breaks `--json` too.** The runner compiles `judge.agency` without `quiet`, and that compile prints a line to stdout.

## Steps (one PR)

1. **Throw inside `BuildSession`, return at its edge.** *Effort: medium. Impact: high, everything else needs it.*
   - The failure sites throw the existing `CompileClosureError` with the text they print today. The two places that catch it to exit are deleted.
   - `BuildSession.compile` catches it, along with `ImportResolutionError` and `CallbackLiftError`, and returns `{ ok: false, errors }`. Any other exception is a compiler bug and still throws, so its stack trace is kept.
   - `readFile` moves to `lib/cli/commands.ts` with its exit. Only CLI commands need that behavior.
2. **Forget a file that failed.** `compileEntry` removes a file from `compiledFiles` when its compile throws. *Effort: tiny. Impact: high. Without it, a second test that imports the same broken helper would be reported as compiled.*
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
   - It first builds one shared import graph per group, as today. If that throws, it checks each file alone, sets the bad ones aside, and builds the graph again for the rest. Only a run with a broken file pays for this.
   - If the remaining files fail only when combined, each one gets that error. The same applies to every file in groups whose configs conflict.
   - `runTestFile` already has a block that reports `compile-failed` for `--agency-only`. Both kinds of run will use it.
   - The judge compile gets `quiet: true`.
5. **Switch the callers that need control** to `createBuildSession().compile(...)`, which `runGenerator.ts` already calls. These are `watch.ts`, `runTsTestDir`, `compileToRun` and `compileAgent`. *Effort: small. Impact: medium.*
   - Through `compileToRun`, a grader or a workflow driver that fails to compile also becomes an ordinary error. `runDriver` can then drop its `exit` listener, which exists only for this exit.
6. **Update the docs that describe the exit:** `test-cli-sandbox.md`, `splices.md`, `workflow-command.md` and `init-topsort.md`. *Effort: small.*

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
  console.error(compiled.errors.join("\n"));
}
return compiled.ok;
```

## Decisions

- **One result type.** `compileAgencyOnly` returns `{ ok, scriptPath }` or `{ ok, errors }`, and #1722 adds `CompiledToRun`, which differs only in having one `error` string. I keep the name `CompiledToRun` with the `errors` list, and delete `AgencyOnlyCompile`. `scriptPath` is `null` for a folder, so the type takes the path type as a parameter: `CompiledToRun<string | null>`.
- **Reuse `CompileClosureError`.** The issue proposed a new `CompileFailed` error. Every failure here is about a file in the import closure, and parse failures already use this class.
- **A broken file no longer stops `agency test run`.** The other files run, the broken one is listed as failed, and the command still exits 1. The issue asks for this, and `--agency-only` already does it. The cost is that you wait for the other tests before the command ends.
- **Warnings and progress lines still print from inside `BuildSession`.** Only failures become data. Moving the rest would touch far more code and fixes nothing here.
- **Left out:** the issue's "one recorder per file" step. The dropped report entries it was meant to prevent are already fixed.

## Risks and unknowns

- **More manifest writes.** An exit used to skip saving the build manifest, and now a failed build saves it. Only files that finished compiling are recorded, so this should be safe. A test covers it.
- **Stale `.js` files.** A file that compiled last week and fails today still has its old `.js`. `runTestFile` must return before running any case. A test covers it.
- **Unknown: the cost of checking files one by one** when a large suite has one broken file. Parsed files are cached. I will time it on `tests/agency` with one broken file before opening the PR.
- **Small text changes.** `agency run --agency-only` loses its `Error: ` prefix on a refusal. A workflow whose tool does not compile prints through `runDriver`, and a spawn test pins that output.

## Files, largest diff first

1. `lib/compiler/buildSession.ts`
2. `lib/cli/test.ts`
3. `lib/compiler/buildSession.test.ts`
4. `lib/cli/watch.ts` and `watch.test.ts`
5. `lib/cli/precompile.ts` and `precompile.test.ts`
6. `lib/cli/commands.ts`, `lib/cli/util.ts`, `lib/compiler/defaultSession.ts`
7. `lib/compiler/compileSandboxed.ts`, `lib/compiler/splice/runGenerator.ts`, `lib/eval/run/seed.ts`, `lib/cli/workflow/runDriver.ts`
8. `tests/agency-js/test-cli-json`, and the four docs

## Tests

- **`test-cli-json`:** a good file and a broken file give one document, with the good file run and the broken one `compile-failed`. This replaces the case that pins the empty stdout.
- **`buildSession.test.ts`, one test per kind of failure:** parse error, unknown import, `eval`, strict type error and missing file each return `errors`. This catches a site that still exits.
- **Two entries that share a broken helper both fail,** and fixing the helper makes both pass in the same session. This covers step 2.
- **Two files that fail only when combined** each get the error.
- **After a failed build, the next build compiles only what is missing.** This covers the manifest risk.
- **A broken file with an old `.js` beside it** is reported as failed and its cases do not run.
- **`runGenerator.test.ts`:** a generator that calls `eval` gives AG8008.
- **`watch.test.ts`:** a failed compile keeps the watcher alive. This replaces the test that fakes `process.exit`.
- **`agency test js`:** checked by hand with one good and one broken folder. The check above already showed it failing.

## #884: close it

The issue wanted `--agency-only` to go through `BuildSession`. The separate path still exists, but its reasons no longer hold:

- **Import support** is narrower on purpose. TypeScript, `pkg::` and splices are what the flag refuses.
- **The build cache** would not help. `resolveFreshness` turns it off for ordinary `agency run` and `agency test run` too.
- **Output beside the sources** is what #1720 may need to move away from, because an approved write can replace a compiled file before the next case runs.
- **Trust.** `BuildSession` reads `agency.json` settings and runs splices. #1711 and #1722 worked to keep both away from untrusted code, and #884 would route that code back through them.

The separate path is slower on large programs. I timed `agency run` once or twice each on programs where each file imports the next:

| Files | Ordinary | `--agency-only` |
|---|---|---|
| 5 | 1.0s | 1.1–1.2s |
| 20 | 1.1s | 1.4s |
| 40 | 1.3–1.4s | 3.5–4.6s |

If that becomes a problem, build the import graph once per program instead of once per file. That is a much smaller change than #884.

**One bug on that path needs its own small PR.** `compileAgencyOnly` writes its output through a symlink. I put a `main.js` beside `main.agency` that linked to a text file in another folder. `agency run --agency-only main.agency` overwrote the text file with compiled JavaScript. Ordinary `agency run` replaced the link and left the text file alone. So an untrusted folder can overwrite any file the person can write. The fix is to write with `writeFileAtomic`, as the ordinary compiler does, and to refuse a temporary file that already exists, since its name can be guessed. It should not wait for this plan.
