# Running tests and programs under a policy and an Agency-only closure

`agency test run` and `agency run` share three flags that, together, let the
harness run code it does not trust: an agent's solution in an eval, or any
`.agency` file someone else wrote.

| Flag | What it guarantees | Where it lives |
|---|---|---|
| `--policy <name\|path>`, `--approve <effects>`, `--reject <effects>` | A root interrupt handler the caller chose, installed before the entry node's body runs. A reject from it wins over the tested code's own `with approve`. | `lib/cli/childEnv.ts` for every CLI spawner. `installRunPolicyHandler` in `lib/runtime/runPolicyHandler.ts` reads `AGENCY_RUN_POLICY`, and `lib/runtime/node.ts` calls it at the root. |
| `--max-cost <dollars>`, `--max-time <duration>` | The root budget, per process (so per test case). `llm()` is not an interrupt; this is what bounds it. | same files. `installRootBudget` in `lib/runtime/rootBudget.ts` reads `AGENCY_MAX_COST` and `AGENCY_MAX_TIME`. |
| `--agency-only` | The import closure is Agency source plus `std::` and nothing else: no TypeScript/JavaScript, Node built-ins, `pkg::` packages, compile-time splices, absolute imports, or symlinks. Compiled from a private mirror of the validated bytes and written beside the sources as `<name>.js`, like a normal compile. Anything the person's policy does not decide goes to the person. | `compileAgencyOnly` in `lib/compiler/compileSandboxed.ts`, over `validateClosure` in `lib/compiler/closureValidator.ts`. The policy rules are added by `resolveRunPolicy` in `lib/cli/runPolicy.ts`. |
| `--json` (test only) | Exactly one JSON document on stdout (`lib/cli/testReport.ts`, version 1); every human line on stderr (`lib/cli/testOutput.ts`). | `lib/cli/test.ts` |

`--reject '*'` is a reject-everything policy: the policy's catch-all key is
the literal `"*"` (`lib/runtime/policy.ts`), and `--reject` writes a rule
under each name it is given.

## What `--agency-only` does to the policy

Under `--agency-only`, anything the person's policy does not decide goes to
the person. `resolveRunPolicy` lays the policy from `--policy`, `--approve`
and `--reject` over a base with two rules:

```json
{
  "*": [
    { "action": "propagate" },
    { "match": { "from.connection": "*" }, "action": "propagate" }
  ]
}
```

The matcher tries the rules under an interrupt's own effect, then the rules
under `"*"`, each in order (`checkPolicyExplicit` in
`lib/runtime/policy.ts`). The two rules are last under `"*"`, so they are
reached only when no rule of the person's matched. A propagate from the root
handler outranks an approve from any other handler, so a `with approve` in
the program settles nothing the person's policy left open. The second rule is
for interrupts another agent sent back, which a rule with no `from.` key
never matches.

`run`, `resume`, `debug` and `test run` take the flag, and each passes it to
`resolveRunPolicy`.

With no `--interactive` and no `--wait-for-response`, an interrupt sent to
the person is rejected and the program carries on. So `agency run
--agency-only prog.agency` with no policy flag exits with the program's own
code, where a run with no policy at all prints "was not handled" and exits 1.

In `agency test run --agency-only`, a scripted `approve` or `resolve` in the
`.test.json` is used up, its `expectedMessage` is checked, and the interrupt
is rejected (`runAgencyNode` in `lib/cli/util.ts`, applied in
`lib/cli/nodeCall.ts`). Whoever wrote the test file could be
the code under test. `test()` in `std::agency` has the same rule under
`sandbox.unansweredChildInterrupts`. A scripted `reject` still rejects. To
let a tested file perform an effect, approve it with `--approve` or
`--policy`.

Limits:

- Code at the top level of a file cannot pause. An effect there that the
  policy does not decide fails with "Cannot create checkpoint: no current
  node id".
- An interrupt another agent raised, relayed through a child process, has no
  connection id, so no policy rule matches it.

## What keeps JavaScript beside the program from running

The untrusted folder can hold more than Agency source. Under `--agency-only`:

- **A planted `agency-lang` package is not loaded.** Generated code imports
  `agency-lang/runtime` and others by name. Node would look for them beside the
  program first, so a `node_modules/agency-lang` folder there, or a
  `package.json` with that name, would run in place of the real package. The
  resolver in `lib/cli/runShim` looks only in the install. Without the flag it
  is a fallback, so a project keeps using its own version.
- **`distDir` in `agency.json` is ignored.** It names a folder of compiled
  JavaScript, which nothing has checked (`runAgencyNode` for `agency test`,
  `compileChoice` for `agency debug`).
- **`client.providerModules` in `agency.json` is ignored.** It names JavaScript
  files that load before any handler exists. The program is compiled with no
  settings from an `agency.json`, including one passed with `-c`
  (`compileValidatedClosure`). `compileToRun` in `lib/cli/commands.ts` picks
  the compiler for a program that is about to run. To use a provider module,
  set `AGENCY_PROVIDER_MODULES` in the environment.
- **An `expectedCompileError` file is compiled in the sandbox too.** A plain
  `agency compile` would read the folder's `agency.json`, run splice
  generators, and write a `.js` for each imported file. A splice is refused
  with "contains a compile-time splice", so expect that text and not an
  `AG80xx` code.
- **`--coverage` needs `--collect-only`.** The report compiles each file with
  the folder's `agency.json` and imports it into the CLI's own process.

## Test files and file names are data

`agency test` writes a small script for each case and runs it with Node. The
script comes from `lib/templates/cli/evaluate.mustache`, and holds three
values: the address of the compiled program, the address of
`lib/cli/nodeCall.js`, and one string of JSON with everything the case says.
Each is written by `JSON.stringify`, so no text from a test file is read as
JavaScript. The LLM judge runs through the same script. Do not add a value to
that template: add a field to `NodeCall`.

`runNodeCall` then checks the case against the compiled program:

- The node has to be one the compiler listed. Each compiled node has an export
  with its parameter names, such as `__mainNodeParams`.
- Each argument needs a parameter (`bindNodeArgs` in
  `lib/runtime/nodeArgs.ts`, which `run()` uses too). A compiled node takes its options, such as
  the run's policy, after its own parameters. An extra argument used to land
  there, so `"input": "{\"policy\": …}"` replaced the person's policy.

File names need care too, because Node reads an import path as a URL. In
`./evil.js?x.js` it takes `?x.js` as a query and loads `evil.js`, which
nothing checked. So `--agency-only` refuses an import, or an entry file, when
Node would load a different file from the one the validator read
(`nodeLoadsSameFile` in `lib/compiler/closureValidator.ts`). In practice:

- an import of a local file starts with `./` or `../`. Without that, Node
  looks in `node_modules`
- file names have no `?`, `#`, `%`, backslash or control character

Spaces and accented letters are fine. The script's own path is passed to Node
as an absolute path, so a file called `--env-file=x.agency` is not read as a
flag.

The payloads that used to work are in
`tests/agency-js/test-cli-agency-only/injected.mjs`.

## What stops a write from leaving the folder

These commands write files beside the program:

- the compiled `<name>.js` of the program and of each file it imports
- for each case of `agency test`, `<name>.evaluate.js` and `<name>.evaluate.json`
- for an LLM judge, `<name>.judge_evaluate.js` and `<name>.judge_evaluate.json`

The folder could already hold a symlink with one of those names, leading to any
file you can write. Such a name is refused, and the error says which file it
was. `compileAgencyOnly` checks every compiled file before it writes the first.
`writeEvaluateScript` in `lib/cli/util.ts` checks the other four, with or without
the flag. Both use the write in `lib/host/node/nodeFiles.ts` that the standard
library uses (`docs/dev/stdlib/contained-files.md`).

## Programs the program starts

A program can compile and run another with `std::agency`. Child programs get
the same checks as their parent: the name checks when they compile, and the
Node flag `--disallow-code-generation-from-strings` when they run. `run()`
refuses a compiled record that changed since `compile` returned it, so editing
one does not get around them (`docs/dev/runtime/checkpoint-integrity.md`,
"Compiled programs"). `std::run` asks first, and an approved one is not
contained.

`lib/runtime/agencyOnly.ts` holds the setting for the process. It reads
`AGENCY_ONLY` as it loads, and it can turn on and never off.
`buildForkOptions` gives the setting to each child process.

`setEnv` refuses `AGENCY_ONLY`, and every other name in `PROTECTED_VARIABLES` (`lib/constants.ts`):
the ones that hold the policy, the budget, and the home folders, and the ones
that load code, such as `NODE_OPTIONS`. `PATH` is not on the list, so an
approved `setEnv` can still change which program a later shell command starts.

A program started with `spawn` runs under `--agency-only` too, with the policy
its caller gave it.

`agency debug` runs the program in the CLI's own process, which has already
started, so the program itself does not get the Node flag. Its child programs
do.

## The note when a run cannot ask

A run with a policy, no `--interactive` and no `--wait-for-response` rejects
every interrupt that reaches the person. The first time, it prints one line
on stderr that names the effect and the two flags (`notingTheFirst` in
`lib/runtime/cliInterruptResolution.ts`). This holds for every policy run,
with or without `--agency-only`. A rule that rejects or approves settles
inside the handler chain and prints nothing, so `--reject '*'` prints no
note. A run with no policy at all keeps "was not handled" and exit 1.

## Why the two flags together are the safety argument

> These flags reduce attack surface; they are **not yet a complete sandbox**.
> The bind-check is defense in depth (a runtime-computed property key slips
> past it), and the containment layers that close the remaining gaps are
> tracked in `docs/dev/security/roadmap.md` (A1). Do not treat `--agency-only`
> as sufficient to run fully untrusted code on its own yet.


- With `--agency-only`, every effect the code can perform is an interrupt,
  and the JS-globals bind-check refuses the compiled-to-JavaScript escapes
  that would otherwise bypass interrupts entirely (`process`, `fetch`,
  `eval`, `new Function`, the `.constructor` walk, tag arguments, default
  values). See `docs/dev/compiler/agency-only-bound-names.md`. That check is
  defense in depth, not the whole boundary: a runtime-computed property key
  gets through it, so the backstop for code-from-strings is layer 2 in
  `docs/dev/security/roadmap.md` (A1). There is no other way to touch the
  world from pure Agency once those hold.
- With `--agency-only` alone, each of those interrupts goes to the person,
  as the section above describes.
- With `--reject '*'`, the root handler rejects each of those interrupts.
  The handler chain resolves reject over approve (`lib/runtime/interrupts.ts`,
  "reject > propagate > approve > noResponse"; pinned by
  `tests/agency/connector-core.agency`), so an inline `with approve` in the
  tested code is a vote that loses.
- Top-level code (static initializers, top-level callbacks) runs under the
  same root handler, which installs before any user code (#966,
  `initFreshExecCtx` in `lib/runtime/node.ts`). A top-level raise the chain
  does not settle fails instead of pausing: there is no node frame to
  checkpoint, and the runtime throws "Cannot create checkpoint: no current
  node id".
- A `std::run` subprocess the tested code launches forwards its interrupts
  to this root chain and installs no policy of its own.
- What is not covered: CPU inside the time limit, and reads of files the
  scratch directory already contains.

## Environment discipline

The policy, the budget, and `--agency-only` reach the child as env vars
(`AGENCY_RUN_POLICY`, `AGENCY_RUN_POLICY_INTERACTIVE`, `AGENCY_MAX_COST`,
`AGENCY_MAX_TIME`, `AGENCY_ONLY`), read by `installRunPolicyHandler`,
`installRootBudget`, and `lib/runtime/agencyOnly.ts` in the runtime. One
function writes them: `withRootCarriers` in `lib/cli/childEnv.ts`, used by
`agency run`, `agency agent`, and the test runner. It deletes them all from
the inherited environment and sets only what this invocation's flags
resolved, so a child's behavior never comes from a parent shell or an outer
`agency run --policy`.

## Things that are easy to get wrong

- The flags go after `agency test run`, not after `agency test`:
  `agency test run --reject '*' x.test.json`. `run` is the default
  subcommand and owns these options, so the parser refuses
  `agency test --reject …`, the same way it already refused `--shard` there.
- Under `--agency-only` a refusal is a **file failure**, not a process exit:
  the file's cases are reported failed with the diagnostics, the suite goes
  on, and the command exits 1 at the end. "The agent's code does not compile"
  is an ordinary grading outcome. The exit code follows `filesFailed` as
  well as `failed`, so a refused file that declared no cases still fails
  the command.
- Without `--agency-only`, sources are compiled by the shared precompile
  pass (`lib/cli/precompile.ts`), which goes through `BuildSession` and
  calls `process.exit(1)` on a parse or type error. Under `--json` that
  means **no document at all**: exit 1, diagnostics on stderr, empty
  stdout. A consumer must treat a missing document as a failure, and the
  eval grader does. The document is only guaranteed for invocations that
  reach the run phase. Lifting this needs a non-exiting `BuildSession`, which is
  a separate change.
- `--json` refuses `--coverage` unless `--collect-only` is also given: the
  coverage report prints to stdout, which `--json` reserves for the document.
- A suite abort keeps every file and case in the document. Ctrl+C and the
  30-minute suite ceiling are both aborts. Files that never started are `aborted` with no cases,
  unrun cases in the interrupted file are `aborted`, and an aborted file
  counts in `filesFailed`, so the command exits 1.

Tests: `tests/agency-js/test-cli-policy`, `test-cli-agency-only`,
`test-cli-json`, each with a positive control, plus the unit suites beside
each file.
