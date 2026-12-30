# How a function's interrupt effects are computed

An Agency function that does something risky carries a label. Reading a file
carries `std::read`. Running a shell command carries `std::exec`. The label is
called an interrupt effect, because when the function runs it pauses and asks
for permission rather than going ahead.

Only one thing in the language creates an effect: the `interrupt` keyword.
Everything else inherits. If your function calls `read`, your function can also
trigger `std::read`, even though you never wrote `interrupt` yourself.

Nine parts of the toolchain read the resulting list. Four report to a person:
`agency policy gen`, which writes the permissions file you review before running
a program; the AG3009 warning about an unhandled effect; the "Throws" column in
`agency doc`; and the tool descriptions `agency serve` hands to language models.
Five are checks that fail a build: AG3011 for a callback that may interrupt,
AG3013 through AG3015 for a `raises` clause that is exceeded, and AG3016 for a
`finalize` block. Handler parameter typing reads it too, which is how a
`handle` block knows what its parameter can be.

One more check, AG3032, reads a narrower list built by the same pass. See
"The fourth view" below.

## The two steps, and where they used to meet

The list is built in two places.

When the compiler first crawls your program, it walks each function body looking
for the `interrupt` keyword. That is `collectDirectInterruptEffects` in
`lib/symbolTable.ts`, and it never follows calls.

Later, when the compiler type-checks a file, it follows calls within that file:
build a small graph of who calls whom, then repeat "give every function the
effects of everything it calls" until nothing changes.

The second step only ever saw one file. When it met a call to something
imported, it asked the symbol table, and the symbol table answered with the
first step's list. So an imported function arrived as a dead end.

That was GitHub issue 680. Two files were enough to show it:

```
// helper.agency
export def h(): string {
  return read("data.txt")
}

// main.agency
import { h } from "./helper.agency"
node main() {
  const x = h()
}
```

`helper.agency` reported `{ h: ["std::read"] }`, correctly. `main.agency`
reported `{ main: [] }`. And because `agency policy gen` reads that list, it
printed "No interrupt effects found in this agent. No policy needed." for a
program that reads your filesystem.

It stayed hidden for a long time because every risky function in the standard
library is written with a literal `interrupt` in its body, so the first step's
answer happens to be right for all of them. The gap opens the moment somebody
writes their own function that wraps one.

## Method calls in a chain

`f.partial(method: "GET")`, `f.rename("x")` and `xs.map(...)` all parse as a
method-call link inside an access chain. The name on the call node is
`partial`, `rename` or `map`, none of which is a global function.

So a walk that reads the name off the call node records a phantom callee, and
if any function in the program happens to share that name, its effects get
attributed to a call site that never touches it. `calledName` returns null for
these. The type checker excludes them for the same reason
(`lib/typeChecker/functionTypeRaises.ts`).

What a method call actually reaches needs the receiver's type, which this walk
does not have. That makes it one of the blind spots the splice eligibility
check refuses on.

A note for anyone who finds `.invoke()` in the runtime and assumes it is a call
form: it is not. `AgencyFunction.invoke(descriptor)` is a TypeScript method that
generated code calls, and it takes a `CallType` descriptor. Writing
`f.invoke(x)` in Agency source type-checks and then crashes at runtime, because
`__callMethod` has no `invoke` branch and hands the raw argument to
`resolveArgs`. No `.agency` file in the repo uses it.

## Why `_guard` is read, not walked

The propagation pass does not recompute a function's direct effects by walking
its body. It reads them off the symbol the crawl already produced. That looks
redundant next to a body walk sitting right there, and it is load-bearing.

`_guard` in `stdlib/index.agency` is the lowering target of the `guard(...)`
construct. Its body contains no `interrupt` at all — it calls three TypeScript
helpers, and the trip is raised on the TypeScript side at runtime. Its
`std::guard` label comes entirely from a seed table, `TS_SIDE_EFFECT_SEEDS` in
`lib/symbolTable.ts`.

A body walk gives `_guard` an empty list. Writing that back would erase
`std::guard` from every function in the program that uses a cost cap, silently,
including from the permissions file.

## The pass

`propagateEffects` runs once, at the end of `SymbolTable.build`, over the parse
trees the crawl has already produced. It does three things.

It summarises each callable: its direct effects, read from the symbol, and the
names of everything it calls, from `collectBodyFacts`.

It turns each callee name into an identity. A bare name is not enough, because
two files can define the same name and an import can rename one, so each callee
becomes a file-and-name pair. Imports resolve through the symbol table, and the
result is followed through `reExportedFrom` to wherever the name is really
defined — repeatedly, because a barrel file can re-export a barrel.

Then it runs a worklist: give every entry the effects of everything it calls,
and whenever an entry grows, re-queue only its callers. Sweeping the whole set
until it stops changing was measurably quadratic, because on a chain of N
functions where only the last one raises, each sweep moves the effect one link.
`lib/perf/symbolTable.perf.test.ts` measures that shape on purpose.

It terminates because effect lists only grow and the label set is finite, so an
entry can be re-queued only finitely often. An import cycle costs nothing
special. The result is written back onto every symbol, resolved through
re-exports so a barrel's own copy is correct too.

## One build, many views

This section is about a table's view of one file, from `SymbolTable.viewFrom`. It is a different thing from the four effect views described in the sections around it.

A compile of the stdlib, and `agency doc` over a folder, each build one symbol table for the whole run, with `SymbolTable.buildForRun`. A user compile uses the table its compile closure already builds (`closure.symbolTable`), so every file in a user directory reads that one table too. Each file then works from `table.viewFrom(file)`. A view is a smaller table. It holds the files a crawl starting at that file reaches, in the order the crawl reaches them. So a view holds the same files, in the same order, as `SymbolTable.build(file)` would.

Here is an example with four files:

```
main.agency   imports helper.agency, then types.agency
helper.agency imports nothing
types.agency  imports nothing
other.agency  imports helper.agency
```

A build from `[other, main]` crawls `other`, `helper`, `main`, `types`. Its view from `main` holds `main`, `helper`, `types`, which is exactly what `SymbolTable.build(main)` crawls. `build` and `viewFrom` both take their order from `crawlOrder` in `lib/symbolTable.ts`. A change to the crawl order belongs there, so the two cannot disagree.

A view needs its own file list because two lookups search every file in the table: the type-name fallback in `resolveTypeFromFile`, and the effect declarations the type checker merges. Given the whole run's table, either could pick up a file the current file never imports.

A view's effect lists match a per-file build for two reasons:

1. The sets match. Effects move from a callee to its callers, and every function a file calls lives in that file's own crawl.
2. The order matches, because `writeBack` sorts each list. The fixpoint appends effects in the order it processes functions, and that order depends on which files the table holds. Without the sort, a function that calls `g` and then `h` could list `h`'s effect first in one table and second in another. `ORDER_FIXTURE` in `lib/symbolTable.test.ts` has this shape.

When the run-wide build throws, for example on a re-export cycle, `buildForRun` logs one line and returns null. Each file then builds its own table, and reports the error where it always has.

Every file in a run shares the same symbol objects and effect declarations, and both hold pieces of syntax trees by reference. So no pass may write into either one: the write would change the input of every file read after it. Two tests freeze the run's table with `deepFreezeTable` (`lib/symbolTableTestUtils.ts`), so that a write throws a `TypeError`:

1. "compiling against a run table never writes into it" (`lib/compiler/buildSession.test.ts`) fails because the compile throws.
2. "rendering against a frozen run table gives the same pages" (`lib/cli/docCache.test.ts`) compares pages instead. `generateDocForFile` catches every error from the table and renders without it, so the write would not fail the run. It would drop a Throws line, and the comparison catches that.

## The second view: unanswered effects

The pass runs once per entry in `EFFECT_VIEWS` (`lib/analysis/effects.ts`).
The first run fills `sym.interruptEffects` as described above. The second fills
`sym.unansweredEffects`, and differs in one way: it reads each body with
`collectUnansweredFacts`, which drops any raise or call that sits inside a
`handle` block, a `with approve` or a `with reject` in that same body.

```
def home(): string {
  return env("HOME") with approve
}
```

`home` has `interruptEffects` of `[std::env]` and `unansweredEffects` of `[]`.
Handlers up the chain still see the raise, which is why a `raises` clause must
still list it and why the first view keeps it. The second view answers a
different question: can this function be called where no handler and no
checkpoint exist?

One rule asks that question today. A `static const` initializer runs at process
startup, before any run exists. A policy can still approve an interrupt raised
there. With no approval the interrupt needs a person, which needs a checkpoint,
and the call fails with "Cannot create checkpoint". `checkInterruptingCalls`
(`lib/typeChecker/staticInitRules.ts`) reports AG7008 for a call in a static
initializer whose callee has unanswered effects, and leaves
`static const d = home()` alone (issue #912). `buildCompilationUnit` hands the
table to the type checker as `unansweredEffectsByFunction`.

Two details of what counts as answered:

- A `handle` block answers its protected body, not its handler's own body. In
  `handle { read(f) } with (intr) { write(g) }`, `read(f)` is answered and
  `write(g)` is not (`isInsideHandler`).
- A function handed to a call counts as called in this view, so
  `def hands() { return run(read) }` has `std::read` unanswered (`passedName`).
  The callee may call what it is handed, and the syntax walk cannot tell.

Two limits, both on the quiet side. What a handler decides is not read, so a
`handle` block whose handler returns `propagate()` still counts as answering. The
blind spots under "What the walk cannot see" apply too. In both cases the
runtime error remains.

## The third view: capabilities

The pass runs a third time for what each callable needs from the host
(`docs/dev/language/capabilities.md`). The seed is not a raise but the
function's own `@capabilities` tag, which `classifySymbols` writes onto
`sym.capabilities`, and the fixpoint unions it over the same call edges, so
a wrapper around `read` needs `fileRead` without a tag of its own.

```
@capabilities(fileRead)
export def exists(path: string): boolean { ... }

def hasNotes(): boolean {
  return exists("notes.txt")    // capabilities: [fileRead]
}
```

A view is three functions: `readBody` (which facts to take from a body),
`readOwn` (the labels the crawl already put on the symbol), and `writeBack`.
The two effect views wrap their labels as `{ effect }`; the capabilities
view stores plain names.

The type checker runs the same walk over its scopes in
`analyzeCapabilitiesFromScopes`, seeded from `capabilitiesByFunction` for
imports and from the tags for the file's own functions, and the invariant
below holds for it: the checker may find more than the pass, and may not
find fewer.
`lib/analysis/effectsOracle.test.ts` checks that too.

## The fourth view: rejections a function hands back

The pass runs a fourth time to answer this question: when an interrupt is
rejected, can the caller of this function get the failure as the result?

```
def confirmDelete(): boolean {
  return interrupt my::delete("Delete the files?", { path: "/data" })
  return true
}

def sentinelExists(dir: string): boolean {
  const found = read(join(dir, "sentinel.txt")) with approve
  return isSuccess(found)
}
```

`confirmDelete` can, so its `returnedRejections` is `[my::delete]`.
`sentinelExists` cannot, because it always returns a boolean. Its
`returnedRejections` is empty, although its `interruptEffects` is `[std::read]`.

AG3032 reads this list. A failure is an object, so it counts as true, and
`if (confirmDelete())` would run its body after the person says no
(issue #1764). `rejectionConditionRefusals` in
`lib/typeChecker/rejectionConditions.ts` refuses such a condition. The compile
path runs it whether or not the type checker is on.

`collectReturnedRejections` in `lib/analysis/bodyFacts.ts` reads one body. A
function hands a rejection back in three cases:

1. The body has an `interrupt` or a `raise`.
2. The body has `return f()`, and `f` hands one back. The value is read through
   casts, pipes, `try`, both sides of `&&`, `||` and `??`, and the right side of
   `catch`.
3. The body has `f()?`, and `f` hands one back.

Five details of the reading:

- A body with its own `return` does not count, such as a `map` block or a
  `guard`. A rejection there ends the block, and the function carries on.
  `isInBodyWithOwnReturn` in `lib/utils/bodiesWithOwnReturn.ts` decides this,
  and the `goto` check uses it too.
- A `handle` block in the function does count, unlike in the second view. A
  handler further out can still reject what this one approves.
- A decorator does not change the answer. The body of a decorated function
  counts as its own body, although it later becomes a block passed to the
  decorator. Many decorators return the block's failure unchanged. The cost is
  that a function is refused even when its decorator turns the failure into
  `false`.
- Variables are not followed. `env` in `stdlib/system.agency` stores a result,
  checks it with `isFailure`, and then returns it. `if (env("HOME"))` is
  correct, and following the variable would refuse it.
- Nodes have no list. A call to a node never returns to its caller.

The list has its own field on `FunctionSymbol`, which the crawl fills with the
function's own raises. It cannot start from `interruptEffects`, because the
first view replaces that list with everything the function can reach.

`buildCompilationUnit` gives the check its table, `returnedRejectionsByFunction`.
The table is a required field, because the check would refuse nothing without
one. `returnedRejectionsIn` fills it. It reads the file's own functions from the
program and takes the imported ones from the symbol table. The symbol table
never holds a function that a splice generated, and the program does. A caller
with no symbol table still gets the file's own functions.

The check goes by the name of the call, so it misses a stored result, a method,
and a function in a variable. `lib/typeChecker/rejectionConditions.test.ts` has
one test for each program it misses.

## Which tree each side sees

The symbol table walks trees straight from the parser. The type checker walks
trees that several rewriting passes have already been through. Any pass that
creates, moves, or renames a call is somewhere the two can disagree.

| pass | runs | what the propagation pass does |
|---|---|---|
| comprehensions | in the parser | nothing needed, both sides see the same tree |
| pattern lowering | in the parser | nothing needed |
| splice expansion | before the symbol table, in memory | cannot see it; one of the blind spots |
| lifting callbacks | after imports resolve | nothing needed, measured: both sides agree |
| decorator lowering | in the TypeChecker constructor and the TypescriptPreprocessor | counts each decorator tag above a def as a call to the decorator (`decoratorNamesByDef` in `effects.ts`); see `docs/dev/language/decorators.md` |
| `guard` lowering | in the TypeChecker constructor | treats a `guardBlock` node as a call to `_guard` |
| parallel blocks | in the TypescriptPreprocessor | runs after every effect analysis |
| prelude shadow pruning | in the TypescriptPreprocessor | runs after every effect analysis |
| schema injection | in the TypescriptPreprocessor | runs after every effect analysis |
| call hoisting | in the TypescriptPreprocessor | runs after every effect analysis |

## The invariant

The type checker may find more effects than the shared walk. It may never find
fewer.

Its extra work reads type information the walk does not have: a `raises` clause
on a function-typed parameter, and function references resolved through type
synthesis. Both can only add. That is what makes "the walk under-reports" a
known limit rather than a disagreement between two analyses, and there is a test
pinning it in `lib/analysis/effects.test.ts`.

## What the walk cannot see

Five things, and they all under-report.

A method call in an access chain, per the section above.

A file that does not parse. The crawl is deliberately best-effort, because the
editor hits half-typed files constantly.

Code generated by a compile-time splice. The crawl does not run generators, so
it sees a file with a hole where the generated declarations would be. Type
checking refuses such a file instead (`docs/dev/language/splices.md`). Only
builds and the editor expand splices.

A function received as a parameter and then called. And a function reference
stored in a variable before being passed on. Both need types.

For the reporting consumers an under-report is a wrong answer. For compile-time
code generation it is a hazard, which is what the next section is for.

## Checking a generator before it runs

`checkGeneratorEffects` in `lib/compiler/splice/generatorEffects.ts` refuses a
generator whose effects are not empty (AG8003), and refuses one whose effects
could not be read at all (AG8004), naming which of the four blind spots it hit.
It reports every effect it found, sorted, so fixing one does not get you refused
for the next. `lib/compiler/splice/eligibility.ts` owns the other two generator
rules: no splice of its own, and imports that stay inside Agency (AG8006).

The second half is the load-bearing one: an empty list from a reading that could
not see everything is not evidence of safety.

The rules are scoped to what the generator can reach **by calling**, not to the
files it can reach. Every file reaches the prelude, and passing a function as a
value is ordinary Agency, so a file-scoped rule would refuse every generator ever
written. A generator that calls one clean helper from an otherwise messy file
still runs.

This does not replace the runtime backstop. Compilation installs no interrupt
handlers, so a risky operation cannot complete even if it somehow started.
Checking first means the error names the effect and arrives before any work
happens.

## The other cross-file analysis

`lib/analysis/interrupts.ts` also works across files, by type-checking every
reachable file and merging the per-file call graphs. It is roughly fifteen times
more expensive, and this pass cannot reuse it: the pass runs inside
`SymbolTable.build`, where calling the type checker would be circular.

That difference makes it useful as a test oracle. It reaches its answer without
ever reading `sym.interruptEffects`, so comparing the two is a real second
opinion rather than reading back what the pass just wrote. See
`lib/analysis/effectsOracle.test.ts`, which also explains why comparing against
`getEffectsFromFile` proves nothing for an imported function.

## Effects for source text with a path

`getEffectsFromSource` takes text and no path, so a relative import in the
text cannot resolve, and the analysis throws `Cannot find module`.
`getEffectsFromSourceAt(source, sourcePath, config)` runs the same analysis
with the text placed at a real path, so the module's own imports resolve
against its folder.

The pipeline refuses a splice instead of running its generator, as every
function that checks code does. Its one production caller, `_describe` in
`lib/stdlib/agency.ts`, first checks the module's imports with
`validateClosure`, the check a sandboxed compile makes. `std::workflow` describes
each local tool module this way (`docs/dev/stdlib/workflow.md`, "Tool modules").

