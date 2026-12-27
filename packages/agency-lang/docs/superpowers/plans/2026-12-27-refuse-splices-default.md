# Refuse splices by default when checking code

**Problem.** `agency tc host.agency` runs the generator behind every `$( ... )` in the file, so checking code someone else wrote also executes it. **Fix.** `prepareProgram` refuses splices unless its caller opts in. Builds opt in, and so does the editor for now. The refusal is the one `--refuse-splices` already gives (AG8016).

This is the first half of issue #995. The second half, running generators through a sandboxed compile, is not in this plan. The PR says "Part of #995" and the issue stays open.

The paths this closes are the ones an agent can reach with nobody asked. The `recommended` policy approves `agency tc`, and `typecheckFile()` asks only for `std::read`.

## What each command does

I ran each command on v0.61.2 against this file, and watched for the child process that runs a generator:

```ts
// host.agency
import { makeGreeter } from "./gen.agency"

$( makeGreeter() )

node main() {
  const g: Greeting = greet()   // both names come from the generator
  print(g)
}
```

| Command | Today | After |
| --- | --- | --- |
| `tc`, `typecheck` | **Runs the generator**, then checks the file | AG8016 at the splice, exit 1, that file is not checked. Other files still are. Same output as `tc --refuse-splices` today |
| `lsp`, and the `agency mcp` editor tools | **Runs the generator**, again after each generator edit, with a 3-second limit | No change in this PR. See "For the owner to read before merge" |
| `interrupts` | **Runs the generator** | Prints AG8016 as a warning, then "the list below may be missing interrupt sites", then the list |
| `typecheck()`, `typecheckFile()`, `getEffects()` in `std::agency` | **Runs the generator**. `typecheckFile` asks only for `std::read`, and `run --refuse-splices` does not stop it | Returns a failure with the AG8016 message |
| `fmt`, `ast`, `preprocess`, `doc`, `lint`, `diagnostics`, `literate`, `policy gen` | Does not run it. `fmt` prints `$( makeGreeter() )` as written | No change |
| `compile`, `run`, `pack` | Runs it | No change |
| `test`, `debug`, `resume`, `serve`, `remote deploy`, `coverage report` | Compiles the program, so runs it (read from the code, not run) | No change |

The issue and roadmap A3 say `ast`, `fmt`, `doc`, and `preprocess` run generators. They do not on current main. The PR corrects the roadmap.

`compile` and the commands below it in the table build a program in order to execute it, so refusing the generator would protect nothing. `coverage report` looks like inspection, but it imports the compiled file, which runs that file's top-level code. `--refuse-splices` still works on `compile`, `run`, and `test run`.

## Steps

1. **Refuse by default in `prepareProgram`.** Add `refuseSplices?: boolean` to `PrepareOptions`, default true. When it is true, `expandSplices` gets `{ ...config, refuseSplices: true }`. When it is false, the config decides, as today. Two callers pass `false`: `compileSource`, and `runDiagnostics`, which serves both `lsp` and `agency mcp`. `BuildSession` calls `expandSplices` itself and does not change. This one step fixes `tc`, `interrupts`, and `std::agency`. *Effort: small. Impact: high.*
2. **Say what to do next.** AG8016 becomes: "`host.agency` contains a splice, and `makeGreeter` was not run. `agency compile --strict` runs it and type checks the file." Rewrite the `agency explain` text to match, because it says to drop `--refuse-splices`. *Effort: small. Impact: medium.*
3. **Keep `tc --refuse-splices` as a hidden option that does nothing**, so scripts that pass it still work. *Effort: tiny. Impact: low.*
4. **Docs.** *Effort: small. Impact: medium.*

## Decisions

**`tc` gets no `--allow-splices` flag.** The `recommended` policy approves `agency tc` with any arguments after it. I checked: it approves `["tc", "--allow-splices", "x.agency"]`, so an agent could add the flag and run the generator with nobody asked. A policy rule matches arguments by position, so it cannot exclude a flag that may appear anywhere. `agency compile --strict` already runs the generator and reports the same type errors, and the same policy sends it to the user.

**`agency.json` cannot turn generators back on.** `"refuseSplices": false` has no effect on `tc`, `interrupts`, or `std::agency`. Otherwise a cloned repository could opt itself in.

**`tc` fails instead of warning.** It did not check the file, so exit 0 would be wrong.

**`interrupts` keeps going**, because it already warns that its list is incomplete.

## Who has to change what

Only people whose own files contain a `$( ... )`:

- **A script that runs `agency tc src/`** now exits 1 if a file in `src/` has a splice. Use `agency compile --strict src/`, which also writes `.js` files. It does not accept `import test`, so a test file that has both a splice and `import test` can no longer be type checked on its own.
- **A program that calls `typecheckFile()`** on such a file gets a failure instead of a report. `typecheck()` and `getEffects()` do the same for source text that contains a splice. The coding agent is one such caller. It can run `agency compile --strict` in the shell, which asks first.
- **A TypeScript program that calls `typeCheckSource` or `getEffectsFromSource`** from `agency-lang/compiler` gets a thrown error.

A file that only imports from a file with a splice is not affected in `tc`. The PR description lists these changes for the changelog.

**This repo's own CI needs no change.** I searched the workflows, makefiles, package scripts, and tests:

- The `typecheck` workflow runs `tsc`. No workflow, makefile, or package script runs `agency tc`.
- The tests that run `agency typecheck` or call `typecheck()`, `typecheckFile()`, or `getEffects()` use files and strings with no splice. The one exception is `typecheckRefusesSplices.test.ts`, listed under Tests.
- `make fixtures` runs the `interrupts` analysis on five fixtures, none with a splice.
- Every other `.agency` file with a splice is under `tests/agency`. Those are compiled by `agency test`, which still runs generators.

## For the owner to read before merge

The PR is not merged until the owner has read this section.

**(a) The editor still runs generators.** Opening a file that contains a `$( ... )` runs its generator, including in a repository you just cloned. The `agency mcp` tools do the same when a coding agent asks for diagnostics or a hover. There are two ways to close this:

1. Refuse always. A file with a splice shows AG8016 and is never type checked in the editor. We would also hide the false "Function 'greet' is not defined" errors that follow a refusal, and delete the 3-second limit.
2. Refuse by default, and add `agency lsp --allow-splices` for people who write splices. No built-in policy except `approve-all` approves `lsp`, so an agent cannot add the flag unasked. The VS Code extension always puts `lsp` last on the command line, so it needs a new setting. That setting must be ignored in a workspace's own settings file, or a cloned repository could turn it on. `agency mcp` would refuse.

I recommend option 2, as a separate PR. It protects someone opening a cloned repository, and splice authors keep type checking in the editor.

**(b) `agency tc src/` now exits 1 when a file in `src/` contains a splice.** Run `agency compile --strict src/` instead. It runs the generators, reports type errors, and also writes `.js` files.

## Risks and unknowns

- `BuildSession` and `prepareProgram` have opposite defaults. A future inspection command built on `BuildSession` would run generators. `splices.md` will say so.
- `getEffects(source)` on text whose generator could not be found used to return a list without the generated names. It now fails. I think that is better, since the old list was short with no warning.
- The plan for #968 covers `agency test run --agency-only` with `expectedCompileError`. This plan does not touch the test runner.

## Files, largest diff first

- `docs/dev/language/splices.md`: the "Typechecking runs your generator", "Every path that must expand", "Declining generator execution", and "Blast radius" sections
- `lib/compiler/typecheckRefusesSplices.test.ts`, `lib/compiler/prepareProgram.test.ts`, and one new test each for `interrupts` and the editor
- `lib/compiler/prepareProgram.ts`, and comments in `lib/compiler/typecheck.ts`
- `lib/typeChecker/diagnostics.ts`, `lib/typeChecker/diagnosticExplanations.ts`, and the generated `docs/site/diagnostics/templates.md`
- `scripts/agency.ts`, `lib/compiler/compile.ts`, `lib/lsp/diagnostics.ts` (one line each for the last two), and the `refuseSplices` comment in `lib/config/config.ts`
- `stdlib/agency.agency`: docstrings of the three functions
- `docs/dev/security/roadmap.md` (A3 stays open, for the editor and the sandboxed compile), `docs/dev/compiler/prepare-program.md`, `docs/dev/runtime/config.md`, `docs/site/guide/splices.md`, `docs/site/cli/typecheck.md`

## Tests

Each generator in these tests exists and works, so a test fails if the generator runs.

- `prepareProgram` with no options refuses. With `refuseSplices: false` it expands, and with that plus `refuseSplices: true` in the config it refuses. These pin the default and the rule that either side can refuse.
- `prepareProgram` with `"refuseSplices": false` in the config still refuses. A cloned repository must not opt itself in.
- `typeCheckSource` refuses with an empty config. This replaces the test that expects it to expand.
- `compileSource` still expands. This catches a build that lost its opt-in.
- `runDiagnostics` on `host.agency` reports no undefined names, so the generator ran. This catches an editor that lost its opt-in.
- `analyzeInterrupts` returns the refusal in `warnings` and still lists the sites written by hand.
- `tests/integration/cli-main`: `agency tc` on a file with a splice prints AG8016 and exits 1, and `agency compile --strict` on it exits 0. This keeps the advice in the message true.

The existing `tests/agency/splices` tests cover the build paths and should pass unchanged.

One PR, based on main.
