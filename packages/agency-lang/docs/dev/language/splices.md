# Compile-time splices

`$( gen(args) )` runs `gen` during compilation and pastes the `Code` value it returns into the file being compiled. This is the half of Template Haskell that code literals did not ship: literals make code, splices install it. See `docs/dev/language/template-agency.md`.

User-facing documentation is in `docs/site/guide/splices.md`. This file covers the parts you only need if you are changing how splices work.

## The pipeline, and where expansion sits

```
parse → SymbolTable.build → expandSplices → buildCompilationUnit → typecheck → codegen
```

Expansion happens before `buildCompilationUnit` inventories what the file declares, so a generated name resolves like any other. The symbol table is built first and handed to expansion, which uses it to check the generator's effects.

**`SymbolTable.build` deliberately does not expand.** That crawl records what each file exports so other files can resolve against it, and expanding there is what would make a generated declaration importable. It would also put generator execution behind every one of its callers, including `agency doc`, `pack`, `bundle`, `serve`, the MCP tools, and the editor's symbol table. There are around eighteen of them.

Generated declarations are therefore **file-local**: usable in the file that spliced them, invisible to importers. A generated declaration marked `export` is refused outright (`AG8013`) rather than left to fail as a confusing "not defined" in the importing file. Lifting this is issue #687, and the shape of the fix is an interface artifact like the one GHC writes, so a module's exports can be read without re-deriving them from source.

## Who runs generators

A command that builds code in order to run it runs generators: `compile`, `run`, `pack`, `test`, `debug`, `serve`, and the rest. `agency coverage report` is one of them, though it reads like a command that only inspects. It compiles each file to read its source map, and then imports the compiled file, which loads every JavaScript file the program imports. **The language server runs them too.** Everything that only checks code refuses a splice with `AG8016`: `agency tc`, `agency interrupts`, `agency mcp`, and `typecheck`, `typecheckFile`, `getEffects`, and `describe` in `std::agency`.

The type checker needs to know that `greet` exists, and the only way to find that out is to run `makeGreeter`. GHC runs Template Haskell splices before typechecking for the same reason. We refuse instead, because checking code is what people and agents do to code they have not read. Every built-in approval policy approves `agency tc`, and `typecheck()` raises no interrupt, so an agent could otherwise run a generator with nobody asked.

`agency tc` has no flag to run generators. Those policies approve `agency tc` with any arguments, so an agent could add the flag. A user who wants a file with a splice checked compiles it with `"typechecker": { "strict": true }` in `agency.json`, which reports what plain `tc` would. It stops at the first file with an error, where `tc` carries on. `agency compile --strict` is different: it also requires a type on every variable.

The language server takes its config from the project of the open file. A cloned repository can set `allowNonAgencyGenerators`, so opening a file in the editor can run that repository's JavaScript. That gap is roadmap A3.

Measured on this machine, one splice whose generator returns a small fragment:

| | Time |
| --- | --- |
| First expansion inside a running process | ~660ms |
| Later expansions, cache hit | ~0.1ms |

The cache does not survive a process, so each `agency compile` pays for the first expansion again. Inside the language server it does survive, so the cost lands once per generator edit rather than once per keystroke.

Two consequences worth keeping in mind when changing this code. The cache is what makes the editor usable, so anything that weakens its key makes the editor forkstorm. And `execFileSync` blocks a single-threaded server, which is why the editor path passes `EDITOR_WALL_CLOCK_MS` (3 seconds) instead of the build's `WALL_CLOCK_MS` (30 seconds). Both live in `runGenerator.ts`.

## Every path that must expand

A path that skips this step hands on a program with the splice still in it, and reports a generated function as undefined. `agency tc` did that when splices shipped.

"Expand" here means calling `expandSplices`, which refuses unless its caller passes `refuseSplices: false`. Two callers always do: `expandSplicesOrThrow` and `compileSource`, which are builds. `runDiagnostics` takes the same option from its own caller and passes it on, and only the language server sets it. A new caller that forgets the option refuses.

Expansion is now a step of `prepareProgram`, which five of the six paths call. See `docs/dev/compiler/prepare-program.md`. `lib/compiler/buildSession.ts` still expands on its own, in `expandSplicesOrThrow`.

To find every path, search for callers of `buildCompilationUnit`. That is the step which inventories what a file declares, so it is the one that needs the splice already expanded. Most of the call sites it returns only want metadata, and "Blast radius" below lists them as deliberately not expanding.

| Where | On failure |
| --- | --- |
| `lib/compiler/buildSession.ts` (`compileFile`) | Return the error from `BuildSession.compile`, as this path does for parse and typecheck failures. |
| `lib/compiler/compile.ts` (`compileSource`) | Return a `CompileFailure`. This module returns errors as data and never exits. |
| `lib/compiler/typecheck.ts` (`runCheckerPipeline`) | Always refuses, and the refusal (`AG8016`) throws. See "Declining generator execution". |
| `lib/analysis/interrupts.ts` (`analyzeOneFile`) | Always refuses, and analyzes the program as written. The command warns that its list may be missing sites. |
| `lib/lsp/diagnostics.ts` (`runDiagnostics`) | Report it as an editor diagnostic. This is the only path where the user is looking at the file while the generator is broken. It refuses unless its caller passes `refuseSplices: false`, which only `lib/lsp/server.ts` does. `agency mcp` also calls this and does not pass it, and then the refusal is the only error reported. |
| `scripts/agency.ts` (the `typecheck`/`tc` command) | Always refuses. Print, mark the run failed, and skip type checking that file. |

`TypeScriptBuilder.build` has a tripwire for this. A splice reaching code generation means expansion did not run. Without the tripwire the symptom is a raw `Unhandled Agency node type` stack trace that says nothing about the actual mistake. It lives in `TypeScriptBuilder.build` in `lib/backends/typescriptBuilder.ts`, and its comment still says seven paths must expand rather than six.

The tripwire runs before the builder generates anything, and it finds splices by walking the whole tree rather than scanning the top level — a splice in expression position sits several levels down inside a call. The message names the generator when it can read one, so it says *which* splice went unexpanded, and points here for the list of paths that must call expansion.

Because no real compile path can reach the tripwire, its only coverage is `lib/backends/spliceRefusal.test.ts`, which builds a splice program with expansion deliberately skipped, once per splice position. That test is what notices if the tripwire is ever removed.

## Declining generator execution

Compiling a `$( ... )` runs its generator. That is bounded — a generator may import only `std::` modules and other `.agency` files, and compilation installs no interrupt handlers, so anything dangerous cannot complete — but it is still execution, and a caller may prefer to decline it rather than rely on the argument. Inspecting a freshly cloned repository is the usual reason.

`expandSplices` refuses with `AG8016` unless its caller passes `refuseSplices: false`. A caller that does leaves the answer to `refuseSplices` in `AgencyConfig`, which `--refuse-splices` sets on `compile`, `run`, and `test run`. That setting is off by default. Either one can refuse, and the config cannot undo the caller's refusal, because the config may come from the repository being checked.

**The refusal happens before the generator is resolved**, at the top of `expandSplices`, not as one of the `CHECKS` in `decide` ("The three phases" below). That is a deliberate exception to the rule that a new refusal is an entry in `CHECKS`, for two reasons. Resolution parses the generator's module, which is work the refusal exists to avoid; and resolution can fail on its own, so a file with both a broken import and the setting on would report `AG8005` in preference to the refusal. `calleeName` reads the callee straight off the syntax, so the message still names the generator without opening its file.

That is as far as the guarantee goes: the generator is never compiled or executed, but its file may already have been read, because building the symbol table and the compiled closure crawls imports before expansion.

The tests in `expandSplices.test.ts` deliberately do not write a generator file. If the refusal ever moves after resolution, they fail with `AG8005` instead of `AG8016`, which is the regression the placement guards against.

### What it does not change

Sandboxed compilation (`compileSandboxed`, behind `agency run --agency-only` and `std::agency compile`) refuses splices unconditionally through the closure validator and never consults this setting. That refusal is structural — the mirror-and-compile machinery assumes a validated closure — and is not a general judgement that splices are unsafe. "The safety argument, and what carries it" below is that judgement, and this flag does not change it.

On the type-checking pipeline a refusal **throws** rather than becoming a diagnostic. Answering as though the file had no splice would report every generated name as undefined. Throwing joins that pipeline's existing rule that a throw means "could not check this".

## The three phases

`expandSplices` keeps decide, run, and graft separate, because they change for different reasons.

1. **Decide.** `checkGeneratorEligible` in `lib/compiler/splice/eligibility.ts` holds an ordered list of checks, each `() => SpliceDiagnostic | null`, applied by a short-circuiting reduce. Adding a rule means adding an entry to that list, never editing the pass. Short-circuiting matters, because each eligibility check parses the generator's whole import closure. The three checks today are `checkNoNestedSplice`, `checkImportGraph`, and `checkGeneratorEffects`.
2. **Run.** `runGenerator`. Not a check. It produces a value, so it returns `SpliceResult<Code>` and does not belong in the array.
3. **Graft.** The capture rule, the position/kind rule, then paste. These need the *result*, which is why phase 1 cannot simply be "all the checks".

Grafting matches splices by object identity rather than by index. A declaration splice spreads N nodes and shifts the position of every splice after it, so index-based grafting breaks on the second splice in a file.

## Why the cache is mandatory

Not an optimization. `SymbolTable.build` has many non-test callers, and `lib/lsp/server.ts` calls it from `onDidChangeContent`, once per keystroke. Without a memo, every splice in an open file forks a child process every time the user types a character.

The key has two parts. The **slot** identifies the call: the generator's path and the printed expression. The **fingerprint** says whether a remembered answer is still good: a hash over every file that can change what the generator returns. One entry per slot, so an editing session replaces rather than accumulates.

The fingerprint covers every module the runner imports, not just the generator. A splice may pass an imported value as an argument, and that module is imported by the *host*, so it need not appear in the generator's closure at all:

```ts
import { makeFieldGetters } from "./gen.agency"    // imports only std::
import { FIELDS } from "./fields.agency"           // not in gen's closure

$( makeFieldGetters(FIELDS) )
```

Hashing only the generator meant that adding a field served the old expansion. A fresh `agency compile` hid it, because that process starts with an empty cache; the editor, `agency serve`, and watch mode did not. `rebuild.test.ts` pins it.

The key is a fingerprint over inputs, not a claim about the generator. Generators are not required to be deterministic (see below), so a nondeterministic one is answered once per slot within a process and re-run by the next fresh compile. Two builds of the same source can still differ.

Failures are cached too. A currently-broken generator is the case an editor hits hardest, since the user is staring at the error while typing. The caller re-anchors the diagnostic to the splice at hand, because a cached failure carries the position of whichever splice ran first.

`clearSpliceCache()` in `lib/compiler/splice/cache.ts` exists for tests, alongside `spliceCacheSize()`. The cache deliberately outlives a single compile.

## Running a generator synchronously

`_run` is async because it forks, but the whole compile pipeline including `SymbolTable.build` is synchronous, and expansion has to happen inside it. `runGenerator` therefore uses `execFileSync`: the parent blocks while the child does async work internally.

It synthesizes a runner with exactly one import and one node, writes it into a fresh `.agency-tmp/splice-<id>/` directory, and compiles it **from a real path**. The directory is deleted in a `finally`. `compileSource` cannot do this. It writes to its own temp directory, so a program importing the generator by relative path cannot resolve it. The same root cause bit the effect check: anything needing relative imports to resolve must take a path, never a source string.

Things that are easy to get wrong here:

- **A generator rarely crashes the child.** The runtime converts an exception inside an Agency function into a Failure `Result` and returns it normally, so the ordinary way a generator fails arrives as a value under `.data`, not as a nonzero exit. Both `Result` shapes are recognized by their `__type` tag, since the value crossed a process boundary as plain JSON and carries no class identity.
- **A node returns an envelope**, `{ messages, data, tokens }`. The generator's value is under `data`.
- **Detect a timeout kill with `err.signal === "SIGTERM"`**, not `err.killed`, which comes back `undefined`. The memory limit surfaces as `SIGABRT`.
- **The runner compiles with the typechecker off.** The runner is generated code, and the generator module's own type errors are reported when that file is checked. A generator that does not compile gives AG8008.
- **The child writes its result to a file, not stdout.** A generator may `print`, and that output would corrupt the payload.

## Blast radius

Three paths run generator code: the two compile paths and the editor. Building a symbol table or reading metadata does not, which covers `agency doc`, `fmt`, `ast`, `preprocess`, `lint`, and `policy`.

"Compiling runs your code" is therefore accurate, with the editor as the one addition. That was not true of an earlier draft, which expanded inside `SymbolTable.build`; see the section above for why that changed.

## What is checked, and what is not

Effects are refused statically, as `AG8003`: a generator that may raise cannot run at compile time. The backstop still stands behind it — compilation installs no handlers, so an operation that raises could not complete anyway, and that failure arrives as `AG8008` naming the generator.

The import restriction, `AG8006`, is on by default, with `allowNonAgencyGenerators` in the config to opt out. "Does this generator reach a non-Agency import" has an exact answer, and it is the precondition that makes the backstop mean anything rather than a duplicate of it.

One thing a reader might expect and should not:

**Determinism is not enforced.**

An earlier draft refused a generator that could reach `llm()` or the clock. That check is gone, and its diagnostic code has since been reused for `spliceGeneratorUnreadable`.

It was a hardcoded name list, and a name list cannot be made complete. It missed anything one wrapper away through a `std::` module, and eleven stdlib files reach `llm` while declaring no interrupts. It missed everything nondeterministic that was not `llm` or `std::date`, and it would have missed every function added afterwards. A check that reads like a guarantee and is not one is worse than no check.

Nondeterminism was never a safety property in any case. Safety comes from the effect system and the import restriction. A generator that calls an LLM produces a strange build, not a compromised one, and the author wrote that generator.

The cache tolerates it without fixing it. A slot holds one entry, so a nondeterministic generator's answer is pinned for the life of the process, which stops it varying inside one editor session. The cache is module-level, so a fresh compile re-runs the generator and can get a different answer. Two builds of the same source still differ.

If this needs to be enforced properly one day, the complete version is to track `llm` through `analyzeInterruptsFromScopes`, the chokepoint effects already flow through. That is transitive by construction and needs no lists.

## The safety argument, and what carries it

Agency can do compile-time codegen more safely than Haskell. GHC cannot distinguish `makeLenses` walking a datatype from a splice that exfiltrates your source, because `runIO` is opaque. Agency routes dangerous operations through interrupts, and compilation installs no handlers, so an effectful generator cannot complete — it fails partway with `AG8008` instead of finishing its work.

That is enforcement without foresight: the operation is stopped, but only once attempted. The import restriction below is what keeps that enforcement applicable at all.

That only holds for Agency code. A plain JS/TS package passes through untouched when imported (`docs/dev/language/pkg-imports.md`), and JavaScript raises nothing, so a generator that reaches one is neither checked before it runs nor stopped while running.

`checkImportGraph` is therefore not an optional extra. It is the precondition: a generator's transitive import graph may contain only `std::` and relative `.agency` files. Transitive is load-bearing, because a clean-looking local file can import `zod` one level down. `tests/agency/splices/refuseNonAgency.agency` is exactly that case.

The check looks at the whole file closure, while `checkGeneratorEffects` beside it looks only at what the generator calls. The two scopes differ because the two risks happen at different times. An effect happens when a function is called. An import happens when a module loads, and running a generator loads its module and everything that module imports, running each import's top-level code. So this is refused, even though `callFunc` never uses `z`:

```
import { z } from "zod"
export def unused(): number { return 1 }
export def callFunc(): Code { return [| def greet(): string { return "hi" } |] }
```

Issue #731 proposed narrowing the check to the call graph. We measured it instead: with a local `./sideEffect.js` in place of `zod` and the check switched off, `agency compile host.agency` ran the JavaScript file's top-level code, and nothing had called into it. The fix for the user is to give the generator a file of its own, which the AG8006 message says.

`allowNonAgencyGenerators` turns it off for users who need it, and turns off the guarantee with it.

Unhandled interrupts are the backstop rather than the mechanism. Compilation installs no handlers, so an operation that somehow passed eligibility still cannot complete.

### The gap: interrupt-free ambient reads

Some stdlib functions read process state and raise nothing, so nothing sees them. `std::system` exports `args`, `cwd`, `isTTY`, and `readStdin` this way. `env` used to be among them and now raises `std::env`.

`env` was the one that mattered: a generator could bake a secret into the emitted JavaScript as a string literal, and that artifact gets committed.

Two mitigations, because there are two routes. `env` now raises `std::env`, and compilation installs no handlers, so the Agency route cannot complete. That does not reach the JavaScript route, where an imported package reads `process.env` with no interrupt involved anywhere, so the child process also receives an allowlisted environment holding only what Node needs to start (`CHILD_ENV_ALLOWED` in `runGenerator.ts`). Its stdin is a pipe, so `readStdin` gets EOF rather than consuming the build's input.

For calibration, this is closer to the npm `postinstall` problem than to a new hole. The generator is code already in your project, and compiling already runs your code. npm, Template Haskell, and Rust proc macros check nothing at all.

## Known gap: cross-module effect propagation

Effects do not propagate across a module boundary. Measured directly:

```
helper.agency alone      →  { h: ["std::read"] }
gen.agency, calling h()  →  { g: [] }
```

A generator that delegates its effectful work one file away reports an empty effect list, which reads as "safe to run at compile time". Tracked as **#680**.

This is why the static effect check was removed rather than kept coarse. See "What is not checked" above, and #691.

## Two claims that were tested and did not hold

Recorded because both were load-bearing and both were wrong.

**Duplicate declarations are not always an error.** The argument that declaration splices are safe assumed a generated `const config` colliding with an existing one would be a duplicate-declaration error. Two `def`s with the same name is a hard error; two top-level `const`s is not, and the later one silently wins. So the guarantee is enforced as `AG8012` rather than assumed.

**A declaration splice cannot require a `program` fragment.** Kind inference for code literals is smallest-first, so a literal holding only `const config = "x"` infers `statements` and never reaches `program`. Requiring `program` in declaration position would make generating top-level constants impossible. A declaration splice accepts `statements` too; template holes keep the stricter rule.

## The cycle guard

Running a generator compiles it, which builds a symbol table, which walks files and can arrive back at a file with a splice.

Two things stop that. `checkNoNestedSplice` refuses a generator whose own file contains a splice (`AG8009`). Behind it, `expandSplices` tracks an in-progress set keyed by resolved host path and refuses re-entry.

## Shared with template fills

Filling a hole and expanding a splice must agree on two things. `stampOrigin` in `lib/runtime/template/origin.ts` is shared, and it is what makes an error inside generated code attributable at all. The position/kind table is not shared: `expandSplices.ts` owns `KINDS_FOR_POSITION` and `fill.ts` keeps the stricter hole rule. Origin stamping is the detail that goes stale first once there are two copies of it.

`formatErrors` reads that stamp and appends ``(in code generated by `name`)``. This is best-effort. A diagnostic anchored at a node carrying no position of its own has no stamp to read. Attribution for those needs the fragment-checker entry point that `fill.ts` records as a follow-up.

## Not in scope

No introspection of any kind: no `reify`, no seeing inside types, no asking the compiler about a name. Generators take arguments. Everything hard about splices is independent of introspection, and introspection without splices would have nowhere to put its answers, so the ordering was forced.

Holes still cannot appear in property-name position, so a generator cannot emit `p.#field`. That blocks a `makeLenses`-shaped use case and is tracked as **#678**.
