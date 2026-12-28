# Bound names under `--agency-only`

Agency compiles to JavaScript, and an identifier the compiler does not know
is emitted verbatim. So before this check, pure Agency code under
`--agency-only` could name any JavaScript global — `process`, `fetch`,
`eval`, `new Function` — and reach the host with no interrupt. This check
refuses those names at compile time.

It is **defense in depth and clearer errors, not the security boundary.** A
runtime-computed property key (`m[a + b]`) defeats any syntactic check, so
the real backstop for reaching `Function` and calling it with a string is
disabling code generation from strings (roadmap A1 layer 2). The whole arc
and its layers are in `docs/dev/security/roadmap.md` (item A1) and
`docs/dev/security/goal.md`.

## What it does

When `typechecker.jsGlobals` is `"sandbox"`, an unqualified name must resolve to an
Agency declaration, an import, a builtin, or the reviewed allowlist
`SANDBOX_JS_GLOBALS`. Anything else is a compile error.

`SANDBOX_NAME_CHECKS` in `compileValidatedClosure.ts` holds that setting
together with `undefinedFunctions` and `undefinedVariables: "error"`. Two
callers use it. `--agency-only` compiles with it. `compile` and
`typecheck` from `std::agency` use it when called with `strict: true`,
which is how `designTool` checks a draft that will later run sandboxed.
They also use it whenever the calling program is itself under
`--agency-only` (`needsNameChecks` in `lib/stdlib/agency.ts`). Otherwise
their default leaves it off, because a trusted caller's program may name
a JavaScript global outside the allowlist.

Child programs get the same checks as their parent. `run()` refuses a
compiled record that changed since `compile` returned it, so editing one
does not get around them (`docs/dev/runtime/checkpoint-integrity.md`,
"Compiled programs").

The registry has three kinds of entry: `callable`, `namespace`, and
`value`. A `value`, such as `Infinity`, resolves as a variable and is
refused as a call.

`SANDBOX_JS_GLOBALS` (`lib/typeChecker/resolveCall.ts`) is a **separate,
reviewed** allowlist, not a filter over the interop registry `JS_GLOBALS`.
Writing it out in full means a name added to `JS_GLOBALS` for interop never
silently becomes allowed in the sandbox. It is not a subset: it adds
constructor names (`Set`, `Map`, `RegExp`, `Intl`) that `new X()` resolves
against but `JS_GLOBALS` never listed. An entry here is a promise the name
cannot reach the host — review every addition against that.

## The rule is shared; the positions differ

Name resolution goes through the same `resolveCall` / `resolveVariable`
(now registry-parametric, defaulting to `JS_GLOBALS` so non-sandbox
behaviour is byte-identical). Four positions have to be checked, and they
are covered by two walks that share that one rule:

1. **Bare names, calls, namespace members, value-access bases** — the two
   general passes (`undefinedFunctionDiagnostic`, `undefinedVariableDiagnostic`)
   already walk scope bodies for these. Under the sandbox they select
   `SANDBOX_JS_GLOBALS` and emit at error severity. `process.env.HOME` is
   caught here via its base `process`.
2. **`new` callees** (`new Function`/`Proxy`/`WebSocket`) — `checkSandboxNames`
   (`lib/typeChecker/sandboxNameCheck.ts`). Sound and complete: the class
   name is a grammar literal (no `new (x + y)()`), so the registry lookup
   settles it. This is the layer that closes `new Proxy`/`new WebSocket`,
   which the code-generation-from-strings flag does not.
3. **The `constructor`/`prototype`/`__proto__` walk** — `checkSandboxNames`,
   AG4011. Best-effort: spelled or string-literal-computed keys only; a
   runtime-computed key gets through and is layer 2's job. The three names
   are in a named constant `SANDBOX_FORBIDDEN_PROPERTIES`.
4. **Declaration-hanging expressions** — `@validate`/`@jsonSchema` tag
   arguments and non-scalar default parameter values (arrays, objects, and
   interpolated strings like `"${process.env.HOME}"`). These sit outside the
   scope bodies the general passes walk, so `checkSandboxNames` finds them
   with `collectDeclHangingExpressions` and checks every name inside. Each
   carries the scope where it hangs: module-level bindings plus the owning
   declaration's value parameters (type alias) or parameters (function/node),
   so a top-level `const` or a value parameter used in a tag argument
   resolves rather than being falsely refused. Tags are paired with their
   owner via `tagsAbove`, because at type-check time the preprocessor has not
   attached them yet (they are standalone nodes before the declaration).

## Coverage equals the traversal's reach

The completeness of this check is exactly the set of positions the walks
reach. `walkNodes` is a hand-written descent that has been caught missing
positions before, which is why the arc found five escapes by hand (bare
identifiers, `new` callees, the constructor walk, tag arguments, default
values). Two design choices bound that risk:

- **Positions 1–3** ride `walkNodes`, so a future AST node with an
  expression slot `walkNodes` descends into is covered automatically.
- **Position 4** does NOT use a `walkNodes` flag. Tags can hang on a type
  property, which `walkNodes` does not reach at all, so
  `collectDeclHangingExpressions` is a structural walk that finds every
  `.tags` array and array/object `defaultValue` wherever it hangs — more
  complete than a `walkNodes` extension would be. Each collected expression
  is then descended with `walkNodes`, so the traversal of the expression
  itself is still shared, not reimplemented.

A statement that is only a name, directly in a function or node body, has
no ancestors in the walk. `isResolvableVariableReference` treats it as a
read like any other, so a stray undefined name on a line of its own is
reported.

If a new capability position turns up, the fix is to feed it to the same
resolver, not to write a second rule. The security guarantee still does not
rest here — it rests on layer 2 and, ultimately, on removing ambient
authority (roadmap).

## Two names are refused in every program

`eval` and `Function` are refused with or without `--agency-only`
(AG4014, roadmap F1). Code built from a string at run time raises no
interrupt, no policy sees it, and it is not split into steps, so a resume
can run it again. Agency has splices and templates for writing code with
code, so no program needs these names.

`codeFromStringRefusals` (`lib/typeChecker/codeFromStrings.ts`) reads only
the tree. It refuses four forms:

1. **Either name as a call, a bare name, or the class of a `new`.** A name
   the program defines with `def` or imports is left alone. A local
   variable is not, because it could hold the real `eval`. A method on a
   value, `model.eval()`, is not the global and is left alone.
2. **Either name read from the global object**: `globalThis.eval`,
   `globalThis["eval"]`, and the same on `global`, `window`, and `self`.
   The exemption in form 1 does not apply here. A program that defines
   `def Function` has shadowed the bare name, and `globalThis.Function` is
   still the real one.
3. **`globalThis` as a value, or read with a computed key.** `const g =
   globalThis` followed by `g.eval(...)` would carry form 2 past the
   check, so `globalThis` may only be the base of an access whose first
   key is spelled out, such as `globalThis.Math`.
4. **`.constructor.constructor` on any value**, spelled or as string keys.
   Every function's `constructor` is `Function`. One `constructor` is left
   alone: `scanned["constructor"]` is how a program reads a data key with
   that name.

It walks the program with `walkNodes` and the declaration-hanging
expressions with `collectDeclHangingExpressions`, the same two walks the
sandbox check uses, and reads chain keys with the sandbox check's
`literalKeyOf`.

`window`, `self`, and `global` are ordinary names a program may give its
own values. Reading `.eval` or `.Function` from one is refused anyway,
because the check has no types and the real `window.eval` must not pass.

### Where it runs

The type checker is off by default, so reporting this from the checker
alone would not stop a build. Three places call the function: the type
checker, `checkTreeRefusalsOrThrow` in `lib/compiler/buildSession.ts`
(`agency run`, `compile`, `test`), and `compileSource` in
`lib/compiler/compile.ts` (code compiled at run time). The last two run it
whatever the checker settings are, as they do for the `?` refusals.

### What it does not stop

This is not a boundary. It stops an honest mistake, and a model that
writes `eval` because that is what it would write in JavaScript. Someone
trying to get past it can, without `--agency-only`:

- build the key at run time: `x["ev" + "al"]`, or `globalThis` reached
  through any value that holds it;
- take `constructor` one statement at a time: `const c = n.constructor`,
  then `c.constructor`;
- copy `global`, `window`, or `self` to a local and read `eval` from
  that. Those three are too common as local names to refuse as bare
  values, which is what form 3 does for `globalThis`;
- call an imported TypeScript function that does it for them.

Under `--agency-only` the bind-check refuses every one of those names and
all `constructor` access, and layer 2
(`--disallow-code-generation-from-strings`) makes the call itself throw.
That flag is the boundary. This check is not.

Layer 3 backs these up from the other side: the `--agency-only` child also runs
with `--frozen-intrinsics` and freezes the `AgencyFunction` class and its
prototype, so even a `__proto__` or `constructor` walk this syntactic check
cannot see cannot change a shared built-in, the function class, or the
function prototype. See `docs/dev/security/hardening/README.md`, Layer 3.

## Note on a pre-existing gap

Template hygiene (AG8015) rides the same body walk and is likely blind to
default parameter values too. That is a separate, pre-existing gap, noted
here because a fix to either should consider both.

## Files

- `lib/typeChecker/resolveCall.ts` — `SANDBOX_JS_GLOBALS`, registry-param on
  `resolveCall`/`lookupJsMember`/`isJsGlobalBase`.
- `lib/typeChecker/resolveVariable.ts` — registry-param.
- `lib/typeChecker/undefinedFunctionDiagnostic.ts`,
  `undefinedVariableDiagnostic.ts` — registry + error severity under sandbox.
- `lib/typeChecker/sandboxNameCheck.ts` — new-callee, forbidden-property, and
  declaration-hanging-expression checks.
- `lib/compiler/compileValidatedClosure.ts` — sets `jsGlobals: "sandbox"`.
- `lib/typeChecker/codeFromStrings.ts` — the always-on `eval` / `Function`
  refusal, with `codeFromStrings.test.ts`.
- Tests: `lib/typeChecker/sandboxRegistry.test.ts`,
  `lib/compiler/compileSandboxed.test.ts` (bound-names describe),
  `tests/agency-js/test-cli-agency-only`.
