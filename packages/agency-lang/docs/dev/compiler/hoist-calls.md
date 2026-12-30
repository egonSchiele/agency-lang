# hoistCalls: resume-safe helper calls

## The invariant

After preprocessing, no statement re-executes a completed frame-pushing call on resume. Every helper call in an unconditionally-evaluated position becomes its own statement:

```agency
const answer = llm(msg, llmOptions(model: model, tools: tools))
```

compiles as if the user had written:

```agency
const __hoist_0 = llmOptions(model: model, tools: tools)
const answer = llm(msg, __hoist_0)
```

Each statement is a runner step, and step results live on `__stack.locals`, which serializes into checkpoints. On resume, the temp's step is skipped and its value is read back. The helper never re-runs.

## Why this exists

The statement in progress at a pause runs again from its start on the resume. In `llm(msg, llmOptions(...))`, a pause inside `llm` would run `llmOptions` a second time. If `llmOptions` spends money or writes a file, it does that twice.

The runtime does not allow such a pause. When a step has finished one call and a later one raises an interrupt no handler settles, the interrupt is rejected. See "Refusing a pause that could not be resumed" in `docs/misc/stateStack.md`. So without this pass, ordinary code like the example above could not ask a person anything.

The full position analysis lives in the header comment of `lib/utils/expressionSlots.ts`, next to the table it describes.

## Where it runs

`TypescriptPreprocessor.preprocess()`, after `collectSkills()` and before `resolveVariableScopes()`. Guards and parallel blocks are already desugared by then; scope resolution sees the temps like hand-written statements. The pass lives in `lib/preprocessors/hoistCalls.ts`. **Positions and evaluation modes are data, not code in the pass.** `lib/utils/expressionSlots.ts` is the source of truth. It is the expression twin of `bodySlots`, it is completeness-checked against `EXPRESSION_NODE_TYPES`, and each position carries an eval mode: `once`, `perIteration`, `conditional`, or `opaque`. The pass keeps only hoist POLICY: which nodes become temps (calls, interrupts, checked casts, and access chains that still contain a method call), the statement-tail rule, chain unit-hoisting, the while restructure, per-frame counters. An expression kind missing from the table makes the pass THROW by name rather than silently skip. Statement kinds have no type mirror, so the statement dispatch is corpus-checked instead. The statement-position test in `lib/utils/expressionSlots.test.ts` walks every statement position across stdlib and the generator fixtures and fails by name on a statement kind that has no recorded ruling in `hoistCalls.ts` (extracted, own-case, deliberately not extracted, or skipped). Summary of what the modes produce:

| Position | Ruling | Why |
|---|---|---|
| arguments, literals, interpolations, binary operands | hoist | unconditionally evaluated |
| a nested interrupt, `label(interrupt ask("q"))` | becomes a temp, under the same rules as a call | an interrupt compiles to several statements, which only a statement of its own can hold. Where the pass does not lift (the opaque rows below), a nested interrupt is left inline and the build fails. See `docs/dev/language/interrupt-as-value.md` |
| statement tail call | stays | it is the pending call itself; also node calls are control flow and throw in value position |
| arguments of a bare method-call statement, `result.push(transform(item))` | hoist; the chain itself stays | the chain is the statement tail. A temp carries the post-call guard, so an argument that paused or was aborted stops the scope before the method runs |
| `if` conditions, `for` iterables, `match` scrutinees | hoist before the statement | single evaluation either way |
| `while` conditions with calls | loop rewritten: `while (true) { temps; if (cond) { body } else { break } }` | conditions re-evaluate per iteration; pre-pass they re-ran once per completed iteration on resume |
| the arguments of a tried call, `try f(g(x))` | each call becomes a temp that is a `try` of its own, marked as an argument; the tried call stays | a plain temp would move the call out of the error boundary. See "Calls in a `try` operand" below |
| the right side of `&&`, `\|\|`, `??` and `catch`, when it holds a call | the operator becomes an `if` statement, and the call a statement in it | the right side may never run, so it cannot move up. See "An operator with a call on its right" below |
| the left side of `catch` | hoist | it always runs, and `catch` does not stop a throw |
| the right side of `+=`, `-=`, `*=` and `/=` | hoist its arguments; the call itself stays | the call is the statement tail |
| the target of any of those, and both sides of `&&=`, `\|\|=` and `??=` | opaque | the target is a place to write to. The other three write only when the left side leaves them to |
| a call through a value, `asks[0]()` or `pick()()` | the chain becomes a temp | the same rule as for a method call. A call in the arguments, `asks[0](load())`, stays inline |
| if-expression branches | hoisted within, never across | an if-expression lowers to an `ifElse` whose branches are statement bodies, so a temp lands inside the branch it belongs to. `hoistPositions.test.ts` pins this against the pass |
| a checked cast, `x as T!` | becomes a temp, under the same rules as a call | a `@validate` validator is an Agency function, and a cast in the same statement as a pausing call would run it again on the resume |
| the `?` operator, `expr?` | the chain is split at each `?`: a temp, an `isFailure` temp, and an `if` that returns the temp | it is an early return, which has to be a step; a bare `foo()?` statement gets its own dispatcher case. See `docs/dev/language/unwrap-operator.md` |
| a `!` parameter check | not the pass's job: the check runs inside the function's step 0 | the check is emitted by codegen, not written in the source, so no statement exists to lift; step 0 runs once and a resume skips it. See the "step 0" section of `docs/dev/language/validation-annotations.md` |
| pipe stages | opaque | already memoized per step and failure-gated |
| pipe input | hoist | evaluated inline at statement level, outside the memoization |
| a pipe chain that is returned or passed as an argument, `return a \|> f \|> g` | the whole chain becomes a temp, and the statement uses the temp | only a pipe that is the value of an assignment gets a step for each stage (`PipeChainEmitter`). Left where it was, the stages would run in one step, and a pause in `g` would be refused because `f` had finished before it. `tests/agency/result/pipe-interrupt-returned.agency` covers both |
| a statement under `with approve`, `with reject` or `with propagate` | lowered like any other statement. One resulting statement keeps the `with`. More than one go in a `handle` block with the same handler | a `with` holds exactly one statement, and a temp outside it would run outside the handler the author wrote. See "A statement under `with`" below |
| `static` wrapped statements | opaque | `static` belongs to init-topsort |
| handler functions (`with (data) { }`) | never touched | a handler never pauses (the runtime refuses it), so no replay can re-run a call there; and handlers are safety infrastructure |
| lifted block bodies (comprehensions, fork branches, `as x { }` blocks) | hoisted within, never across | they own their frame; a temp crossing out would change per-item evaluation to once |
| module-level initializers | never touched | init-topsort owns them; they cannot pause |

The type checker refuses a checked cast to a tagged type wherever the pass does not lift it. `lib/preprocessors/hoistPositions.ts` models the three layers that decide this — which top-level nodes the pass enters, which statement kinds it extracts from, and which slots it skips — and its test runs the real pass on the same programs and asserts the two agree. So the residuals listed below for calls do not exist for casts: a cast in one of those positions is AG1017 (there is a line to move it to) or AG1019 (a module-level initializer or a parameter default, where there is not). A cast in a handler body gets AG1020, whose advice is to do the cast before the `handle` block, because the pass never rewrites a handler body and moving the cast to its own line inside it changes nothing. What any pausing Agency call should do in a handler body is still open.

`for (x in async getItems())` is refused before this pass runs (AG1026: `async` must start a statement or the right-hand side of a `let` or `const`; see `docs/dev/runtime/async.md`).

## Temp naming

`__hoist_N`, one counter per frame-owning scope (function, node, lifted block, fork branch), shared across every nested statement list inside it. Frame locals are flat, so per-list numbering would let a loop-body temp overwrite the temp a loop iterable re-reads on resume. Finalize bodies share their container's counter because they run on the container's frame. Seeding scans the scope for existing `__hoist_N` names and numbers above them — that seeding is the collision protection. There is deliberately no lint rule reserving the prefix: no other compiler-reserved prefix (`__block_N`, `__comprehensionItem`, `__substep_`) has one, and the seeding makes collision impossible regardless.

## An operator with a call on its right

```agency
const r = ready && load() && confirmDelete()
```

compiles as if this had been written:

```agency
let __hoist_0 = ready
if (__hoist_0) { __hoist_0 = load() }
if (__hoist_0) { __hoist_0 = confirmDelete() }
const r = __hoist_0
```

`load` runs only when `ready` is true, and each call has a step of its own. Without this, a pause in `confirmDelete` would be refused, because `load` had finished before it in the same step.

`lowerOperator` in `lib/preprocessors/hoistCalls.ts` builds these statements. The other operators differ in the `if`:

- `a || f()` runs `f` in the `else`.
- `a ?? f()` runs `f` when the temp is null.
- `load() catch ask()` needs one more temp, and unwraps a success in the `else`:

```agency
let __hoist_0 = load()
const __hoist_1 = isFailure(__hoist_0)
if (__hoist_1) { __hoist_0 = ask() } else { __hoist_0 = __hoist_0 catch null }
```

Rules:

- An operator is lowered only when its right side can pause or return early (`holdsCall`). `a && b.name` stays an expression.
- A chain of operators uses one temp from its first operand to its last.
- An operator that is a statement of its own, such as `ready && send()`, is lowered too. Nobody reads its value, so the temp is not read again.
- In the argument of a tried call, each of these statements stays inside the `try`. See the next section.
- A `?` on the left of `catch` is refused by the type checker (AG1021), although the pass could lift it. The `?` would return the failure from the function before `catch` could look at it.

## Calls in a `try` operand

```agency
const r = try add(first(), second())
```

compiles as if these statements had been written, where the comments show two fields no source syntax can set:

```agency
const __hoist_0 = try first()                          // isArgument, argumentTemps: []
const __hoist_1 = try second()                         // isArgument, argumentTemps: [__hoist_0]
const r = try add(__hoist_0.value, __hoist_1.value)    // argumentTemps: [__hoist_0, __hoist_1]
```

`walkTry` in `lib/preprocessors/hoistCalls.ts` builds them. All three compile to `__tryCall` (`lib/runtime/result.ts`), which receives the fields as its fourth argument:

- A `try` marked `isArgument` returns a wrapper the runtime builds: `{ thrown: false, value }`, or `{ thrown: true, failure }` when the call threw something `try` converts. `failure` is the failure the original `try` would have produced. A `Result` the call returns goes into `value`.
- Before running, every lifted call looks at the temps in `argumentTemps`. When one holds a throw, the call does not run. An argument returns the same wrapper. The tried call returns the wrapper's failure.
- Interrupts and an aborted result are not wrapped, so the guard after the assignment stops the statement.

So an argument that throws ends the `try` with its failure, no later argument runs, and a `Result` an argument returns is passed to the tried call as a value.

Rules:

- The runtime wraps every argument's value. Do not recognise a throw by the shape of a value an argument returned: returned data could then skip the tried call.
- The `tryExpression` slot in `expressionSlots.ts` stays `opaque`. Only `walkTry` reads a `try` operand.
- An operand that holds a nested interrupt, a checked cast, or a `?` is left whole.
- A `try` that is not the value of its statement becomes a temp, as a call does. In `for (name in try askNames() catch [])`, the list is then worked out once.
- A `try` in an argument of another `try` is wrapped once by each, so its value is read as `.value.value`.
- An operator with a call on its right keeps its `if`, and each part becomes an argument `try`:

```agency
const r = try send(ready && load())

let __hoist_0 = try ready                                  // isArgument
if (__hoist_0.value) { __hoist_0 = try load() }            // isArgument, argumentTemps: [__hoist_0]
const r = try send(__hoist_0.value)                        // argumentTemps: [__hoist_0]
```

- Under `with approve`, `with reject` or `with propagate`, the temps and the tried call go in a `handle` block with the same handler, as for any statement under `with`.
- A lifted argument is handed the same checkpoint, function name and arguments as the tried call, so its failure names the same function. It is handed no `destructiveRan` option. The tried call adds that mark to an argument's failure when the tried call is destructive (`stampTriedCall`), which is the mark the failure had when the operand was one expression.
- `walkNodes` visits `argumentTemps`, which is how the scope resolver finds those references.
- `try async f()` is refused before the pass (AG1026).

## A statement under `with`

```agency
const n = gatedN(inc(1), 2) with propagate
```

compiles as if this had been written:

```agency
handle {
  const __hoist_0 = inc(1)
  const n = gatedN(__hoist_0, 2)
} with propagate
```

The `withModifier` case of `rewriteStatement` lowers the inner statement with the function it uses for every statement.

Rules:

- One resulting statement stays under the `with`. A statement with nothing to lift compiles to the same code as before, and a call in a block body is lifted inside the block.
- More than one go in a `handle` block. The handler is registered before the first of them runs, and again on a resume that skips the finished ones (`Runner.handle`).
- `hoistPositions.ts` has no rule for `with`: a position is liftable under `with` exactly when it is liftable without it. So a checked cast or a nested interrupt in an argument is lifted, inside the handler.
- A `with` statement at the top level of a file is not touched. The pass enters only function and node bodies.
- An `async` call under `with` is lowered before this pass, which puts the statements it moves in a `handle` block of its own. See `docs/dev/runtime/async.md`.

`tests/agency/handlers/with-modifier-argument.agency` covers the three builtins with an interrupt from the argument and from the outer call.

## The error for a shape the pass does not cover

A statement the pass leaves whole can still make two calls. These are the shapes:

- `saved ??= save(stamp())`, and the same with `&&=` and `||=`.
- An argument of a call through a value, `asks[0](load())`.
- An index in the target of a compound assignment, `counts[pick()] += count()`.
- Two method calls in one chain, `builder.first().second()`. The base of the chain and every argument are lifted, and the calls in the chain stay together.
- A `try` operand that holds a nested interrupt, a checked cast, or a `?`.
- A block body nested inside one of these.

Here is one a user can write:

```agency
saved ??= save(stamp())
```

Say `stamp` finishes and `save` raises an interrupt that no handler settles. A resume would run `stamp` again, so the interrupt is rejected and nobody is asked. The rejection says

```
`save` paused, and this step called `stamp` before it. Move the first call to its own line.
```

A pause that is not a raise, such as a debugger stop, is not refused. There the resume stops with the same message as an error, and logs a statelog `runtimeError` event. The event is needed as well as the throw, because a throw becomes a failure at a function's boundary and the code after it can drop the failure.

Every frame also records its owner's scope name and module when it is claimed. A frame claimed by a function with another name throws

```
Resume desync: function "X" tried to claim the saved state of "Y".
```

The call matched but the function did not, for example because the step called a variable that now holds another function.

**Which code claims frames, and which merely runs on one.** Claiming (pulling a frame from the stack) and running on a frame are different events, and only claims stamp:

- Claim sites: generated function and node preambles, `blockSetup.mustache`, `forkBlockSetup.mustache` (all emitted by codegen), plus two hand-written TypeScript sites — `runPrompt` and `withResumableScope`.
- Runs-but-never-claims: the `finalize` closure builds a second Runner named `foo#finalize` on its container's own frame. It must not stamp; a constructor-side check would false-positive on every aborting finalize, which is the salvage path. This is why the Runner constructor knows nothing about stamping.

Empty scope names never stamp (the Runner defaults `scopeName` to `""`; an empty stamp would collide with the real owner later).
