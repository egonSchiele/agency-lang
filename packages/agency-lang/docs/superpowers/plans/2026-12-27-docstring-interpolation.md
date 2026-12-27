# Docstring interpolation: put constants in at compile time (#239, #1101)

**#239 is still true, and worse than filed.** A file with an interpolated docstring runs its top-level statements when it is imported, and again when a node runs. The first run happens before the run's policy exists, so a top-level `write(...) with approve` writes its file even under `--reject std::write`.

**#1101 is still true.** The program still dies at load. The error is now `ReferenceError: __run is not defined`.

**The fix for both:** the compiler replaces `${toolVersion}` in a function's docstring with the text of the constant, and refuses anything that is not a constant. The description is then a fixed string, so importing a file has nothing to run.

```ts
const toolVersion = "2.0"

def versionedGreet(name: string): string {
  """Greets someone. Tool version: ${toolVersion}."""
  return "Hello, ${name}"
}
```

compiles to `description: "Greets someone. Tool version: 2.0."`. A description that needs a computed value uses `.describe()`, which exists today:

```ts
let theToken = loadToken()

node main() {
  const greetTool = greet.describe("Greets someone with token ${theToken}.")
  const reply = llm("Greet Ada", tools: [greetTool])
  return reply
}
```

## What the repros showed

All were run with the CLI built from `main` at v0.61.2 (`agency run <file>`, type checker at its default, off).

| Top level of the file | Docstring | Result |
|---|---|---|
| `let theToken = "tok-1"`, then `print("greeter top level")` | `${theToken}` | `greeter top level` prints twice. Without the interpolation it prints once. The same happens when another file imports this one |
| `write("leaked.txt", ...) with approve`, run with `--reject std::write` | `${label}` | **`leaked.txt` is written.** Without the interpolation it is not |
| `let home = env("HOME") with approve`, run with `--reject std::env` | `${label}` | The first pass reads the real value. The second gets `null` |
| `let theToken = loadToken()` | `${theToken}` | Description says `undefined`, then the process crashes: `Cannot access 'loadToken' before initialization` |
| `print("top")`, then `const v = "2.0"` | `${v}` | Description says `undefined` |
| `static const LIMIT = 10` | `${LIMIT}` | Crash at load: `Tried to read static LIMIT ... before its initializer ran` |
| `static const` imported from another Agency file | `${LIMIT}` | The same crash |
| any | `${tagOf(1)}`, `${map(...)}`, or a call to an imported JS function | Crash at load: `__run is not defined` (#1101) |
| `agency serve mcp`, no function called yet | `${label}` | The tool list is right, and the top-level `print` ran at startup |

The policy bypass is the one `docs/dev/security/roadmap.md` lists as fixed under B1 (#966). That fix covers the run's own setup. The import-time pass goes around it.

These work today: `let` and `const` literals, `"2" + ".0"`, `${max * 2}`, `${config.version}`, a constant imported from a JS file, and `${process.env.HOME}`.

## Steps

- **Replace constants in the docstring** (small, high impact). A new file, `lib/utils/docStringConstants.ts`, has two functions. `constantBindings(nodes)` collects the top-level `const` and `static const` declarations whose value is a string, number, boolean, or null. A string may itself interpolate an earlier constant. `inlineDocString(docString, bindings)` calls `substituteValueArgsInExpression` from `lib/typeChecker/valueParamSubstitution.ts`, which already replaces `${name}` with a literal's text. `literalToText` in that file gets exported.
- **Use it in `buildToolDefinition`** (small, high impact), before `liftParamSegments` runs.
- **Refuse the rest** (small, high impact). `docStringRefusals(programNodes)` reports every interpolation left in a function's docstring as a new error, AG6047: "A doc string can only interpolate a constant declared in this file: `const` or `static const`, set to a string, number, boolean, or null. For any other value, build the description when the program runs, with `.describe(...)`."
- **Run the refusal when the type checker is off** (small, high impact). #1101 is a crash with default settings, so a checker-only error would not fix it. Add it to `checkTreeRefusalsOrExit` in `buildSession.ts`, to `compile.ts` (which compiles code an agent writes), and to `typeChecker/index.ts`, next to the existing refusals. The parameter check (AG6002) moves into the same function, so it also works with the checker off. Its text changes from "use a global variable" to "use a constant".
- **Delete the import-time pass** (small, high impact): `hasDocStringInterpolation`, the emitted `__runInBootstrapFrame(__globalCtx, ...)` line, `markTopLevelScopedVars`, and the `topLevel` flag on `TsScopedVar`. If an interpolation still reaches `buildToolDefinition`, it throws, as `build` does for a leftover splice.
- **Docs** (small, medium impact): remove "Top-level reads" from `globalstore.md`, add the rule and the `.describe()` example to `functions.md`, and add a line to B1 in the roadmap.

## Key decisions

**Constants at compile time, not lazy descriptions.** A lazy description needs a run with initialized globals when it is first read. Several readers have none:

- `agency serve mcp`, `serve http`, and the agent list read descriptions before any function is called. Either they show no value, or serving runs top-level code outside a run again, which is this bug.
- `FunctionRefReviver.serialize` writes the description into every checkpoint and compares it on resume, with no run in hand.
- `.partial()` edits the description text, and `learnFunctions` copies it. Both would need to handle an unevaluated one.

Keeping the first value for the whole process does not work either: globals belong to one run, so a served agent would show one caller's value to the next. Evaluating on every read lets the text change between requests. Tools are the first part of a request the provider's prompt cache compares, so a changed description means paying full price for the whole chat (#1650 explains the cost). A compiled string has none of these problems, and no reader changes.

**Refuse calls instead of making them work.** A call needs a run, so it needs everything above.

**One simple rule, at the price of refusing some programs that work today.** The working forms listed above, other than `const` literals, become compile errors. The fix is a `const`, or `.describe()`. Allowing "any expression with no calls" would keep more of them, but the compiler would then have to track which names are safe to read at load, such as a JS import, and which are not, such as an Agency import. `let` is refused because the program can change it and the description would not follow.

**Node docstrings are left alone.** They never reach generated code. The parameter check still covers them.

## Risks and unknowns

- User programs may use the refused forms. In this repo, four files interpolate a docstring. Three use a `const` literal. The fourth is the sandbox fixture `bound-docstring.agency` (`${process.env.HOME}`), which must stay refused. The new refusal would catch it first, so the fixture would pass even if the `--agency-only` docstring check broke. Assert the sandbox error itself, by calling `typeCheck` on that source with the agency-only setting.
- A number is inserted as written: `const v = 1.0` gives `1.0`, where today it gives `1`.
- A string constant that uses a constant declared below it is refused, although it works today.
- Other code may run top-level statements at import. This plan removes the only place the compiler emits that call. It does not cover `rewindFrom`, which the roadmap tracks separately.

## Files, largest change first

1. `lib/backends/typescriptBuilder.ts` (mostly deletions)
2. `lib/utils/docStringConstants.ts` (new), holding the refusals too
3. `lib/typeChecker/index.ts`, `diagnostics.ts`, `diagnosticExplanations.ts`
4. `lib/ir/tsIR.ts`, `lib/ir/prettyPrint.ts`
5. `lib/compiler/buildSession.ts`, `lib/compiler/compile.ts`, `lib/typeChecker/valueParamSubstitution.ts`
6. Docs, and the regenerated `docs/site/diagnostics/` and `tests/typescriptGenerator/docstrings.mjs`

## Tests

- **`tests/agency-js/policy-top-level`**: add an interpolated docstring to a program with a top-level `with approve` under a rejecting policy. Assert the statement runs once and is rejected. This is the bypass, and it must fail before the fix.
- **`lib/backends/docstringInterpolationRuntime.test.ts`**: replace the assertion on `__globalCtx.globals.get` with one that the generated file has no import-time pass. Keep the assertion on the final description.
- **`lib/utils/docStringConstants.test.ts`** (new): each allowed literal, `static const`, a string that uses an earlier constant, escaped quotes and `\${`, and an `@param` line with a constant, which should now move onto the argument's schema.
- **`lib/typeChecker/docstringParamInterpolation.test.ts`**: AG6047 for a call, a call with a block, a `let`, a computed `const`, and an imported name. No error for a constant.
- **`lib/compiler/buildSession.test.ts` and `compile.test.ts`**: the #1101 program is refused with the type checker off. This proves the wiring in both compile paths.
- **`lib/ir/prettyPrint.test.ts`**: delete the `topLevel` case.

## PRs

One, based on `main`. The refusal is what makes it safe to delete the import-time pass, so the two fixes cannot ship apart.
