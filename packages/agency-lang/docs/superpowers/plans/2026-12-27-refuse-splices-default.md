# Refuse splices by default when checking code

**Problem.** `agency tc host.agency` runs the generator behind every `$( ... )` in the file, so checking code someone else wrote also executes it. An agent can do this with nobody asked: every built-in policy approves `agency tc`, `typecheckFile()` raises only `std::read`, and `typecheck()`, `getEffects()`, and `describe()` raise nothing. Under `with-writes` an agent can also write the generator, a JavaScript file, and an `agency.json` with `allowNonAgencyGenerators`, then run the JavaScript through `agency tc`.

**Fix.** `expandSplices` refuses unless its caller opts in. Builds opt in, and so does the editor for now. The refusal is the one `--refuse-splices` already gives (AG8016).

This is the first half of issue #995. The second half, running generators through a sandboxed compile, is not in this plan. The PR says "Part of #995" and the issue stays open.

## What each command does

```ts
// host.agency
import { makeGreeter } from "./gen.agency"

$( makeGreeter() )

node main() {
  const g: Greeting = greet()   // both names come from the generator
  print(g)
}
```

| Command | Before | After |
| --- | --- | --- |
| `tc`, `typecheck`, `check` | **Runs the generator**, then checks the file | AG8016 at the splice, one line saying how to check the file, exit 1. Other files are still checked |
| `agency mcp` tools | **Runs the generator** | One AG8016 error and no other type errors for that file |
| `interrupts` | **Runs the generator** | Prints AG8016 as a warning, then "the list below may be missing interrupt sites", then the list. No command prints the complete list for such a file |
| `typecheck()`, `typecheckFile()`, `getEffects()`, `describe()` in `std::agency` | **Runs the generator**. `describe()` with a filename already refused | Returns a failure with the AG8016 message |
| `lsp` | **Runs the generator**, again after each generator edit, with a 3-second limit | No change. See "For the owner to read before merge" |
| `fmt`, `ast`, `preprocess`, `doc`, `lint`, `diagnostics`, `definition`, `literate`, `policy gen` | Does not run it. `fmt` prints `$( makeGreeter() )` as written | No change |
| `compile`, `run`, `pack`, `test`, `test js`, `debug`, `resume`, `serve`, `listen`, `eval run`, `optimize`, `remote deploy`, `coverage report` | Compiles the program, so runs it | No change |
| `workflow run` | Refuses | No change |

The commands that compile do so in order to run the program, so refusing the generator would protect nothing. `coverage report` looks like inspection, but it imports the compiled file, which runs that file's top-level code. The issue and roadmap A3 say `ast`, `fmt`, `doc`, and `preprocess` run generators. They do not.

## Steps

1. **Refuse by default in `expandSplices`.** Add `refuseSplices?: boolean` to `ExpandOptions`, default true. `PrepareOptions` passes it through. Three callers pass `false`, which leaves the answer to the config: `expandSplicesOrExit` in `BuildSession`, `compileSource`, and `runDiagnostics`. A new caller that forgets the option refuses. *Effort: small. Impact: high.*
2. **`agency mcp` refuses.** `getSymbolTableAndConfig` in `lib/mcp/tools.ts` sets `refuseSplices: true` on the config it returns. *Effort: tiny. Impact: high.*
3. **No false errors after a refusal.** `runDiagnostics` reports only AG8016, without "Function 'greet' is not defined". One helper, `isSpliceRefusal`, says whether a splice was refused. `runDiagnostics`, `typecheck.ts`, and `tc` all use it. *Effort: small. Impact: medium.*
4. **Say what to do next.** See "The advice" below. *Effort: small. Impact: medium.*
5. **Keep `tc --refuse-splices` as a hidden option that does nothing**, so scripts that pass it still work. *Effort: tiny. Impact: low.*
6. **Docs, docstrings, and the coding agent's prompt.** The prompt says that AG8016 means the file was not checked, and that the splice should stay. Today it says to fix the cause of every error, and the only way to clear this one would be to delete the splice. *Effort: small. Impact: medium.*

## Decisions

**`tc` gets no flag to run generators.** Every built-in policy approves `agency tc` with any arguments after it, including `["tc", "--allow-splices", "x.agency"]`, so an agent could add the flag. A policy rule matches arguments by position, so it cannot exclude a flag that may appear anywhere.

**The advice.** No command does exactly what `tc` used to do. I tried each one on a file with a type error and on a file with an untyped variable:

| Command | Type error in generated code | Untyped variable |
| --- | --- | --- |
| `tc` before this change | reported, exit 1 | accepted |
| `compile` | **not reported**, exit 0 | accepted |
| `compile` with `"typechecker": { "enabled": true }` | reported, **exit 0** | accepted |
| `compile` with `"typechecker": { "strict": true }` | reported, exit 1 | accepted |
| `compile --strict` | reported, exit 1 | **refused** (AG2004) |

So the advice is plain `agency compile` with `"typechecker": { "strict": true }` in `agency.json`. One difference is left: `compile` stops at the first bad file, and `tc` reports them all.

AG8016 itself also appears when `compile --refuse-splices` refuses, where "compile it" would be useless. So the message only says what is true everywhere: "`host.agency` contains a splice, and its generator `makeGreeter` was not run, so the file was not fully checked." `tc` prints the advice on the next line, unless the config refuses builds too. `agency explain AG8016` covers both cases.

**`agency.json` cannot turn generators back on.** `"refuseSplices": false` has no effect on a command that refuses by default. Otherwise a cloned repository could opt itself in.

**`tc` fails instead of warning.** It did not check the file, so exit 0 would be wrong.

## Who has to change what

Only people whose own files contain a `$( ... )`:

- **A script that runs `agency tc src/`** now exits 1 if a file in `src/` has a splice. Set `"typechecker": { "strict": true }` in `agency.json` and run `agency compile src/`. It also writes `.js` files, and it does not accept `import test`.
- **A program that calls `typecheck()`, `typecheckFile()`, `getEffects()`, or `describe()`** on such a file gets a failure. `getEffects()` and `describe()` used to return a partial answer when the generator could not be found. They now fail, which is intended, because a short list of effects reads as "safe".
- **`reviewAgencyFile` and the hidden `agency review` command** report "Typecheck failed: AG8016..." for such a file.
- **The coding agent** cannot compile the file itself through `agencyCli` or a bare `agency compile`, which `safeBash` refuses because no function runs it. `pnpm exec agency compile host.agency` asks the user.
- **Claude Code, Codex, and other tools connected to `agency mcp`** see one AG8016 error for the file.
- **A TypeScript program that calls `typeCheckSource` or `getEffectsFromSource`** from `agency-lang/compiler` gets a thrown error.

A file that only imports from a file with a splice is not affected in `tc`.

**This repo's own CI needs no change.** No workflow, makefile, or package script runs `agency tc`. The tests that type check Agency code use no splices, apart from the ones this PR edits. The `.agency` files with splices are all under `tests/agency`, and `agency test` still runs generators.

## For the owner to read before merge

The PR is not merged until the owner has read this section.

**(a) Opening a file in the editor can still run code from a cloned repository.** The language server runs the generator behind every `$( ... )` in the open file. It reads the `agency.json` of the project that file belongs to. A repository that sets `"allowNonAgencyGenerators": true` can therefore run its own JavaScript when you open one of its files. There are two ways to close this:

1. Refuse always. A file with a splice shows AG8016 and is never type checked in the editor.
2. Refuse by default, and add `agency lsp --allow-splices` for people who write splices. No built-in policy except `approve-all` approves `lsp`, so an agent cannot add the flag unasked. The VS Code extension always puts `lsp` last on the command line, so it needs a new setting. That setting must be ignored in a workspace's own settings file, or a cloned repository could turn it on.

I recommend option 2, as a separate PR.

**(b) `agency tc src/` now exits 1 when a file in `src/` contains a splice.** Run `agency compile src/` with `"typechecker": { "strict": true }` in `agency.json` instead. It runs the generators and reports type errors, stops at the first bad file, and writes `.js` files.

## Risks

- The plan for #968 covers `agency test run --agency-only` with `expectedCompileError`. This plan does not touch the test runner.

## Files, largest diff first

- Tests: `lib/compiler/typecheckRefusesSplices.test.ts`, `lib/mcp/tools.test.ts` (new), `lib/preprocessors/expandSplices.test.ts`, `lib/lsp/diagnostics.test.ts`, `lib/stdlib/agency.test.ts`, `lib/analysis/interrupts.test.ts`, `lib/compiler/prepareProgram.test.ts`, `lib/compiler/splice/rebuild.test.ts`, `tests/integration/cli-main/test.mjs`
- `docs/dev/language/splices.md`
- `lib/compiler/prepareProgram.ts`, `lib/compiler/typecheck.ts`, `lib/preprocessors/expandSplices.ts`, `lib/lsp/diagnostics.ts`, `scripts/agency.ts`
- One or two lines each: `lib/compiler/buildSession.ts`, `lib/compiler/compile.ts`, `lib/mcp/tools.ts`, `lib/stdlib/agency.ts`, `lib/config/config.ts`, and the two diagnostic text files
- `stdlib/agency.agency` docstrings and `stdlib/agents/prompts/agency-code.md`
- Docs: `security/roadmap.md`, `security/hardening/README.md`, `compiler/prepare-program.md`, `compiler/interrupts-command.md`, `compiler/effect-propagation.md`, `runtime/config.md`, the splices guide, the typecheck page, and the generated diagnostics and stdlib pages

## Tests

These fail on main:

- `expandSplices` and `prepareProgram` refuse with no options.
- `expandSplices` and `typeCheckSource` refuse when the config says `refuseSplices: false`. A cloned repository must not opt itself in.
- `_typecheck`, `_getEffects`, and `_describe` throw AG8016. An agent can call all three with nobody asked.
- `agencyDiagnostics` returns only AG8016, and a JavaScript marker file is not written, with `allowNonAgencyGenerators` set in the project.
- `runDiagnostics` returns only AG8016 when the config refuses.
- `analyzeInterrupts` warns with AG8016 and still lists the hand-written sites.
- `agency tc` on a folder reports AG8016 for the splice files and the ordinary type error in the file beside them (`cli-main`).

These pass on main and catch a build or an editor that loses its opt-in, or advice that stops being true:

- `compileSource` still expands. `tests/agency/splices` compiles through `BuildSession`, so it does not cover this.
- `runDiagnostics` does not refuse with an empty config. The test uses a generator that is turned away for importing JavaScript, so nothing runs and the editor's 3-second limit cannot make it flaky.
- `agency compile` with `typechecker.strict` accepts a splice file with an untyped variable, and reports a type error that involves a generated type (`cli-main`).

One PR, based on main.

## Response to the review

I reproduced all three must-fix findings and rejected none. The plan follows the review except in one place: the line `tc` prints names plain `agency compile` with `typechecker.strict`, where the review suggested `compile --strict` with a warning that it is stricter.
