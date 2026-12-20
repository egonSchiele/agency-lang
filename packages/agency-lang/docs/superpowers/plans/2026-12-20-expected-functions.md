# Plan: expected functions

**Goal:** Agency code can declare a function it expects the host to provide, and call it. The host provides the function in TypeScript and can put an interrupt in front of it.

The design is in `docs/superpowers/specs/2026-12-20-expected-functions.md`.

```ts
expected def displayImage(path: string): Result<null>

export def showChart(data: number[]): Result<null> {
  return displayImage("/tmp/chart.png")
}
```

```ts
const host = nodeHost({
  functions: {
    displayImage: { run: async ({ path }, call) => null },
  },
});
```

## Outline

Two pull requests. The second is stacked on the first.

### PR 1: one process

1. **Parse `expected def`.** Add `expected` to `FUNCTION_MARKER_KEYWORDS`. After `expected`, the body is optional. A plain `def` with no body keeps today's "Expected function body" message. The formatter prints it back. Effort: small. Impact: required by every later step.
2. **Effects and type checker rules.** The `raises` clause of an expected function seeds its direct effects, the way `TS_SIDE_EFFECT_SEEDS` seeds `_guard` in `lib/symbolTable.ts`. Every reader of a function's effects then works with no change. A declaration with no fallback needs a return type. Refuse an expected function in the standard library. Effort: medium. Impact: high, since `agency policy gen` and the `raises` checks depend on it.
3. **`functions` on the host.** Add `HostFunction`, `HostGate`, and `HostCall` to `lib/host/host.ts`. `makeHost` takes the table, so the three hosts only pass it through. Effort: small. Impact: required.
4. **One runtime module holds how a host function is found and called:** `lib/runtime/hostFunctions.ts`. For a run it answers: does the host provide this name, what gate does it have, and which required names are missing. It also makes the call: it copies the arguments and the result through JSON, refuses a gate whose effect the declaration did not list, and wraps the result in `success` when the declared return type is a `Result`. Effort: medium. Impact: this is the feature.
5. **Compile an expected function.** The compiler lowers it to an ordinary function whose body is an if/else:

   ```ts
   // the shape the compiler writes, in pseudocode
   if (__hostProvides("displayImage")) {
     __hostGate("displayImage", { path: path })   // an interrupt, when the host has a gate
     return __callHost("displayImage", { path: path })
   } else {
     // the fallback body, unchanged
   }
   ```

   An if/else saves which branch it took and goes back to that branch on a resume without testing the condition again. Each branch has its own step counters, so the fallback body's steps never move. A resume into the host branch on a host that lost the function gets a failure from `__callHost`. The gate needs an interrupt whose effect is decided at run time, so the builder needs a form of the interrupt step that takes the effect and message from the runtime. A required function has no else branch: the call fails with the missing-function message. Effort: medium. Impact: this is the feature.
6. **The check before the run.** The compiler already has a module's import closure when it compiles a file. It passes the closure's required names to the module's `RuntimeContext` as `requiredHostFunctions`, each with the file that declared it. The argument is emitted only when the list is not empty, so the compiled code of every other program stays the same and saved checkpoints keep working. The check is one call in `createExecutionContext` in `lib/runtime/state/context.ts`, where a run's host is chosen. Its five callers are a node run, an exported function call, two resumes, and a rewind. Each returns the refusal the way it returns any failed start, and the tests cover one of each kind. Effort: small to medium. Impact: high.
7. **Tests and docs.**
   - Unit tests of `lib/runtime/hostFunctions.ts` with `memoryHost`: a call, the `success` wrap, a rejected gate, a gate whose effect is not listed, a value that is not JSON, a cancel, and a missing name.
   - Parser tests: no body, a docstring-only body, a docstring with a comment, a fallback body, and a plain `def` with no body.
   - Type checker tests: a `raises <>` function that calls a gated expected function is refused, and the effect appears in the caller's effects.
   - One generator fixture.
   - Three agency-js folders: a gated call that pauses and resumes, with a policy that approves another call by its data; a missing function beside one with a fallback body; and a resume into the host branch after the host lost the function.
   - One short guide page late in the guide, which says the CLI refuses a program with a required function. One dev doc with its line in `CLAUDE.md`. A paragraph in `docs/dev/runtime/host.md`.

   Effort: medium.

### PR 2: child processes

This PR is stacked on PR 1, because the owner asked for the series at once.

8. **Tell the child what the parent provides.** The `run` and `resume` instructions carry each function's name and gate. The parent builds the list in `_runFor` in `lib/runtime/ipc.ts`, beside the config overrides, which are also rebuilt for both instructions. In a child, the module from step 4 builds the same table shape from that list, with a `run` that sends the call to the parent. Steps 5 and 6 work in a child with no change. Effort: small.
9. **The `hostCall` and `hostResult` messages.** The parent runs the real function and replies. A child that has a parent of its own relays the request. This reuses the request id matching that `lockAcquire` and `lockGranted` have in `lib/runtime/ipcChild.ts`. Effort: medium. Impact: this is what Perry needs.
10. **Cancel across the process.** The real function runs in the parent, so the parent owns `call.signal`. The parent aborts every host call in flight for a child when that child's session settles, which covers a cancel, a limit, and an exit. Effort: small.
11. **Tests and docs.** Three agency-js folders: a gated call from a child that pauses and resumes, a relay from a grandchild, and a child killed during a host call. A test that `learn` fails on a pack that needs a missing function. A section in `docs/dev/runtime/subprocess-ipc.md`. Effort: medium.

## Key decisions

- **The two sides are independent, except for the effect's name.** The host reads nothing from the Agency declaration. A declaration and a host function can disagree about parameters, and only the host's own argument check reports it.
- **The declaration lists the effects the host may gate it with.** A function's effects are a plain list that nine parts of the toolchain read, and there is no way to say "any effect" in it. Listing them in a `raises` clause keeps every reader unchanged. The cost: a host that adds a gate later breaks tools that did not list the effect.
- **The host still decides whether there is a gate.** A gate whose effect is not listed refuses the call. It never runs the call without the interrupt.
- **An expected function is a `def` whose body the host supplies.** It keeps everything else a `def` has: a tool schema from its parameters, a description from its docstring, an export flag, and markers.
- **`expected` is a marker on a `def`.** The parser, the formatter, and the symbol table already carry markers.
- **It lowers to an if/else in an ordinary Agency function.** The saved branch makes a resume go back where it paused, whatever the host looks like now.
- **The gate is one field, `gate`, with its own type.** Two optional fields would need a rule that they come together.
- **The check covers the program that was started.** The list comes from the entry module's import closure, so two programs in one process do not mix. A check per tool would need a call graph at run time. A fallback body lets an author mark a function as optional.
- **A host returns plain values and throws on error.** The runtime wraps the value in `success` when the declaration returns a `Result`.
- **Arguments and results are copied through JSON in one process too.** A function then behaves the same in one process and across a child.
- **A host function is not told who is calling.** `intr.from` is empty for a child process, so the same record would be empty here. Naming the tool pack is left out.
- **A host's effect has no "always approve when" answer.** An effect with no `@always` tags gets an empty scope, and an empty scope turns that answer off. The answers that need only the effect's name are still offered.
- **The parent does not check a gate's approval a second time.** Agency source cannot use a name that starts with `__`, so sandboxed code cannot reach the call without the gate.
- **The `hostCall` handler lives with the child process code.** A connected agent uses the shared child session code, and it must not reach the host's functions.

## Left out

- A way to give the CLI's host functions. `agency run`, `agency debug`, `agency test`, and `agency serve` refuse a program with a required expected function.
- An expected function in the standard library.
- `hostFunctionMocks` in `.test.json`.

## Risks

1. **The interrupt step with a run-time effect (step 5).** The builder writes an interrupt's effect as a literal today. A second form of that step must keep everything the first has: the handler chain, the checkpoint, and the resume.
2. **The lowering runs before effect analysis or after it (steps 2 and 5).** The seeded effects must not be counted twice or lost when the function becomes an if/else.
3. **The closure list (step 6).** A module added to a program without recompiling the entry module is not covered until the entry module is compiled again.
4. **Adding a gate later breaks old tools.** This is the cost of listing effects in the declaration.

## Files

Largest diff first.

PR 1:
- `lib/runtime/hostFunctions.ts` (new) and its test
- `lib/backends/typescriptBuilder.ts`
- `tests/agency-js/` (two new folders) and `tests/typescriptGenerator/` (one fixture)
- `docs/site/guide/expected-functions.md` (new), `docs/dev/language/expected-functions.md` (new)
- `lib/parsers/parsers.ts` and `lib/parsers/function.test.ts`
- `lib/typeChecker/` (checker, diagnostics, diagnostic explanations) and `lib/symbolTable.ts`
- `lib/runtime/state/context.ts`, for the check
- `lib/host/host.ts`, and one line each in `lib/host/node/nodeHost.ts`, `lib/host/browserHost.ts`, `lib/host/memoryHost.ts`
- `lib/types/function.ts`, `lib/backends/agencyGenerator.ts`
- `docs/dev/runtime/host.md`, `CLAUDE.md`

PR 2:
- `lib/runtime/ipc.ts`
- `lib/runtime/ipcChild.ts`
- `tests/agency-js/` (two new folders)
- `lib/runtime/hostFunctions.ts`
- `lib/runtime/subprocessRunInfo.ts`
- `docs/dev/runtime/subprocess-ipc.md`
