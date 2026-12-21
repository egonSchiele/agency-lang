# Expected functions

An `expected def` declares a function the host provides. The guide page is `docs/site/guide/expected-functions.md`. The design and the options set aside are in `docs/superpowers/specs/2026-12-20-expected-functions.md`.

```ts
expected def openUrl(url: string): Result<null> raises <app::openUrl> {
  print("no browser here")
}
```

```ts
nodeHost({
  functions: {
    openUrl: {
      interrupt: { effect: "app::openUrl", message: "Open this page?" },
      run: async ({ url }) => null,
    },
  },
});
```

## It is lowered to ordinary Agency statements

`lowerExpectedFunctions` in `lib/lowering/expectedFunctionLowering.ts` rewrites the declaration above into this:

```ts
def openUrl(url: string): Result<null> raises <app::openUrl> {
  const __hostInfo = __hostEntry("openUrl")
  if (__hostInfo != null) {
    if (__hostInfo.effect == "app::openUrl") {
      interrupt app::openUrl(__hostInfo.message, { url: url })
    }
    return __hostCall("openUrl", { url: url }, ["app::openUrl"], __hostInfo)
  } else {
    print("no browser here")
  }
}
```

It runs in `parseAgency`, after pattern lowering, so the symbol table and the type checker both read the lowered tree. The formatter parses with `lower: false` and prints the declaration back as written.

Three things follow from lowering to statements:

- **The host's interrupt is a real `interrupt` statement,** one for each effect the `raises` clause lists. Every reader of a function's effects sees them with no special case: `agency policy gen`, `agency doc`, the `raises` checks, and the rest of the list in `docs/dev/compiler/effect-propagation.md`. A pause and a resume are those of any interrupt.
- **A resume goes back where it paused.** `__hostInfo` is a local, saved with the frame, and an if/else returns to the branch it took (`docs/dev/runtime/interrupts.md`). A call that paused inside the fallback body resumes there, even on a host that now provides the function.
- **The function is an ordinary `def`.** It has a tool schema, an export flag, and markers like any other.

A declaration whose body has no statement gets `return __hostMissing("openUrl")` as its else branch, and `requiredFromHost` on the node. Comments do not count as statements.

The lowering refuses three things with a `LoweringError`:

- A declaration with no fallback and no return type.
- A `raises` clause that is not a list of effect names. An effect set's name cannot be listed out in the parser, where no other declaration is in reach.
- A name that is a template hole.

The builder adds one more argument to `__hostCall`: `wrapsResult`, whether the declaration returns a `Result`. The lowering cannot decide that, because it runs in the parser, where a type alias cannot be resolved. `hostReturnOf` in `lib/typeChecker/expectedFunctionReturn.ts` resolves the alias, imported or not. The type checker refuses a union with a `Result` in it (AG2025), such as `Result<string> | null`, where a host's `null` could mean either.

## The three calls

`__hostEntry`, `__hostCall`, and `__hostMissing` are in `HOST_FUNCTION_CALLS` in `lib/constants.ts`. No Agency declaration exists for them. The lowering marks each call `synthetic`, and `buildHostFunctionCall` in `lib/backends/typescriptBuilder.ts` compiles a marked call into a method call on the run's context:

```ts
__stack.locals.__hostInfo = __run.ctx.hostEntry(`openUrl`);
```

The header imports nothing new, so a program with no expected function compiles to the same bytes as before and keeps its code fingerprint.

**User code cannot make these calls.** The parser refuses a name that starts with `__` (`docs/dev/language/reserved-names.md`), and the builder compiles only a call marked `synthetic`. So a program cannot reach `__hostCall` without the interrupt in front of it. Someone who edits a checkpoint can skip the interrupt, as they can skip any other.

## The runtime

`lib/runtime/hostFunctions.ts` holds how a host function is found and called. `providerOf` is the one function that says which host function answers a name.

`hostCall` refuses a call in three cases, and the host's function does not run in any of them:

| Case | Why |
| --- | --- |
| The host has no such function | A resume went back into the host branch on a host that lost it |
| The effect of the host's interrupt differs from the saved entry's | The interrupt changed while the call was paused |
| The interrupt's effect is not in the declaration's list | The lowered body did not raise it |

It copies the arguments and the returned value through JSON, so a function behaves the same in one process and across a child process. It wraps the value in `success` when `wrapsResult` is true.

## Child processes

A child process calls its parent's host functions. `providerOf` is where that happens: in a child it builds a function from the list the parent sent, and that function's `run` asks the parent. `docs/dev/runtime/subprocess-ipc.md`, "Host functions", has the messages and the rules.

## The check before the run

`requiredHostFunctionsOf` in `lib/compilationUnit.ts` lists the required expected functions of a file and of every file it imports. It takes the closure from `symbolTable.viewFrom(file)`, because a table handed down from an importing file holds that file's functions too. The builder passes the list to the module's `RuntimeContext` as `requiredHostFunctions`, and only when it is not empty.

`createExecutionContext` in `lib/runtime/state/context.ts` calls `requireHostFunctions` where it chooses the run's host. Every entry that starts or resumes a run goes through it, so the five callers need no check of their own. A missing function throws `MissingHostFunctionError`, which the TypeScript caller of the node or of `respondToInterrupts` catches.

With no symbol table, the list holds only the file's own functions. A required function of an imported file is then refused at the call, by `__hostMissing`, and not before the run.

A run started from module X checks X's closure. Two programs loaded in one process do not see each other's lists.

The standard library may not declare an expected function. A stdlib module compiles with no closure, so its list would miss what it imports. `refuseExpectedFunctionInStdlib` in the builder throws.

## Approval prompts

A host's effect has no declaration in Agency, so it has no `@always` tags. `alwaysScopeFor` gives it an empty scope, and an empty scope turns off the "always approve when" answer (`docs/dev/agents/approval-policies.md`). The answers that need only the effect's name are offered.

## Tests

- `lib/lowering/expectedFunctionLowering.test.ts`: parsing, formatting, and the lowered shape.
- `lib/runtime/hostFunctions.test.ts`: the call, the refusals, and the check.
- `lib/typeChecker/expectedFunctionEffects.test.ts`: the effects reach a caller.
- `lib/typeChecker/expectedFunctionReturn.test.ts` and `lib/backends/expectedFunction.codegen.test.ts`: which return types are wrapped in a success, and which are refused.
- `tests/agency-js/expected-function-interrupt`: a pause and resume, a policy that matches the data, a rejection, and an unlisted effect.
- `tests/agency-js/expected-function-missing`: a missing function on a fresh run and on a resume, the fallback body, and a host that lost an optional function during a pause.
- `tests/agency-js/expected-function-child`: calls from a child process and from a grandchild.
