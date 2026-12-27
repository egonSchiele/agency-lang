# Named arguments and expected errors in `.test.json`

Issues: #881 and #656. Two PRs, each based on main:

- **PR 1, the security fix (#881).** Merged as #1742. Text from a `.test.json`, and the name of a file, can run JavaScript under `--agency-only --reject '*'`. After this PR they are only data. Built on the branch `test-input-as-data`.
- **PR 2, the rest (#881 and #656).** Cases can say "this run should fail with error X". The files that pass arguments move to the new `args` form. Planned here, to be opened after PR 1 merges.

The first version of this plan was reviewed in `2026-12-27-test-args-and-failures-review.md`. I reproduced all five must-fix findings and rejected none.

## What is true today (v0.61.2)

I ran each of these with the built CLI under `--agency-only --reject '*'`. "Ran" means a planted payload wrote its marker file.

| What the untrusted folder holds | Result |
|---|---|
| A JavaScript expression in `input` | ran |
| A crafted `nodeName` | ran |
| `{"policy": …}` as `input` for a node with no parameters | replaced the policy, and `write()` wrote its file |
| `{"logFile": …, "config": …}` the same way | wrote a log file |
| A tested file called `x.js?y.agency`, `x.js#y.agency` or `%78.agency`, beside a planted `x.js` | ran |
| A tested file called `--env-file=x.agency`, with `argv: ["planted.mjs"]` | ran |
| A tested file whose name holds a quote and a statement | ran |
| The same kind of name, through the LLM judge | ran |

The file-name problem also reaches `agency run`, when a program imports a file. The review found `"./x.js?y.agency"`. I found six more import paths that ran planted JavaScript:

| Import | What Node loaded |
|---|---|
| `"helper.agency"` | the package `node_modules/helper.js` |
| `"#x.agency"` | whatever `imports` in the folder's `package.json` names |
| `"./x?/../ok.agency"` | the file `x`, although the checked file has the clean name `ok.agency` |
| `"./x\..\y.agency"` | `y.js`, because a URL treats `\` as `/` |
| `"./x<tab>y.agency"` | `xy.js`, because a URL drops tabs |
| `"data:text/javascript,…//x.agency"` | the JavaScript in the path itself |

So a list of three refused characters is not enough. PR 1 asks the question directly: would Node load the file that the validator read?

Other facts both PRs rely on:

- **`agency test` refuses `args`**, and `testFile()` in `std::agency` accepts only `args`. So `agency test` cannot run the `tool.test.json` that `std::toolbox` ships with each tool.
- **#656 is partly out of date.** An error thrown inside a node no longer crashes the run. The node returns a `Failure` and the process exits 0. An error thrown by top-level code still exits 1.
- **Every tracked `input` is already JSON.** There are 1,330 files with 3,492 cases. 66 cases in 28 files pass arguments.

## PR 1: test files and file names are data

### Steps

1. **One small generated script** (medium effort, high impact). `evaluate.mustache` imports the compiled program and `runNodeCall`, and calls it with one parsed JSON string. The judge uses the same script, so `judgeEvaluate.mustache` is deleted.
2. **`lib/cli/nodeCall.ts`** (medium, high). Typed code that checks the call, calls the node, and answers its interrupts. It stops with an error for a name that is not a node, an argument the node does not take, or too many values. It always passes an explicit options object, so an argument cannot land there.
3. **Callers pass values** (small, medium). `hasArgs` and `argsString` become `args`, an object by name or a list by position. This covers the eval runner, optimizer, workflow driver, `runAgencyAgent` and `agency test fixtures`.
4. **Schema** (small, high). `args` is accepted. `input` must be JSON values separated by commas. Anything else is refused with a message that says to use `args`. So is a case with both.
5. **Absolute script paths** (small, high). Node cannot read an absolute path as a flag.
6. **The validator refuses a path Node would load as another file** (small, high). It compares the file it resolved with the file the URL names. A local import has to start with `./` or `../`. Spaces and accented letters stay allowed.

### What each `{{{` receives

A `{{{x}}}` in a template is pasted without escaping. These are all of them in the templates the test runner and the judge use.

| Template | Before | After |
|---|---|---|
| `evaluate.mustache` | `nodeName`, `filename`, `args`, `interruptHandlersJSON`, `resultsFilename` | `programUrl` and `runnerUrl` (file URLs), `callJson` (one JSON string). Each is written by `JSON.stringify`. |
| `judgeEvaluate.mustache` | `judgeFilename`, `actualOutput`, `expectedOutput`, `judgePrompt`, `interruptHandlersJSON`, `resultsFilename` | deleted |

The other CLI templates with `{{{` are for `serve`, coverage, deploy and optimize reports. `--coverage` is already refused under `--agency-only`.

### Decisions

- **`input` stays, for JSON values only.** Refusing it would change 1,265 files, nearly all to delete `"input": ""`.
- **The `--json` report keeps its shape.** Its `input` text shows the JSON of `args`. The report schema refuses unknown fields, so a new one would break older readers.
- **The path check applies to everything `validateClosure` checks**, which includes programs an agent compiles with `std::agency`. An import written `"helper.agency"` is now refused there with a message that says to add `./`.
- **`run()` still ignores an argument name the node does not have.** `agency test` now refuses one. PR 2 makes them agree.

### What merged differently

- #1731 merged first. The evaluate script now goes through `writeEvaluateScript`, which refuses a symlink.
- `agency test fixtures` already writes `args`, so PR 2 has nothing to do there.

### Tests

- `tests/agency-js/test-cli-agency-only/injected.mjs` runs each payload above, except the judge's, through the real command. It has four controls that pass ordinary arguments and imports. On main every payload writes its marker.
- Unit tests cover `runNodeCall`, the script text, the judge with a hostile file name, the schema, and the validator.
- The 28 files that pass arguments run unchanged.

## PR 2: `expectedError` and the migration

Changes made while building it:

- **A rejected interrupt has to be named.** It counts only when `expectedError` contains `interrupt rejected`. The runtime marks such a failure with `rejected: true`, and the runner looks for the words too, for a program that puts the rejection in its own error.
- **Errors thrown in the program are matched on their message.** The child catches them and reports them. Only a process that stops outside the call is matched on stderr.
- **27 files migrated, not 28.** `node-param-defaults.test.json` stays on `input`, with 2 cases, to keep that form tested.
- **The matching code is not shared with `expectedCompileError`.** The two agree on one line, `text.includes(expected)`, and differ in everything around it.
- **#1743** reports a file that does not compile as `compile-failed`. `expectedError` never applies to such a file.

```json
{
  "nodeName": "greet",
  "args": { "name": "Ada", "times": -1 },
  "expectedError": "times must be positive"
}
```

A case has either `expectedError`, or `expectedOutput` with `evaluationCriteria`. Having both is an error, and so is having neither.

### Steps

1. **The results file says how the run ended** (medium, high). Matching error text alone is unsafe, because the runner's own errors repeat text from the test file. `Interrupt #1 message mismatch. Expected: "other" Actual: "Really?"` would satisfy `"expectedError": "Really?"`.
2. **Add `expectedError`** (medium, high), a substring match by the rule below. Empty strings are refused, and `expectedCompileError` gets the same check, because an empty string matches any failure.
3. **`--check-capabilities`** (small, medium). The capability log is read in both outcomes. Today a child that exits with an error returns before it is read.
4. **`run()` refuses an unknown argument name** (small, medium), by sharing `bindNodeArgs`. This changes `test()` and `run()` in `std::agency`, so the PR has to say so.
5. **Migrate the 28 files** (small, low). A throwaway script edits only the `input` text, because 11 of the files are not formatted the way `JSON.stringify` writes them. It checks that the new `args`, in parameter order, equal the old values, and that nothing else changed. The script and its output go in the PR description. One case keeps a non-empty `input`.
6. **`std::toolbox`** (small, medium). A test runs one `tool.test.json` with both `agency test` and `testFile()`.
7. **Docs** (small, medium): `docs/misc/TESTING.md`, `docs/site/guide/testing.md`, `docs/dev/stdlib/std-agency-test.md`.

| What happened | Does `expectedError` match it? |
|---|---|
| The node threw, returned `failure(...)`, or hit a guard in the program | yes, on the error's message |
| An interrupt was rejected | only when the text contains `interrupt rejected` |
| Top-level Agency code threw | yes, on the error's message |
| Imported JavaScript threw while loading, or the program called `process.exit(9)` | yes, on stderr only |
| An interrupt nobody answered | no. The message says the run paused |
| A wrong or left-over scripted answer, an unknown node, an unknown argument | no |
| The `--max-cost` or `--max-time` budget ran out | no |
| Timeout or suite abort | no |

Stdout is not searched. Otherwise a program that prints the expected text and then fails for another reason would pass.

### Tests

- Each row of the table, with the "no" rows failing the case.
- Expected text that appears only on stdout fails the case.
- `Resume desync`, the test #656 asked for: `flag && asks(first())`, where `asks` pauses, with one scripted approval.
- `expectedError` with `--check-capabilities`.

### The schema

Both fields are optional in one case shape, and a check after parsing requires the right combination. zod keeps its per-field messages this way.

## Left open by both

- `returnFile` in `fetchMocks` reads a file outside the test's folder with no approval (#1736).
- #1720: a case can overwrite its own compiled file while it runs.
