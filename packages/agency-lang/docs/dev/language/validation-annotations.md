# `@validate` and `@jsonSchema` — internals

This document covers the implementation of the two type-annotation
features that landed together:

- **`@validate(fn1, fn2, ...)`** — attach one or more runtime validators
  to a type. The validators run at every `!` site whose resolved type
  reaches the annotation, including nested positions: object property,
  array element, record value, nullable branch, and union member. A
  validator is a **predicate**. It accepts by returning its input, or
  rejects by returning a failure. It may not transform the value.
- **`@jsonSchema({ ... })`** — attach JSON Schema metadata to a type so
  that structured-output LLM calls and downstream Zod consumers see it.
  Internally this becomes a Zod `.meta(...)` call.

The user-facing material lives in
[`docs/site/guide/type-validation.md`](../../site/guide/type-validation.md); the
broader `!`-validation model is in
[`docs/site/guide/schemas.md`](../../site/guide/schemas.md). This doc
focuses on how the implementation is wired up so future engineers can
change it safely.

---

## Pipeline overview

```
.agency source
   │
   ▼
parser  ─ tags parse as their own AgencyNode with name + arguments
   │     (arguments are arbitrary Expression nodes, not strings!)
   ▼
preprocessor.attachTags()
   │     moves standalone `tag` nodes onto the next attach-target
   │     node (typeAlias / functionDef / graphNode / assignment /
   │     functionCall). After this pass, `TypeAlias.tags`, etc. are
   │     populated.
   ▼
typeChecker.mergeTagSets()   ◄── only `validate` and `jsonSchema` merge.
   │     Other tags pass through verbatim per side. Called when a
   │     `typeAliasVariable` is resolved at a use-site that itself
   │     carries annotations.
   ▼
typescriptBuilder
   │     For each `!` site: decide whether to emit
   │         __validateType(value, zodSchema)               (zero-cost path)
   │     or
   │         await __validateChainRecursive(value, descriptor)
   │     The gate is `hasAnyValidateTag(resolvedType, aliasesFull)`.
   │
   │     For each `type Foo = ...` declaration whose body reaches any
   │     `@validate(...)` tag, the builder also emits
   │         (Foo as any).__agency_descriptor = <descriptor>;
   │     immediately after the Zod schema const. See the
   │     "`__agency_descriptor` contract" section below — this is the
   │     bit that future maintainers must be careful with.
   ▼
runtime/validateChain.ts
         __validateChain        — parse + linear validator chain
         __validateChainRecursive — walks the descriptor tree
```

---

## Tag arguments are `Expression[]`, not `string[]`

A tag in the AST is:

```ts
type Tag = {
  type: "tag";
  name: string;
  arguments: Expression[];  // ← arbitrary Agency expressions
};
```

Validators (`@validate(isEmail, somethingElse)`) are arbitrary
identifier expressions. `@jsonSchema({ ... })` takes an object literal
whose entries may contain spreads, identifiers, and literals.

[`lib/backends/typescriptGenerator/tagArgToTs.ts`](../../../lib/backends/typescriptGenerator/tagArgToTs.ts)
prints a tag argument as a TS source string. Only the restricted subset
the tag parser accepts is handled: literals, identifiers, calls, object
literals, array literals, value-access chains, and spreads. If you teach
the parser to accept new expression shapes inside tag args, extend
`tagArgToTs` to match. It throws `tagArgToTs: unsupported tag argument
expression type "..."` on anything else, so the failure lands at compile
time rather than at runtime.

---

## `mergeTagSets` — alias vs use-site

When a `typeAliasVariable` is resolved at a use-site that carries its own
tags, the alias's tags and the use-site tags need to be combined:

| Tag name      | Merge behavior                                                            |
| ------------- | -------------------------------------------------------------------------- |
| `validate`    | Concatenate argument lists. Validators run alias-first, use-site-last.     |
| `jsonSchema`  | Merge the two object literals; use-site keys win on conflict, **except** `description` whose plain-string values from both sides are concatenated with `\n`. Spreads are preserved verbatim. |
| _anything else_ | Pass through per side; not merged across alias/use-site.                  |

`@jsonSchema(...)` accepts one or more object-literal arguments per
tag, and may be stacked on the same target. Both forms flatten through
the same merge pass in `mergeJsonSchemaArgs`, which collects every
entry / splat from every object-literal argument before running the
description-concat and dedupe passes.

A malformed `@jsonSchema(...)` throws from
[`mergeTags.ts`](../../../lib/typeChecker/mergeTags.ts) with a
location-aware error. That covers a tag with no arguments at all, and a
tag whose argument is not an object literal. The parser does not reject
either earlier, because the tag-argument grammar is intentionally
permissive. See
[`jsonSchemaArgValidator.ts`](../../../lib/typeChecker/jsonSchemaArgValidator.ts)
for the dedicated check.

`appendMeta` in `typeToZodSchema.ts` calls `mergeJsonSchemaArgs`
itself whenever it sees more than one `jsonSchema` tag on a single
type, so the stack-or-multi-arg shape is uniformly merged before being
emitted as a single `.meta({...})` call.

---

## `hasAnyValidateTag` — the codegen gate

Lives in
[`lib/backends/typescriptGenerator/validationDescriptor.ts`](../../../lib/backends/typescriptGenerator/validationDescriptor.ts).

This is the predicate that decides which validation path the builder
takes:

- **No `@validate` anywhere in the resolved type** → emit
  `__validateType(value, zodSchema)` (the existing, zero-cost path).
- **At least one `@validate` somewhere** → emit
  `await __validateChainRecursive(value, descriptor, __ctx)`.

`hasAnyValidateTag(t, aliasesFull?, seen?)` walks the resolved type
structurally and, crucially, follows non-generic `typeAliasVariable` and
`genericType` references via the `aliasesFull` map. `resolveTypeDeep`
leaves those references intact for "codegen-by-name" purposes, so without
this manual lookup an `@validate` reachable only through a named alias
would be silently dropped from gating. The `seen` set guards against a
recursive alias referring back to itself.

---

## `__agency_descriptor` contract — the part that bites

This is the most important section of this document. If you change how
type aliases are emitted, **read this section first**.

### The problem

`@validate(isEmail)` references an identifier (`isEmail`) that lives in
some specific module's scope. If a use-site says `const e: Email! = ...`
and we naïvely inlined `Email`'s validator chain at the use-site, we'd
emit something like:

```ts
await __validateChainRecursive(e, {
  kind: "leaf",
  schema: z.string(),
  validators: [isEmail],   // ← but `isEmail` isn't imported here!
}, __ctx);
```

The consumer doesn't import `isEmail`. The validators (and any
schema-helper consts like `emailFormat`) live in the alias-defining
module.

### The solution

When the type alias is emitted, the builder attaches the runtime
descriptor to the schema const itself:

```ts
export const Email = z.string().meta({ format: "email" });
export type Email = z.infer<typeof Email>;
(Email as any).__agency_descriptor = { kind: "leaf", schema: Email, validators: [isEmail] };
```

`__agency_descriptor` is a non-enumerable side-channel between the
Zod schema and the validation runtime. It's:

- attached by `processTypeAlias` in `typescriptBuilder.ts` to any alias
  whose body or tags reach a `@validate`, gated by `hasAnyValidateTag`;
- read at the use-site via `(Email as any).__agency_descriptor`, gated on
  the reference side by `hasAliasValidate(entry, aliasesFull)` in
  [`validationDescriptor.ts`](../../../lib/backends/typescriptGenerator/validationDescriptor.ts);
- never read eagerly. The use site emits a `{ kind: "ref", get: () => ... }`
  node instead, and the walker resolves it at validation time. An eager
  read is a TDZ crash for a forward reference, and silently `undefined`
  for a self-reference whose assignment is still in progress.
- combined with use-site validators inside `get()`, via
  `withUseSiteValidators`, which binds the base through an IIFE so it is
  evaluated exactly once:
  ```ts
  ((__d) => ({ ...__d, validators: [...(__d?.validators ?? []), ...useSite] }))(base)
  ```

### What you must never do

- **Don't skip emitting `__agency_descriptor`.** The assignment is the
  bridge between the alias's module-local validator identifiers and any
  downstream consumer. Without it, validation silently no-ops.
- **Don't serialize it.** `__agency_descriptor` is not part of the
  checkpoint state and must never be. It's a runtime-only handle that
  recovers on every fresh module load.
- **Don't rename `__agency_descriptor` without grepping for it.** Both
  the writer (`typescriptBuilder.ts`) and the reader
  (`validationDescriptor.ts`) name it as a magic string.

### Why not export the descriptor instead?

We could export a second const (`Email_descriptor`) alongside `Email`
and have the use-site import it. We don't, because:

1. It doubles the import surface of every annotated alias.
2. It breaks `import { Email }` patterns (the user would have to
   remember a parallel import for validation).
3. It pushes work onto every consumer file's import management.

Attaching to the schema const is a one-time emission with no consumer
overhead.

---

## `TypeValidationDescriptor` — the recursive shape

Defined in [`lib/runtime/validateChain.ts`](../../../lib/runtime/validateChain.ts):

```ts
type TypeValidationDescriptor =
  | { kind: "leaf"; schema; validators }
  | { kind: "object"; schema; validators; properties: Record<string, _> }
  | { kind: "array"; schema; validators; element: _ }
  | { kind: "record"; schema; validators; value: _ }
  | { kind: "union"; schema; validators; branches: Array<{ test; descriptor }> }
  | { kind: "nullable"; schema; validators; inner: _ }
  | { kind: "ref"; get: () => TypeValidationDescriptor };
```

`walk()` recurses on `descriptor` and `value` in lockstep:

- `ref` → dispatched **before** the own-validator step, because a ref
  carries no schema and no validators of its own. It calls `get()` and
  walks the result at the same depth.
- `array` → run own validators on the array, then recurse into each
  element with the `element` descriptor;
- `object` → run own validators, then recurse into each property with
  `properties[key]`;
- `record` → run own validators, then walk every entry value against the
  one `value` descriptor. Keys are schema-checked only. The walker writes
  results with `Object.defineProperty`, so a key like `__proto__` stores
  an entry instead of rewriting the prototype.
- `union` → run own validators, then dispatch to the first branch whose
  `test(v)` passes (the test is a Zod `safeParse` predicate);
- `nullable` → if value is null/undefined, success unchanged; else
  recurse into `inner`;
- `leaf` → run own validators only.

Two caps keep the walk terminating. Depth is capped at 64 by default and
configurable through `opts.maxDepth`. On overflow the walker returns:

```ts
{ reason: "validation recursion depth exceeded", limit, kind, valuePreview }
```

Consecutive `ref` hops are capped separately at
`MAX_CONSECUTIVE_REF_HOPS` (8), because a ref chain does not increment
depth. Structural kinds reset the hop count, so the cap only bounds
degenerate `ref → ref` chains. Codegen already rejects the alias shapes
that would produce one, so this is belt and braces: runtime termination
must not depend on a compile-time guard staying airtight.

`previewValue` builds the cycle-safe, length-bounded JSON snippet. It is
private to `validateChain.ts`.

---

## Where a `!` parameter is checked: step 0

A function checks its `!` parameters inside step 0, the `runner.hook(0, ...)`
that also fires `onFunctionStart`. Shortened, the generated code for a
function with one plain and one checked parameter is:

```ts
const __schedule_paramChecks = {        // once per module, next to the function
  when: {
    typeText: "Stamp",
    validate: __descriptorCheck(() => ({ kind: "ref", get: () => (Stamp as any).__agency_descriptor })),
  },
};
async function __schedule_impl(__run: __Run, label: string, when: string) {
  ...
  __stack.args["label"] = label;        // a plain parameter: stored on every entry
  if (!Object.hasOwn(__stack.args, "when")) {
    __stack.args["when"] = when;        // a `!` parameter: stored on the first entry
  }
  const __overridden = __takeArgOverrides(__ctx, __stack, ["label", "when"]);
  if (__overridden !== undefined) {     // a resume's --arg or restore(cp, { args })
    label = __stack.args["label"];
    when = __stack.args["when"];
  }
  ...
  try {
    await __withChildRun(..., async (__run) => {
      await runner.hook(0, __run, async (__run) => {
        await __checkParams(__run, runner, __stack, "schedule", __schedule_paramChecks, ["when"]);
        if (runner.halted) {
          return;
        }
        __activation.__destructiveRan = __activation.__destructiveRan ?? false;
        await callHook(__run, { name: "onFunctionStart", ... });
      });
      await runner.step(1, ...);        // the body starts here
    });
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false);
      }
      return runner.haltResult;
    }
  }
}
```

The checks table has one entry per `!` parameter: the type text for the
failure message, and the check for the type. `__schemaCheck` wraps a zod
schema for a type that runs no validator, and `__descriptorCheck` wraps a
descriptor for a type that reaches a `@validate` tag, the same split
`validateExpr` makes for a checked cast. The table is declared once at
module level, and each check builds its schema or descriptor the first
time it runs and keeps it. `__checkParams` in
`lib/runtime/paramChecks.ts` runs the named checks in order. It reads each
argument from the frame, halts the runner with the `__invalidArgument`
failure on the first miss, and stores the checked value back on each
pass. The body's steps see the halt and skip, and the function returns
the failure.

A node checks its `!` parameters the same way, in its substep 0 before
`onNodeStart` (`nodeStartHook` in `typescriptBuilder.ts`), with the same
checks table. A node's result is `{ messages, data }`, so `__checkParams`
reads `runner.isNodeContext` and, in a node, halts with the refusal as
`data`. A refused argument skips the node's body and its `onNodeStart`
callback. The node's arguments are copied from the graph state only
when the node is not resuming, so a resume keeps the checked values the
way a function's first-entry store does.

The message names each field inside the argument that did not fit, read
from zod's issue list. An optional field is a union with `null`, and its
`null` option only says the value was not null, so it is set aside before
the other options are read. That is what turns `sort: "cheapest"` into
`sort: expected one of "price", "throughput", "latency"` and not
`Invalid input`. `schemaProblems` gives the same field list for a failed
checked cast; Agency code reaches it as `_schemaProblems` from
`agency-lang/stdlib-lib/schemaProblems.js`.

### Why step 0

A `@validate` function is an Agency function, so it claims a frame from
the state stack when it runs. On a resume the stack hands out the saved
frames in order. A check that ran outside every step would run on every
resume, and when the function had paused inside a callee, the validator
would claim that callee's saved frame and the run would stop with
`Resume desync: function "check" tried to claim the saved state of "ask"`.
Step 0 runs once and is skipped by any resume whose counter is past it,
so a validator never runs twice for one call.

Every argument is stored in the preamble, before any step, so a
checkpoint taken at function entry (a pause requested while the function
is being entered, or a guard trip at hook 0) holds a complete frame for
the debugger, the logs viewer, and `restore(cp, { args })`. A plain
parameter is stored on every entry, by the rules in "The arguments of a
resumed call" in `docs/misc/stateStack.md`. A `!` parameter is stored only when
the frame has no slot for it yet, because a check can change the value:
zod drops unknown keys, so `{ "type": "daily", "extra": 1 }` becomes
`{ "type": "daily" }` in step 0. A fresh frame is empty, so the first
entry stores the argument as given. A resume re-enters with the saved
frame, whose slot holds the checked value, and the argument as given
must not overwrite it. A default that names an earlier parameter reads
the argument as given, before its check.

The destructive flag is set after the checks. A `destructive def` commits
its whole body at entry, but a refused argument never enters, so the
failure leaves with `destructiveRan` false. The exit stamp reads the flag
with `?? false` because a halt from step 0 happens before the flag is set.

`onFunctionStart` reports the arguments as given, not the checked values.

### Overridden arguments are applied as given

A resume can replace a paused function's arguments: `agency resume --arg`
through `restoreForResume`, and `restore(cp, { args })` through
`applyRestoreSignal`. Both leave the values in `_pendingArgOverrides` on
the execution context, keyed by module and scope name. When the function
re-enters, `__takeArgOverrides` in `lib/runtime/argOverrides.ts` writes
the overrides that name a parameter into the argument slots, clears the
pending overrides, and returns the overridden names. It runs in the
preamble of every function, before step 0.

An overridden `!` argument is not checked, except in one case. A resume
skips step 0, so the body sees the override as given: `restore(cp, {
args: { spec: "nope" } })` inside `plan(spec: { type: "daily" }!)` puts
`"nope"` in `spec`. The one case that is checked is a frame that paused
before step 0 ran (`runner.hook` can pause or trip a guard before it
reads the counter), because the override is written first and step 0
then checks it. The gap is #1198. Checking in place after step 0 was
tried and dropped: a `@validate` function run during a resume replay
claims the paused callee's saved frame, and a failed check leaves that
callee chain queued. Restarting the function with the new arguments
would throw away the interrupt approval the resume carries. The issue
records the option left, a validator run on a scratch stack.

The responders a compiled module exports, `respondToInterrupts` and its
serve twin, take local overrides only; argument overrides reach a
function through `agency resume` and `restore`.

### An edited checkpoint is not re-checked

Before step 0 existed, every entry re-ran a `!` check on the argument as
given, so a checkpoint whose argument slot had been edited by hand was
checked again on resume. That re-run is what desynced the stack whenever
the validator was an Agency function, so it only ever held for types
checked by zod alone. Now a resume keeps the saved slot and skips step 0,
so an edited slot reaches the body unchecked, like every other local in
the frame. The guard for an edited checkpoint is its signature
(`docs/dev/runtime/checkpoint-integrity.md`); the gap is recorded under
B2 in `docs/dev/security/roadmap.md`.

### A validator that pauses

A checked cast, `x as T!`, supports a validator that raises an interrupt:
the hoist pass puts the cast on its own step, the assignment's interrupt
guard halts with the interrupts, and on resume the step re-runs and the
validator re-enters its own saved frame. A `!` parameter check does not.
`__checkParams` gets the interrupt list back, and halts with a failure
that says the parameter could not be checked and points at a cast on its
own line.

A validator that was aborted is different. When the user cancels or a
guard trips while a `@validate` function is running, the walk hands back
an `AbortedResult`, not a failure. `__checkParams` rethrows it as the
abort exception, so the function's catch turns it back into an aborted
result and the abort travels up as it would from any other step. A
checked cast does the same with `isAborted` right after its interrupt
guard. Treating the abort as a failed check would report the parameter
as invalid and let the current step keep running on a stopped run.

Adding the support would go through step 0, since a pause inside it
leaves the counter at 0 and the hook re-runs on resume. Two gaps have to
close first. The walk runs a type's validators one after another in plain
TypeScript, so when the second pauses, the resume re-runs the first,
which has no saved frame, and it claims the second's; casts have the same
gap. And an override check that paused would leave the raw value in the
frame with the override already consumed.

---

## Validator dispatch

A validator is either an Agency `def` (`AgencyFunction`) or a plain JS
function:

```ts
type AgencyValidator =
  | ((value: unknown) => Promise<ResultValue> | ResultValue)
  | AgencyFunction;
```

`callValidator(v, value)` dispatches:

- **`AgencyFunction`** → `.invoke({ type: "positional", args: [value] })`.
  This is the same machinery as a regular Agency call, so the validator
  can call other Agency functions.
- **plain function** → called as `v(value)`.

`runValidator` wraps `callValidator` and then calls `assertNotModified`,
which enforces the predicate contract described next.

Plain JS validators are first-class: users can import `success` /
`failure` from `agency-lang/runtime` and write any validator they want
in TS, then reference it from `@validate(...)`. See
[`tests/agency/validation/validatePlainJsFunction.agency`](../../../tests/agency/validation/validatePlainJsFunction.agency)
for the end-to-end test that proves this works.

### Validators are predicates, not transforms

A validator may only accept or reject. To accept it returns
`success(value)` carrying **the same value it was handed**, compared by
`Object.is`. To reject it returns a failure. Returning a different value
throws:

```
validator 'toUpper' modified the value; validators may only accept
(return the input) or reject (return a failure)
```

`assertNotModified` in `validateChain.ts` enforces this. The comparison
uses `Object.is` rather than `!==` so a `NaN` handed straight back is
obeying the contract and is not punished for it. Identity matters, not
equality: rebuilding an equal object counts as a modification, and the
loud error is the feature.

[`tests/agency/validation/validateTransform.agency`](../../../tests/agency/validation/validateTransform.agency)
pins this. If that test ever passes with a transformed value instead of
erroring, the check has degraded to silently ignoring returned values,
which is exactly the failure mode the loud error prevents.

### Parameterized validators via PFA

`std::validation` (`stdlib/validation.agency`) ships parameterized
validators (`min`, `max`, `minLength`, `maxLength`, `matches`) as
ordinary two-argument Agency `def` functions where the configuration
parameter comes first and the value comes last. Users bind the configuration via Agency [partial
application](../../site/guide/partial-application.md) inside the tag:

```agency
@validate(min.partial(n: 0), max.partial(n: 150))
type Age = number
```

The restricted tag-argument grammar accepts
[`valueAccess`](../../../lib/parsers/parsers.ts) expressions (see
`restrictedTagArgParser`), so `min.partial(n: 0)` parses inline.
[`tagArgToTs`](../../../lib/backends/typescriptGenerator/tagArgToTs.ts)
prints it as `min.partial({ n: 0 })` — `AgencyFunction.partial` takes a
single `Record<string, unknown>` of bindings at runtime, and the
all-named-args shape of a PFA tag arg is collapsed into that object
literal.

At descriptor-construction time, `min.partial({n: 0})` evaluates to an
`AgencyFunction` (the imported `min` is an eager Agency `def` export, so
the binding is live). The descriptor stores that AgencyFunction. When
validation fires, `callValidator` dispatches the AgencyFunction through
`invoke({ type: "positional", args: [value] })` — the same machinery as
any other Agency call — and `n` is already bound, so the underlying
two-arg `min` runs with `(n, value)`.

This means there is no runtime factory helper and no static-init
race: the cost of "make this work for `static const` imports" is paid
once in the parser/printer and never again at runtime. If you add new
parameterized validators, just add a normal `def`, put the config
parameter(s) first and the value last, and document the PFA call shape.

---

## `@jsonSchema` — Zod `.meta(...)`

Implemented in
[`lib/backends/typescriptGenerator/typeToZodSchema.ts`](../../../lib/backends/typescriptGenerator/typeToZodSchema.ts)
as `appendMeta(...)`. It looks up the `jsonSchema` tags on a type, merges
their object-literal arguments through `mergeJsonSchemaArgs`, renders the
result via `tagArgToTs`, and tacks a `.meta({...})` onto the Zod schema.
This must be the **last** call in the chain because Zod's API requires
it. Every call site that finishes a Zod expression for a type should
route through `appendMeta`.

The metadata becomes available at runtime via:

- `Email.meta()` — Zod's meta accessor;
- `z.toJSONSchema(Email)` — emits a JSON Schema object that includes the
  metadata (so structured-output LLM calls pick it up).

Runtime tests in
[`lib/backends/typescriptGenerator/jsonSchemaAnnotation.test.ts`](../../../lib/backends/typescriptGenerator/jsonSchemaAnnotation.test.ts)
compile a small Agency program, dynamically import the generated TS,
and assert that the metadata appears both via `.meta()` and via
`toJSONSchema`. That's the closest thing to a real end-to-end test
since `.meta()`'s semantics only matter at runtime.

---

## Files of record

| File                                                                                  | Role                                                                  |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `lib/preprocessors/typescriptPreprocessor.ts` — `attachTags()`                        | moves standalone `tag` nodes onto their target nodes                  |
| `lib/typeChecker/mergeTags.ts`                                                        | merges `@validate` / `@jsonSchema` across alias-and-use-site          |
| `lib/typeChecker/jsonSchemaArgValidator.ts`                                           | shape-checks `@jsonSchema(...)` arguments                              |
| `lib/backends/typescriptGenerator/validationDescriptor.ts`                            | builds the descriptor TS IR + `hasAnyValidateTag` predicate           |
| `lib/backends/typescriptGenerator/typeToZodSchema.ts` — `appendMeta()`                 | attaches `.meta(...)` for `@jsonSchema`                               |
| `lib/backends/typescriptGenerator/tagArgToTs.ts`                                      | prints a tag argument as a TS source string                            |
| `lib/backends/typescriptBuilder.ts`                                                    | emits `(Alias as any).__agency_descriptor = ...` and `!`-site validation calls |
| `lib/runtime/validateChain.ts`                                                        | `__validateChain` / `__validateChainRecursive` / the predicate-contract check |
| `lib/runtime/paramChecks.ts`                                                          | `__checkParams`: runs a function's `!` parameter checks from step 0, halts on the first miss, stores the checked values; `__schemaCheck` and `__descriptorCheck`, the memoized checks the table holds |
| `lib/runtime/argOverrides.ts`                                                         | `__takeArgOverrides`: writes a resume's argument overrides into the frame before step 0 and returns the overridden names                             |
| `lib/runtime/invalidArgument.ts`                                                      | `__invalidArgument`: rewords a failed `!` parameter so a model calling the function as a tool can correct it |
| `stdlib/validation.agency`                                                            | the pre-baked validators and the annotated aliases (`Email`, `NumberInRange`, …) |

---

## Things to remember when changing this code

1. **Tag argument types are `Expression[]`.** Never assume a single-arg
   string. Use `tagArgToTs` or destructure carefully.
2. **`__agency_descriptor` is the only path from an alias's
   module-local validator to a downstream consumer.** Never break the
   `(Alias as any).__agency_descriptor = ...` emission.
3. **`hasAnyValidateTag` is the gate.** Adding new wrapper types
   (alongside `arrayType`, `objectType`, `unionType`, etc.) requires a
   case in this function or `@validate` will silently disappear.
4. **`__agency_descriptor` is not serialized.** It re-attaches on
   module load. Don't add it to checkpoint state.
5. **`mergeTagSets` only merges `validate` and `jsonSchema`.** Other
   tags (`@goal`, `@optimize`, etc.) flow through per side and must not
   be combined across alias/use-site.
6. **Malformed `@jsonSchema(...)` throws synchronously** from
   `mergeTagSets` — keep that loud, don't swallow it.
7. **Validators may be async but may NOT transform the value.**
   `assertNotModified` throws when a validator returns a value that is
   not `Object.is`-identical to its input. Tests in
   `tests/agency/validation/` cover the boundary cases: array element,
   nested object, nullable, and the transform refusal.
8. **`ref` and `record` are real descriptor kinds.** A new structural
   kind needs a case in `walk()` AND a producer in
   `validationDescriptor.ts`, or it will not validate.

---

## Value parameters and substitution

Value-parameterized type aliases — `type NumberInRange(low: number, high: number) = number`
— let users lift a tag's numeric (or string) literals out to the alias
declaration and re-supply them at every use site. Substitution is purely
compile-time; the runtime walker, descriptor format, and `__validateChain`
helpers are unchanged.

### The substitution pass

`lib/typeChecker/valueParamSubstitution.ts` is the single source of
truth. It exports:

- `substituteValueArgsInExpression(expr, bindings)` — walks the
  restricted tag-arg expression subtree (literals, identifiers, object
  literals + spreads, `valueAccess` chains incl. PFA method-call args)
  and replaces any `variableName` whose `value` matches a key in
  `bindings` with a structural clone of the bound `Expression`. Nodes
  outside the restricted subset pass through unchanged. The input tree
  is never mutated.
- `substituteValueArgsInTag(tag, bindings)` — convenience wrapper that
  maps the substitution over `tag.arguments`.
- `substituteValueArgsInType(vt, bindings)` — walks a `VariableType`
  tree and rewrites any inner `typeAliasVariable` / `genericType` whose
  own `valueArgs` reference a name in `bindings`. Required so wrapping
  aliases (`type EvenInRange(low, high) = NumberInRange(low, high)`)
  can forward their value parameters to inner instantiations.
- `applyValueArgs(entry, valueArgs, aliasName)` — the canonical entry
  point: validates arity (filling missing tail args from
  `valueParams[i].default`, throwing on missing-required or
  too-many-args), builds the bindings map, then returns a fresh
  `TypeAliasEntry` whose `tags` and `body` are both substituted. Best-
  effort literal type-check on each argument; non-literal args are
  accepted and deferred.

### Where it fires

In `lib/typeChecker/assignability.ts`, `resolveType` calls
`applyValueArgs` whenever it resolves a `typeAliasVariable` or
`genericType` whose entry has `valueParams`. Type-param substitution
happens first (existing path); value-arg substitution runs on the
result. The substituted entry's tags then flow through the existing
`attachAliasTags` + `mergeTagSets` chain unchanged.

### The shared `staticTagArgParser`

A single combinator backs every place that needs the restricted
expression subset:

1. Tag arguments inside `@validate(...)` and `@jsonSchema(...)`.
2. Default-value expressions for value params (`= 0`).
3. Use-site value-arg expressions (`Age(18)`).

Centralizing the rule keeps "static consts and value-param identifiers
are OK; bare function calls are not" defined exactly once. PFA
(`min.partial(n: low)`) stays allowed because it's a method call on an
identifier, not a bare function call.

### Codegen divergence

Value-parameterized aliases are deliberately *not* emitted as top-level
Zod schemas:

- **No top-level `const AliasName = z....` emission.**
  `typescriptBuilder.ts` skips the const for aliases with
  `valueParams`. There's no single schema for `NumberInRange` without
  arguments.
- **No `(AliasName as any).__agency_descriptor` side-channel.** A single
  descriptor object would have to encode specific value args, and there
  are none until a use site supplies them.
- **A validated one emits a descriptor FACTORY instead.**
  `processTypeAlias` emits `function NumberInRange(low, high) { return
  <descriptor> }` in the alias's own module, with each value param's
  declared default baked into the signature. Use sites reference it by
  CALL, `NumberInRange(0, 150)`, so its validator identifiers stay in
  that module's scope and a same-named local in the consumer cannot
  shadow them. The factory body is built from the UNRESOLVED alias body:
  deep-resolving it would inline an inner alias's validators back into
  this factory, re-introducing the cross-module leak the factory exists
  to remove.
- **Use-site inlining for the schema, and for non-validated aliases.**
  `typeToZodSchema.ts` and `validationDescriptor.ts` both branch on
  `isValueParamInstantiation(vt, entry)`, defined in
  `valueParamSubstitution.ts`. It is the single canonical predicate for
  "this reference is a value-param instantiation". The Zod schema is
  always inlined at the use site with substituted tags driving
  `appendMeta`. On the descriptor side, only a NON-validated alias
  inlines. A validated one takes the factory-call path above, and a
  combined type-param plus value-param alias inlines too, because its
  schema depends on a type argument that only exists at codegen.
- **Object-property merge also substitutes.** The object-property branch
  of `mapTypeToSchemaInner` looks up alias-level tags to merge them onto
  the property. When the property is a value-parameterized
  instantiation (e.g. `age: NumberInRange(0, 150)`), the alias tags it
  pulls in are run through `applyValueArgs` *first* — otherwise the
  outer `.meta(...)` chain on the property would emit out-of-scope
  value-param identifiers (e.g. `low`, `high`).

The codegen divergence rule is expressed in exactly one predicate,
`isValueParamInstantiation`. Adding a new emission site that handles
`typeAliasVariable` should consult the same predicate to stay
consistent.

### The factory call is deferred

A use site of a validated value-param alias emits
`{ kind: "ref", get: () => GreaterThan(minAge) }` rather than the bare call,
and `get` caches its first result. A top-level `type Age = GreaterThan(minAge)`
runs at module load, before static init, so an eager call would hand the
factory the uninitialized-static sentinel (issue #440). The walker resolves
the ref at validation time, when every static exists.

Use-site validators are merged by the runtime's `__withUseSiteValidators`,
which wraps a ref so the merge happens on the descriptor it resolves to. The
walker follows a ref before it reads validators, so validators set on the ref
itself would never run.

The checker's AG7007 rejects a value argument that is not a literal, a
`static const`, an import, or an enclosing value parameter. The generated
factory call is module-level JavaScript, and nothing else is an identifier
there.

### Why inline-at-use-site instead of a schema factory function?

A natural alternative is to emit a factory:

```ts
const NumberInRange = (low: number, high: number) =>
  z.number().meta({ minimum: low, maximum: high });
```

We chose inline-at-use-site for the **Zod schema**. The trade-off below
was the original reasoning. It still holds for schemas, and for the
descriptors of non-validated aliases. The descriptors of *validated*
value-param aliases have since moved to the factory shape described
above, because keeping validator identifiers inside their defining
module mattered more than the duplication argument.

| Concern | Factory emission | Inline at use site (chosen) |
|---|---|---|
| Generated TS size | Smaller (one definition per alias) | Duplicated per instantiation |
| Single place to debug | ✓ | ✗ |
| Object-property merge | Complex — must *call* the factory and then mergeTagSets the result | Plugs into existing pipeline directly |
| Descriptor side-channel | Needs `Alias.descriptor = (...) => ({...})`, a new runtime mechanism | Inline reuses the descriptor walker |
| Tag-merge symmetry with bare aliases | Diverges (bare alias is a value, parameterized is a factory) | Same code path for both |
| Use-site tag composition | Needs runtime composition (`NumberInRange(0, 150).pipe(z.refine(...))`) | `mergeTagSets` at codegen, single chain |

Every other piece of the validation infrastructure
(`mergeTagSets`, `appendMeta`, descriptor walker,
`__agency_descriptor` lookup) deals in *values*, not factories.
Switching to factories would mean touching all of them — a much larger
surface change for a smaller-generated-code win. If the duplication
ever shows up as a real cost (large programs with many instantiations),
the factory pattern is the natural follow-up.

### Substitution-time safety net

The TypeScript printer should never see an unsubstituted value-param
identifier. There are two layers of defense:

1. **Substitution-time assertion (primary).** `applyValueArgs` walks
   the substituted tags + body looking for any `variableName` whose
   value is still in the alias's `valueParams` set. If any are found
   it throws `value param 'X' left unsubstituted in @<tag> on <alias>`
   immediately, with the alias and tag names in the message. Triggers
   for missing substitution at the substitution boundary itself, not
   downstream at codegen.
2. **`tagArgToTs` guard (secondary).** Accepts an optional
   `valueParamNames` set and throws the same error if a leftover
   identifier matches. Currently the production call sites all go
   through `applyValueArgs` first, so this guard exists as a
   belt-and-suspenders check.

### Files of record (value-parameterized additions)

| File | Role |
|------|------|
| `lib/typeChecker/valueParamSubstitution.ts` | The substitution pass + `applyValueArgs` |
| `lib/typeChecker/valueParamSubstitution.test.ts` | Unit tests for every branch |
| `lib/typeChecker/assignability.ts` | Calls `applyValueArgs` during `resolveType` |
| `lib/backends/typescriptGenerator/typeToZodSchema.ts` | Inlines substituted schemas at use sites |
| `lib/backends/typescriptGenerator/validationDescriptor.ts` | Emits a factory CALL for a validated instantiation, inlines a non-validated one |
| `lib/backends/typescriptBuilder.ts` | Emits the descriptor factory, or nothing, instead of a top-level schema const |
| `stdlib/validation.agency` | Pre-baked `NumberInRange`, `StringWithLength`, `MatchesPattern`, `BoundedArray<T>` |
