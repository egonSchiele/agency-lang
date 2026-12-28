# `AgencyFunction`

> **User docs.** TS authors writing helpers called from Agency code don't need to wrap their functions — see [docs/site/guide/ts-helpers.md](../../site/guide/ts-helpers.md). `AgencyFunction` is what codegen emits around every Agency `def`; this page is for codegen and runtime maintainers.

## What it is

`AgencyFunction` (defined in [lib/runtime/agencyFunction.ts](../../../lib/runtime/agencyFunction.ts)) is a wrapper around a plain JS implementation function that adds the metaprogramming Agency `def`s rely on:

- **Named-argument resolution** — `def foo(a: number, b: string)` can be called positionally, named (`{a: 1, b: "x"}`), or with a mix. `AgencyFunction.invoke` reconciles call sites with the formal parameter list.
- **Block arguments** — Agency `def f(label: string, block: () -> any)` can be called as `f(label: "x") as { ... }`. The named descriptor carries the trailing block in its own `blockArg` field, and `resolveArgs` binds it by name to the last non-variadic parameter.
- **UNSET defaults** — Optional parameters use a sentinel (`UNSET`) so the body can distinguish "explicitly passed `undefined`" from "not passed at all", which matters for the `defaults` and `partial` semantics.
- **Variadics** — `def f(...items: number[])` resolves trailing positional args into an array.
- **Tool metadata** — `toolDefinition` is what `runPrompt` reads when dispatching LLM tool calls. It carries `{ name, description, schema }`, which `buildToolDefinition` in [lib/backends/typescriptBuilder.ts](../../../lib/backends/typescriptBuilder.ts) derives from the Agency signature and the docstring. `returnSchema` is a thunk for the zod schema of what a call returns, from the declared return type with a `Result` unwrapped to its success type, emitted for exported defs only and built when first asked, not at load. It is null when no return type is declared, the type holds a function or a `regex` anywhere, or the type reaches an alias that refers to itself and that the module does not import by name; `std::workflow`'s `catalog` turns it into JSON Schema for a tool picker.
- **`.partial(args)`** — returns a new `AgencyFunction` with some args pre-bound. Used by codegen for Agency-level partial application.
- **`.preapprove()`** — returns a copy whose body runs under an auto-approve handler, pushed for the duration of every call via `withPushedHandler`. The handler approves `request_approval` interrupts, but passes on `std::guard` ones, because a bare approve on a guard trip grants no budget and the trip machinery treats that as a runtime error.
- **`.describe(text)`** — set or override the tool description shown to the LLM.
- **`.rename(name)`** — give a derived tool a distinct name. `.partial()` and `.describe()` keep the base name, so several tools derived from one function collide in a single `llm({ tools })` call unless you rename them.
- **Retry-safety markers** — `markers` carries the `destructive` and `idempotent` flags the tool loop and the MCP adapter read off a registered tool.
- **Source file** — `sourceFile` is the absolute path of the `.agency` file the function was defined in, or null. The compiler writes the path from the compiled `.js` file to its source into the module's prelude, and the module joins it to its own folder when it loads: `const __sourceFile = path.join(__dirname, "notes.agency")`. Every `def`'s `create` call passes `__sourceFile`. The path is relative so that a built project still finds its sources after it moves, and so that compiled output holds no folder names from the machine that built it. The line uses `join` because in a browser `__dirname` is a URL, and the portable `path.resolve` then reads `process.cwd()`, which throws. A Windows build machine writes the path with backslashes, which Node's `path.join` reads. In a browser, nothing reads the value. `sourceFile` is null for six kinds of function value: a block, a builtin, a tool built by `createTool`, code that `run` compiles for a subprocess, a function from a module compiled by an older Agency, and the stub `revive` builds for a function whose module the process never loaded. `toolRefs` in `lib/stdlib/workflow/tools.ts` reads it to write a workflow's imports.
- **Marker, brand, and label** — `__agencyFunction`, `name`, `module`, `registeredName`, and `sourceFile` are own non-writable, non-configurable properties, defined in the constructor. An assignment or `Object.defineProperty` on them throws. `isAgencyFunction` reads the marker, requires a callable `invoke`, and is the runtime's own check; it accepts a function from another copy of the runtime. `isBranded` checks a private field, which nothing made from data carries. A checkpoint uses it to decide what to store as a function, and `toolRefs` uses it because a workflow's imports are written from the label. `derive` is a private method (`docs/dev/security/trusted-modules.md`, decision 4).
- **Capabilities** — `capabilities` carries what the function's own `@capabilities` tag names. `invoke` checks it against the run's host before argument resolution, through `enterCallable` in [lib/runtime/capabilities.ts](../../../lib/runtime/capabilities.ts), and returns the host's refusal as the call's failure when one is missing. The body, and the handlers it would push, never begin. See [capabilities.md](./capabilities.md).

## What the model sees for each argument

`buildToolDefinition` builds one schema entry per parameter, and
`__paramSchema` (`lib/runtime/paramSchema.ts`) finishes each entry that has
a `@param` line, a default, or both:

- **The description sits on the argument.** `liftParamDocs`
  (`lib/utils/paramDocs.ts`) takes each `@param` entry out of the
  docstring, and the text becomes that argument's `description` in the JSON
  schema. It finds entries the way `agency doc` and `.partial()` do, so an
  `@param` line inside a fenced example is not an entry. An entry may
  hold a `${...}`: a docstring can only interpolate a constant, and
  `docStringWithConstants` (`lib/typeChecker/docStringConstants.ts`)
  writes the constant's text in first. An entry for a name that is not a
  schema argument (a block parameter, a typo) stays too.
- **A docstring interpolates constants only.** The rule, the constants,
  and both errors live in `lib/typeChecker/docStringConstants.ts`:

  ```ts
  const maxResults = 10

  def search(query: string): string[] {
    """Returns at most ${maxResults} results."""
    return []
  }
  ```

  - A constant is a top-level `const` or `static const` set to a string,
    number, or boolean. A name the top level sets twice is not a constant,
    because the first value is not what the program reads.
  - A number is written as an interpolation prints it at run time, so
    `10.50` is `10.5` in a docstring and in every other string.
  - A parameter is AG6002. Anything else that is not a constant is AG6047.
  - For a function, `docStringRefusals` reports both errors on every
    compile path, with the type checker on or off, and the builder throws
    if one reaches it.
  - For a node, the rule is the same, and only the type checker reports it
    (`nodeDocStringErrors`). A node's docstring never reaches generated
    code, so the compile paths have nothing to refuse.
  - `agency doc` and `describe` in `std::agency` print a docstring with the
    constants written in (`docStringWithConstantsWritten`), so a reader
    sees the text the model sees.
- **Three sources are joined, in this order:** the `@param` text, a
  description a `@jsonSchema` tag put on the parameter's type, and
  `Default: <value>`. The first two are joined with a newline. A string
  default keeps its quotes (`Default: ""`). Other `@jsonSchema` keys, such
  as `minimum`, are kept.
- **A parameter with a default is optional.** It is left out of `required`,
  so the model may omit it. It also accepts null, which a call treats as
  "use the default", so a model that sends null is still valid against the
  schema smoltalk checks arguments with.
- **The schema must survive a JSON Schema round trip unchanged.** A learned
  tool's schema is rebuilt from JSON Schema in the parent process and
  compared with the original as text
  (`tests/agency-js/learned-tool-parity`). `__paramSchema` puts the
  description on before `.optional()` for that reason.

## What it is NOT

`AgencyFunction` does **not** participate in per-call runtime-context plumbing. `ctx`, `stack`, and `threads` flow through the active `agencyStore` ALS frame (see [async-context.md](../runtime/async-context.md)). The wrapper is purely about argument resolution and tool metadata.

The trailing `state` positional argument that `invoke` used to accept was removed in #207 (and the per-codegen `__state` parameter to `def`-generated functions was removed in #206). No call site or wrapped function should pass or receive a runtime-state object as a positional arg.

## When to wrap

| Code shape | Wrap? |
| --- | --- |
| Agency-source `def foo(...) { ... }` | yes — codegen does it for you |
| Plain TS function called from Agency as `foo(arg)` | no — reads context from ALS, returns its value directly |
| TS function you want to expose as an LLM tool | not supported — define a thin Agency `def` that delegates to your TS function and pass that `def` to `llm(...)` as a tool |
| TS function that needs `.partial()` / `.preapprove()` | not supported, those are codegen-only metaprogramming methods |

The "expose a TS function as a tool" gap is intentional. The tool registry is per-Agency-module and codegen-managed; exposing it directly to TS would require deciding how a TS-defined tool participates in registry composition, partial application, and preapprove semantics. All of those currently live on `AgencyFunction` instances synthesized by codegen. The Agency-`def` workaround composes cleanly with everything that already exists.

## Internals

The interesting code paths in [lib/runtime/agencyFunction.ts](../../../lib/runtime/agencyFunction.ts):

- `resolveArgs({type: "positional", args})` — straightforward positional resolution, filling UNSET for missing optional params.
- `resolveArgs({type: "named", positionalArgs, namedArgs, blockArg})` — reconciles the two. Positional fills first, named overrides, and missing slots get UNSET. It errors on duplicates or unknown names.
- `partial(args)` — returns a new `AgencyFunction` whose implementation pre-binds the supplied args before invoking the original.
- `preapprove()` — wraps the implementation function, not `invoke`, so the per-call hot path stays branch-free. The wrapper pushes the auto-approve handler on `ctx.handlers` through `withPushedHandler` in [asyncContext.ts](../../../lib/runtime/asyncContext.ts).

The `invoke({type, ...})` entry point is what every dispatch path (codegen `__call`, `__callMethod`, LLM tool dispatch in `runPrompt`) goes through. It is the single chokepoint where argument resolution lives. The body it ultimately runs is the original plain JS function, which sees positional args only. `invoke` also runs the call-depth guard (`withCallDepth`), the capability check at entry (`enterCallable`), and the failure-propagation check (`checkFailureArgs`), which uses each parameter's `acceptsResult` flag.

Every derivation (`partial`, `rename`, `describe`, `preapprove`) goes through one private `derive(overrides)`, which spreads the current options under the change. A new field on `AgencyFunctionOpts` is carried by every derived copy once `options()` returns it; nothing copies fields by hand.

## See also

- [async-context.md](../runtime/async-context.md) — how `ctx`/`stack`/`threads` flow without going through `AgencyFunction`
- [docs/site/guide/ts-helpers.md](../../site/guide/ts-helpers.md) — user-facing TS surface (no `AgencyFunction` reference)
- [docs/site/guide/llm.md](../../site/guide/llm.md) — `tools:` option and tool dispatch from the user's perspective
