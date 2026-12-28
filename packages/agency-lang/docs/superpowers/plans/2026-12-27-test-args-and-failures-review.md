# Review: named arguments and expected errors in `.test.json`

All three bypasses in the plan are real, and the planned design closes them. The plan is not ready to build, because an untrusted folder can still run its own JavaScript in three other ways, all through the tested file's name. `expectedError` as planned can also pass on failures that come from the test runner itself.

I ran everything below with the built CLI (v0.61.2, the same commit as main) under `agency test run --agency-only --reject '*'`, unless I say otherwise. Each payload only writes a marker file in a scratch folder.

## Must fix

### 1. A file name can make the runner load planted JavaScript, and `JSON.stringify` does not stop it

Step 1 writes the import path with `JSON.stringify`. An ES module import path is a URL, so `?` and `#` end the file part and `%65` means `e`. With these files:

- `evilz.js?x.agency`, a harmless Agency program
- `evilz.js`, planted JavaScript that exports `main`
- `n.test.json` with `"sourceFile": "evilz.js?x.agency"`

the validator checks the Agency file and writes `evilz.js?x.js`. The generated file then imports `"./evilz.js?x.js"`, and Node loads `evilz.js`. The marker appeared and the case passed. `evilh.js#x.agency` and `%65vilp.agency` worked the same way. `JSON.stringify` leaves all three strings unchanged.

The same thing happens without a test file. `agency run --agency-only --reject '*' imp.agency`, where `imp.agency` imports `"./evilz.js?x.agency"`, also ran the planted file, because the compiler writes local imports the same way.

**Proposed change:**

- Import the compiled file by `pathToFileURL(compiledPath).href`. I checked that this loads the right file for a name with `?`.
- Refuse a file whose relative path contains `?`, `#` or `%` in `validateClosure`. This also closes the `agency run` route. If you want to keep this PR to the test runner, file that part as its own security issue.

### 2. A test file name that starts with `-` becomes a Node flag

`runAgencyNode` starts Node with `[...nodeFlags, evaluateFile, ...argv]`, and `evaluateFile` is a relative path. I put these in a folder:

- `--env-file=x.agency` and `--env-file=x.test.json`, whose case has `"argv": ["planted.mjs"]`
- `x.evaluate.js`, any text
- `planted.mjs`

Running `agency test run --agency-only --reject '*' .` in that folder started `planted.mjs` as the main program, and the case passed. Naming a test file with an ordinary name and `"sourceFile": "--env-file=x.agency"` worked too. The plan does not change this line.

**Proposed change:** pass `path.resolve(evaluateFile)`. An absolute path cannot be read as a flag. Do the same for the judge in `runAgencyJudge`.

### 3. The judge's generated file has the same hole, and the plan does not mention it

`judgeEvaluate.mustache` pastes `resultsFilename` between quotes, and that path is built from the tested file's name. I called `executeJudgeAsync` with a base name that contains a quote and a statement, and the statement ran. The judge's child process also gets no `--agency-only` flags, so nothing else limits it there.

`evaluate.mustache` pastes `resultsFilename` the same way. A file name with a quote and a statement ran on main through `agency test run`. Step 1 already fixes that one.

**Proposed change:** add `judgeEvaluate.mustache` to step 1. It should receive its values as one parsed JSON string and import by file URL.

### 4. `expectedError` can pass on a failure of the test runner

The plan matches stderr plus stdout whenever the child exits with an error. The generated file also exits with an error for its own checks, and its messages repeat text from the test file. This is what a scripted answer with the wrong `expectedMessage` prints today:

```
Error: Interrupt #1 message mismatch.
  Expected: "other"
  Actual: "Really?"
```

A case with `"expectedError": "Really?"` would pass on that. The same applies to an unanswered or left-over scripted answer, and to the new checks in step 2 for an unknown node or argument name. A compiled file that cannot be loaded also exits 1.

A root budget stop has the same problem. Under `agency test run --max-time 1s` the child exits 1, not 3, because the generated file does not use the CLI entry point. It prints `Guard exceeded its time budget: spent 1001 of limit 1000`. A guard inside the program returns a `Failure` that starts with the same words, so a test for the program's guard would pass when the person's budget ran out.

This table is what I observed, and what I think each should do:

| What happened | Today | Should `expectedError` match it? |
|---|---|---|
| Error thrown inside a node | exit 0, `Failure` | yes, on its `error` |
| Node returns `failure(...)` | exit 0, `Failure` | yes, on its `error` |
| Interrupt rejected | exit 0, `Failure` with `interrupt rejected` | yes, on its `error` |
| Guard in the program trips | exit 0, `Failure` | yes, on its `error` |
| Error thrown at top level | exit 1, on stderr | yes, on stderr |
| Program calls `process.exit(9)` | exit 9 | yes, on stderr |
| Interrupt nobody answered | exit 0, a list of interrupts | no. Say that the run paused |
| Wrong or left-over scripted answer | exit 1 | no |
| Unknown node or argument | exit 1 | no |
| Root budget stop | exit 1 | no |
| Timeout or suite abort | killed | no |

**Proposed change:**

- Have the generated file report which of these happened in the results file. A failed runner check and a root budget stop then fail the case whatever text it expects.
- For a child that exits with an error, match stderr only. Node prints an uncaught error there. A program that prints `times must be positive` to stdout and then throws `kaboom from js` passes under the plan and fails under this rule. This removes most of the plan's first risk.

With those two changes, one substring rule is enough. The exit code and the `Failure` flag do not need their own fields.

### 5. Refuse an empty `expectedError`

Every text contains the empty string, so `"expectedError": ""` would match any failure. The plan does not mention this. Use `.min(1)`, as `expectedMessage` does. `expectedCompileError` accepts an empty string today, and no tracked file uses one, so it can get the same rule.

## Should fix

### 6. Split the PR: security first

The security fix should ship alone. It is urgent, a reviewer has to check it line by line, and findings 1 to 3 make it larger. None of it depends on #656.

- **PR 1:** steps 1, 2 and 4, findings 1 to 3, and the schema change that accepts `args` and limits `input` to JSON values. `args` belongs here because the refusal message for `input` tells people to use it, and because step 2 checks its names.
- **PR 2:** `agency test fixtures`, the migration, `expectedError`, and the docs for both.

Open PR 2 from main after PR 1 merges, so they are not stacked.

### 7. Put the binding and the interrupt loop in a typed file

The plan adds name checks, count checks and argument mapping to a mustache template. Nothing typechecks that code. `resolveNodeCallArgs` in `lib/runtime/ipc.ts` already maps names to positions for `run()`, so this would also be a second copy.

I suggest the generated file only imports the compiled module and one function by file URL, and calls it:

```ts
import * as compiled from "file:///…/foo.js";
import { runTestCase } from "file:///…/dist/lib/runtime/runTestCase.js";
await runTestCase(compiled, JSON.parse("…"));
```

It has to import by file URL. The generated file sometimes lives in a temp folder, where `agency-lang` cannot be found by name. Static imports also avoid a dynamic import.

### 8. Say how names become positions, and decide what `std::agency` does with an unknown name

The plan uses the compiled `__<node>NodeParams` list at run time. That is the right source, because it also works with `distDir`. I checked each kind of parameter by calling compiled nodes the way the plan would:

- **Defaults:** an omitted name must be passed as `undefined`. Then the default applies, including for a middle parameter, and `null` stays `null`. If a caller passes an array with `undefined` in it, JSON turns that into `null` and the default is lost. `runAgencyAgent` does produce such arguments, so it must pass an object.
- **`!` parameters:** a wrong type or a missing value returns a `Failure` such as `Argument "n" of main must be number, but received null.` `expectedError` can match it.
- **Variadic parameters and aliases:** the parser refuses both on a node. Nothing to do.
- **Block parameters:** a node can declare one, but JSON cannot supply a block. The parameter gets no value, as with `run()`.
- **Functions:** a `def` has no parameter list, so step 2 reports it as not a node. No tracked case names a function.
- **Names such as `constructor`:** look names up with `Object.hasOwn`. For a node `main(constructor: string)` and `args` of `{}`, a plain lookup passed JavaScript's built-in `Object` function.

`test()` in `std::agency` ignores an unknown name. I passed `{ typo: 1 }` to `main(n: number = 5)`, and the case passed with the default. The same file would be an error under `agency test`. The plan should either share the check or say that the two differ. I would share it, and mention the change to `run()` in the PR.

### 9. The plan understates what the options object allows

It is not only `policy`. `"input": "{\"logFile\": \"MARKER_LOG.jsonl\"}"` wrote that file under `--reject '*'`. The security test should state the rule, that no value from a test file reaches the options, and check more than one key.

The options object is the last parameter of every compiled node function. That is the public API for TypeScript callers, so the fix belongs in the test runner and not in the compiler. The other entry points are safe:

- `agency run` passes no arguments to the node. They go to `std::args`.
- `agency serve` and the agent server call `__invokeNodeForServe` with an object by name.
- `run()` builds exactly one value per parameter and passes its own options object after them.

The test runner should do what `run()` does. One value per parameter followed by an explicit options object leaves no position for an extra value.

### 10. Some docs would be wrong after this change

The plan's list is missing these:

- `docs/dev/stdlib/toolbox.md`, near line 501, says `agency test` refuses a left-over `tool.test.json` because `args` is sandbox-only. After this change `agency test` runs it.
- `docs/dev/security/roadmap.md` should record these holes and which are closed.
- The comments on `input` in `lib/testFormat/schema.ts`.

`docs/site/guide/testing.md` is on the list. It says `input` is required, which is already false.

### 11. `--check-capabilities` needs a sentence

Today a child that exits with an error returns before the capability log is read. If `expectedError` accepts that exit, the case passes without the check the person asked for. The plan says the flag works "as before". It should say the log is checked in both outcomes.

### 12. The migration needs a way to check it

Running a throwaway script and not committing it is right for 28 files. Its own commit helps only until the squash merge, so a reviewer needs two more things:

- **Edit only the `input` text.** 11 of the 28 files are not formatted the way `JSON.stringify(file, null, 2)` writes them, for example `matchExpression.test.json`. Parsing and rewriting those would change lines that have nothing to do with arguments.
- **Prove it.** The script should check that the new `args`, put in parameter order, equal the old values, and that the rest of the parsed file is the same. Paste the script and its output into the PR description.

Keep one tracked case that uses a non-empty `input`, or the format the plan promises to keep has no end-to-end test.

## Tests

The three attack tests fail on main. So would the `args` tests, the `expectedError` tests and the refusal of an `input` expression. The "`input` with JSON accepted" test passes on main, which is right for a compatibility test.

Add these:

- A source file named with `?`, one with `#`, and one with `%65`, each beside planted JavaScript. All fail on main.
- A source file whose name starts with `--env-file=`. Fails on main.
- A file name with a quote and a statement, once through `agency test run` and once through the judge's generated file. Both fail on main.
- An options object with `logFile`. Fails on main.
- A control for the attack tests: the same program with ordinary arguments passes under the same flags. Without it, a broken fixture looks like a pass.
- `expectedError` with a wrong `expectedMessage`, a left-over scripted answer, an unknown node, a budget stop, an unanswered interrupt, and text that appears only on stdout. Each must fail the case.
- `expectedError` with `--check-capabilities`.

The attack tests in `test-cli-agency-only` only write markers, so a failure is harmless.

## Checked and correct

- **The three bypasses.** An expression in `input` wrote its marker. So did a crafted `nodeName`. With `{"policy": …}` as `input`, `write()` wrote its file. The same case without `input` had the write rejected.
- **Counts.** 1,330 files, and 66 cases with arguments in 28 files. All 66 are lists of JSON values, none has more values than the node has parameters, and every `nodeName` in the tracked cases is a node in its source file. One case has fewer: `partial` in `node-param-defaults.test.json`.
- **All 1,330 files parse** under today's full schema, including those in `lib/agents`, so widening the audit is safe.
- **Thrown errors.** One inside a node returns a `Failure` and exits 0. One at top level exits 1.
- **`Resume desync`.** `flag && asks(first())` with one approval produces it today. It arrives as a `Failure`, so the planned test works.
- **`tool.test.json`.** Its `args` has the same meaning as the plan's: an object by parameter name.
- **Eval.** `agency eval` reads the format through `parseTestFileEvalHarness`, which builds on the full schema, so `args` works there. The refusal of `expectedError` must come before that function reads `evaluationCriteria`, which will be optional. The `input` field in an eval's own `test.json` is a different format and does not change.
- **The `--json` report.** Reusing the `input` text field is right, because the report schema refuses unknown fields. No JSON schema file or agent prompt in the repo teaches the old format.
- **Other text from the test file.** `llmMocks` and `fetchMocks` travel as JSON in an environment variable and a temp file. `description` is only printed. `fixture.json` is only compared. `argv` comes after the script path, so it is safe once finding 2 is fixed. Scripted answers are written as JSON today, which I found no way to escape.
- **Repo rules.** The plan needs no dynamic import, map, set or interface. `args` and `expectedError` match names already in use.

One separate thing to file: `returnFile` in `fetchMocks` accepted `../outside.txt`, a path outside the test's folder, under `--reject '*'`. No JavaScript runs, but the file is read with no approval.
