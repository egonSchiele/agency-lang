# Review: docstring interpolation with compile-time constants (#239, #1101)

**The policy bypass is real, and the plan closes it.** The design is sound and I would build it, after four fixes. The first matters most: written in the style of the fixture the plan points at, the bypass test passes today with the hole open.

I ran everything with the CLI built from `main` at v0.61.2, in a scratch folder I have since deleted.

## What the bypass is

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

`agency run --reject std::write` on this file prints `top level ran` twice and writes `leaked.txt`. With `someone` in place of `${label}`, it prints once and writes nothing.

| Where | Result |
|---|---|
| `agency run --reject std::write`, `--reject '*'` | File written |
| `agency run --agency-only`, with or without `--reject '*'` | File written |
| `agency test run --reject std::write` | File written, and the test passes |
| `agency test run --agency-only`, with or without `--reject '*'` | File written, and the test passes |
| The interpolation is in an imported file, and the entry file has none | File written |
| The only interpolation is in a **node** docstring | File written |
| `agency serve mcp` and `agency serve http` | File written at startup, before any request arrives |
| A child started by `run()` from `std::agency` | **No bypass.** The parent's handler rejects the write, but it is asked twice |

For the first four rows I also ran the same program without the interpolation, and it wrote nothing. The `serve` row had no policy set.

**The `--agency-only` rows are the serious ones, and the plan does not mention them.** `docs/dev/cli/test-cli-sandbox.md` describes these flags as the way to run code you do not trust, such as an agent's solution in an eval. Under them, a program's own `with approve` is supposed to settle nothing. Today, one `${label}` in a docstring lets that program write any file its process can reach. Put this in the plan's opening and in B1 of the roadmap.

Deleting the import-time pass is enough. I removed that one line from the compiled program by hand and ran it with the same rejecting policy: the top level ran once and nothing was written. The other callers of `runInBootstrapFrame` are in `node.ts`, `interrupts.ts`, `rewind.ts`, and `resumeSetup.ts`. They all run as part of a run, not when a file loads. The builder emits only this one call at load.

## Must fix

### 1. The bypass test, as described, can pass with the hole open

The plan says to add an interpolated docstring to `tests/agency-js/policy-top-level` and assert that the statement "runs once and is rejected". I added one to a copy of that fixture and ran its existing `test.js` on `main`. All seven assertions still passed.

They pass because the fixture checks the value a node returns. The import-time pass writes to a different store, so the real run still sees the rejected value. Two more things can hide the bug:

- `test.js` imports the program before it sets `AGENCY_RUN_POLICY`, so no policy is set during the import.
- Nothing awaits the import-time pass. A script that imported the program and exited at once saw no output and no file. The same script with a 500 ms wait saw both.

**Change:** test the side effect, from outside the process. Run `agency run --reject std::write` on the program above, then assert that `leaked.txt` does not exist and that `top level ran` appears once in the output. Add three more cases that fail today:

- the interpolation is in an imported file;
- the program is run with `agency test run --agency-only` and with `agency run --agency-only`. `tests/agency-js/test-cli-agency-only` already has fixtures that write files, so this belongs there;
- the interpolation is only in a node docstring. The plan never says that this triggers the bypass too.

Add a case that lists the tools of a served agent, calls nothing, and asserts that no file was written.

### 2. A parameter with the same name as a constant must be checked first

```ts
const max = 10

def e(max: string): string {
  """E ${max}"""
  return "x"
}
```

With the type checker off, this gives the description `E 10` today. The plan says `docStringRefusals` reports "every interpolation left" after constants are replaced. Here nothing is left, so the program would compile with the wrong text.

**Change:** say that the parameter check runs on the docstring as written, before any replacement, and that it wins. Also say that `${name}` gets one error, AG6002, and not AG6047 as well. Test both.

### 3. `null` needs its own case

The plan allows `const nothing = null`. The parser does not produce a `null` literal for it. It produces `{ type: "variableName", value: "null" }`, which `literalToText` does not recognise. I passed that binding to `substituteValueArgsInExpression`, and the interpolation was still there afterwards. The program would then be refused by an error that says null is allowed.

**Change:** handle this shape in `constantBindings`, or drop null from the rule. I would drop it. Nobody needs the word "null" in a tool description, and the rule gets shorter.

### 4. The bindings object must have no prototype

`substituteInString` looks a name up with `bindings[name]`. With a plain `{}`, `${toString}` or `${constructor}` finds a method inherited from `Object`. I called the helper with an empty `{}` and a docstring holding `${toString}`. It threw `"undefined" is not valid JSON`, so the author would see a compiler crash and not AG6047.

**Change:** build the bindings with `Object.create(null)`, as `liftParamDocs` does, and test `${constructor}`.

## Should fix

### 5. Offer the owner the smaller security fix

The plan says "the two fixes cannot ship apart". The bypass alone can be closed without changing the language. The builder can push a handler that rejects everything around the import-time pass:

```js
__runInBootstrapFrame(__globalCtx, async (__run) => {
  __run.ctx.pushRunHandler(async () => ({ type: "reject", value: "..." }), [], null);
  try { await __initializeGlobals(__run); } finally { __run.ctx.popHandler(); }
});
```

I tried this by editing the compiled program. Under the rejecting policy, nothing was written. With no policy, the real run still wrote the file.

| | Reject during the import pass | The plan |
|---|---|---|
| Closes the policy bypass | Yes | Yes |
| Top level runs once | No. `print` and calls to imported TypeScript still run twice | Yes |
| Fixes #1101 | No | Yes |
| Refuses programs that work today | Almost none. A docstring that shows a value from `env(...) with approve` would show `null` | Some: `let`, `${max * 2}`, `${config.version}`, JS imports |
| Size | A few lines | About a dozen files |

I prefer the plan. The small fix keeps the import-time pass, which is the cause of all three problems. But the language rule is the owner's decision, and the `--agency-only` hole should not wait for it. Put this choice at the top of the plan: approve the rule and ship the plan, or ship the small fix now and decide the rule later.

### 6. Code compiled by an older version keeps the hole

Published packages ship their compiled `index.js`, and `sandbox.trustedModules` points at compiled files. Such a file still holds the import-time call after this change, until someone recompiles it. No package in this repo interpolates a docstring, so this affects only other people's packages.

`runInBootstrapFrame` must stay exported from `agency-lang/runtime`, because the header of every compiled file imports it. Removing the export would stop all previously compiled files from loading. Say both things in the plan, and add the recompile note to B1 in the roadmap.

### 7. Two statements in the plan are wrong

- "A string constant that uses a constant declared below it is refused, although it works today." It does not work today. The compiler already refuses it, for `const` and for `static const`: `Global 'later' references 'below' which is declared later in the same file`. Delete this risk.
- `"2" + ".0"` is listed with the forms that become errors. The parser joins the two strings into one literal, so `const v = "2" + ".0"` would be accepted.

### 8. Decide about `30s` and `$5`

`const wait = 30s` gives `30000` in a description today. To a user it looks like a number, but the parser gives it its own type, `unitLiteral`, so the plan refuses it with a message that says numbers are allowed. Refusing is right, because `30000` tells a model little. Say so in the plan, and add a test.

### 9. The parameter check now reaches node docstrings with the checker off

The plan moves AG6002 into the always-on check and keeps it for nodes. A node docstring never reaches generated code, so `"""Processes ${user}."""` on a node is harmless, and it compiles today with default settings. The plan would turn it into an error. Keep the node half in the type checker only, or list it as a program that stops compiling.

### 10. More code can go

- `lib/utils/docStringParams.ts` and its test exist only to carry interpolations past the `@param` search. Once no interpolation is left, `liftParamDocs` can take the text directly.
- `lib/templates/backends/typescriptGenerator/imports.mustache` imports `__runInBootstrapFrame` into every compiled file, and nothing will use it. Removing it changes every fixture, so either do it here with `make fixtures` or say why not.
- These would become false: the comment above the docstring loop in `typescriptPreprocessor.ts`, the "it is live code" comment in `sandboxNameCheck.ts`, and the line in `docs/dev/language/agency-function.md` that says an `@param` entry with an interpolation stays in the description.

### 11. Put the refusals beside the other refusals

`unwrapRefusals`, `asyncRefusals`, `codeFromStringRefusals`, and `publicNodeRefusals` each live in `lib/typeChecker/`. The plan puts `docStringRefusals` in `lib/utils/`. Keep `constantBindings` and `inlineDocString` there, since the builder needs them, and move the refusal to `lib/typeChecker/docStringChecks.ts`.

Use `topLevelAssignments` from `staticInitRules.ts` to collect the constants. It also finds `const x = "a" with approve`, which works in a docstring today.

The check should look at top-level functions only. A code template can hold a function with its own docstring, and that docstring belongs to the generated program.

### 12. Extra tests

- `handoff def`, `expected def`, `decorator def`, and a def under `@guarded`. All four show the constant correctly today.
- A multi-line constant. Its line breaks and indentation go in unchanged today, and that should stay so.
- A constant whose own text holds an `@param name` line. Today it stays in the description. After this change it moves to the argument's schema, because constants go in first. Either result is fine, but the test should pin one.

## The rule itself

"A docstring can only interpolate a constant declared in the same file, set to a string, number, or boolean" is one sentence, and it is the right rule.

- **Imported constants** are the case people will ask for, to share wording between files. Refusing them breaks nothing. `import { fixed }` of a `static const` crashes at load today, and a plain `export const` holding a string cannot be imported at all. `f.describe("V ${fixed}.")` inside a node works with an imported `static const`. Following imports could come later without changing the rule for anyone.
- **Type and field descriptions** already have a stricter rule. `@jsonSchema({ description: "Type of ${label}" })` is refused at compile time, because only a value parameter may be interpolated there. This plan does not need to touch them.
- **Parameter descriptions** are `@param` lines in the docstring, so the plan covers them, and improves them: the text can now move to the argument's schema.

The refusal message is good. It names the allowed values and says what to write instead.

## Checked and correct

- **#239 and #1101 reproduce** as the plan says. #1101 now fails with `ReferenceError: __run is not defined`. A file with an interpolated docstring and any `static const` also crashes, with `Cannot access '__staticInitPromise' before initialization`.
- **`.describe()` works.** I set a description from a global computed by a function call, paused at an interrupt, and resumed from the checkpoint after a JSON round trip. The checkpoint held the text, the resumed run still had it, and the original function kept its own description.
- **Rejecting lazy descriptions was right.** Both `serve` commands listed tools before any run existed. `FunctionRefReviver.serialize` writes `toolDefinition.description` into the checkpoint with no run in hand. Each run has its own globals.
- **Four files in the repo interpolate a docstring.** I parsed 2,270 Agency files and doc examples and found the same four the plan names. Nine more did not parse. The stdlib, the agent, the sibling packages, the guide, and the shipped skills have none.
- **A new code is needed.** AG6002 is about parameters, and no other code fits. AG6047 is free.
- **The always-on check is in the right layer.** `checkTreeRefusalsOrExit`, `compile.ts`, and `typeChecker/index.ts` are the three places `codeFromStringRefusals` is called from.
- **The note about `bound-docstring.agency` is right.** The test looks for "compile refused", which `agency run --agency-only` prints for any compile error, so it would pass for the wrong reason.
- **One PR** is right for the plan as written.
