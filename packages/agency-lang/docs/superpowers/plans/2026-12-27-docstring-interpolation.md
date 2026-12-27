# Docstring interpolation: close the policy bypass, then put constants in at compile time (#239, #1101)

**One `${label}` in a docstring lets a program get past its policy.** The file's top-level statements run when it is imported, before the run's policy exists. So a top-level `write(...) with approve` writes its file under `--reject std::write`, and also under `--agency-only`, which is the flag for running code you do not trust.

**The work is two PRs, both based on `main`.**

1. **PR 1 (`docstring-import-policy`) closes the bypass** in the runtime. The language does not change.
2. **PR 2 (`docstring-interpolation`) fixes the cause.** The compiler replaces `${toolVersion}` in a function's docstring with the text of the constant, and refuses anything that is not a constant. Importing a file then has nothing to run. This changes the language, so the owner reads it before it merges.

PR 2 fixes both issues. #239 is that the top-level code runs twice. #1101 is that a call in a docstring compiles and then crashes at load, today with `ReferenceError: __run is not defined`.

## What the repros showed

All were run with the CLI built from `main` at v0.61.2. This is the program, with `leaked.txt` as the file to look for:

```ts
let label = "x"
print("top level ran")
write("leaked.txt", "leak") with approve

def greet(name: string): string {
  """Greets ${label}."""
  return "hello ${name}"
}

node main() {
  print(greet("w"))
}
```

| How it is run | Result |
|---|---|
| `agency run --reject std::write` | `top level ran` prints twice, file written |
| `agency run --agency-only` | File written |
| `agency test run --agency-only` | File written, and the test passes |
| The interpolation is only in an imported file | File written |
| The interpolation is only in a node's docstring | File written |
| `agency serve mcp`, no request sent yet | File written at startup |

Without the interpolation, none of the runs with a policy writes the file.

The docstring itself also goes wrong in several cases:

| Docstring | Result |
|---|---|
| `${theToken}`, set by a call | The description says `undefined`, then the process crashes |
| `${v}`, a `const` declared after a top-level `print` | The description says `undefined` |
| `${LIMIT}`, a `static const` | Crash at load |
| `${tagOf(1)}` | Crash at load (#1101) |

## PR 1: the import-time pass can start nothing

The compiled file calls `__runInBootstrapFrame(__globalCtx, ...)` once as it loads. The runtime now gives that call a run that refuses to start anything: a function call, an interrupt, or another file's top-level code. The pass sets the constants above the first such statement and stops there. The real run then executes every statement under the real policy.

**Why it does not reject interrupts, as the review suggested.** That closes the bypass, but it breaks a program that has no policy at all. A `static const` is set once per process:

```ts
export static const secret = read("cfg.txt") with approve
```

If the pass rejects this read, the rejection is the value of `secret` in every later run. I tried it: the program printed `read refused`, where it prints `read ok` today. Stopping the pass before the read leaves the static unset, and the real run sets it. It also stops the double `print`.

**Files compiled by an older version are covered.** They call the same runtime function.

## PR 2: the rule

> A function's docstring can interpolate the name of a constant declared in the same file: a `const` or `static const` set to a string, number, or boolean.

```ts
const toolVersion = "2.0"

def versionedGreet(name: string): string {
  """Greets someone. Tool version: ${toolVersion}."""
  return "Hello, ${name}"
}
```

compiles to a description of `Greets someone. Tool version: 2.0.`. For a value that is only known when the program runs, `.describe()` exists today:

```ts
let theToken = loadToken()

node main() {
  const greetTool = greet.describe("Greets someone with token ${theToken}.")
  return llm("Greet Ada", tools: [greetTool])
}
```

### Steps

- **`lib/typeChecker/docStringConstants.ts`** (new) collects the constants, writes them into a docstring, and reports what a docstring cannot interpolate. It is one file because the check and the replacement must agree on what a constant is.
- **A parameter is looked for first**, on the docstring as written. In `def e(max: string)`, `${max}` means the parameter even when the file has `const max = 10`. Today that compiles to `10` with the type checker off. It gets one error, AG6002.
- **Everything else that is not a constant is AG6047**, a new error.
- **Both errors are reported with the type checker off**, in `buildSession.ts` and `compile.ts`. #1101 crashes with default settings, so a checker-only error would not fix it.
- **The import-time call is deleted from compiled files**, with the `topLevel` flag that only served it. `lib/utils/docStringParams.ts` goes too, since `liftParamDocs` can now take the text.
- **Docs**: the rule in `functions.md`, and corrections in `globalstore.md` and `agency-function.md`.

### Key decisions

**Constants at compile time, not lazy descriptions.** A lazy description needs a run when it is first read, and several readers have none. `agency serve` lists its tools before any request arrives. A checkpoint stores the description and compares it on resume. Evaluating it on each read would also let the text change between two requests, and a changed tool description makes the provider's prompt cache useless for the whole chat.

**One simple rule, at the price of refusing some programs that work today.** `let` values, `${max * 2}`, `${config.version}`, a constant imported from a JavaScript file, and `${process.env.HOME}` all become errors. "Any expression with no calls" would keep them, but then the compiler has to know which names are safe to read at load.

**`30s` and `$5` are refused.** Today `const wait = 30s` puts `30000` in the description, which tells a model little.

**`null` is refused.** Nobody needs the word "null" in a tool description.

**A node's docstring is left alone.** It never reaches generated code, so refusing `"""Processes ${user}."""` on a node with default settings would break a harmless program. The type checker still reports it, as it does today.

**The constants are kept in an object with no prototype** (`Object.create(null)`), because they are looked up by names from the program. With a plain `{}`, `${toString}` crashed the compiler. The symbol table and the parse cache already do this for tables keyed by user names.

**The unused `__runInBootstrapFrame` import stays in compiled files.** A paused checkpoint resumes only if the compiled code is the same as when it paused. Removing the import would change every compiled file, and with it every paused program. For the same reason, a docstring with no interpolation compiles to exactly what it does today.

**`runInBootstrapFrame` stays exported from the runtime, and PR 1's guard stays with it.** Files compiled by an older version still import the function and still make the call at load.

## Risks and unknowns

- User programs may use the refused forms. In this repo, four files interpolate a docstring. Three use a `const` literal, and the fourth is a sandbox fixture that must be refused.
- That fixture, `bound-docstring.agency`, is now refused by AG6047 first. It would pass even if the sandbox's own docstring check broke, so a unit test looks for the sandbox's error.
- A number goes in as written: `const v = 1.0` gives `1.0`, where today it gives `1`.
- If a constant's text holds an `@param` line, the line now moves onto the argument. Today it stays in the description.
- `rewindFrom` also runs code without the policy. The roadmap tracks it separately.

## Tests

- **PR 1**: `tests/agency-js/docstring-import-policy` runs the CLI in a temp folder and looks for the file from outside the process, once for each row of the first table. A test that reads the value inside the program passes with the hole open, because the import-time pass writes to a different store.
- **PR 2**: `docStringConstants.test.ts` covers each allowed and each refused form. `buildSession.test.ts` and `compile.test.ts` refuse #1101's program with the type checker off. `docstringInterpolationRuntime.test.ts` loads a compiled file and reads the descriptions, including a def under `@guarded` and an `expected def`.
