# Review: expected functions plan

Plan: `docs/superpowers/plans/2026-12-20-expected-functions.md`
Spec: `docs/superpowers/specs/2026-12-20-expected-functions.md`

## Verdict

The shape is right: two PRs, one runtime module that every path goes through, and the child-process work kept separate. Four things need to change before building. Step 2 is much bigger than "small". Step 6 copies a registry that does not do what the plan needs. Risk 4 rests on a claim that is false for exactly the functions it is about. And nothing says what the Agency caller gets back when the host returns `null` for a `Result<null>`.

I checked each of the six risks against the code. Four can be answered now, and the answers are below so the plan can drop them as risks.

## Must change

### 1. "Can raise any effect" does not exist for a named function (step 2)

The plan calls step 2 small. It is not. The type checker has an "any" flag for effects, but only for a function *value* whose type has no `raises` clause (`FnEffects.any` in `lib/typeChecker/functionValueEffects.ts`). A named function's effects are a plain list of labels in the effect map (`Record<string, InterruptEffect[]>`). There is no way to say "anything" in that list.

So a call to `displayImage` today would be inferred as raising nothing, since its body has no `interrupt`. That is the plan's risk 2, and it is certain, not possible.

Making it "anything" means adding the flag to the named-function effect map and teaching every reader of that map what it means. `docs/dev/compiler/effect-propagation.md` lists nine: `agency policy gen`, AG3009, the "Throws" column in `agency doc`, the tool descriptions `agency serve` sends, AG3011, AG3013 to AG3015, AG3016, and handler parameter typing. Each one needs a decision. For example, what does `agency policy gen` print for a program that calls `openUrl`? It cannot list an effect it does not know.

Three ways out, for the owner to pick:

- **A. Build the flag.** Correct, and the biggest. Effort: large. Step 2 becomes its own task with a test per reader.
- **B. Let the declaration name its effects with `raises`,** and have the runtime refuse a host gate whose effect is not in that list. `expected def openUrl(url: string): Result<null> raises <perry::openUrl>`. The effect map stays a list, and every reader works unchanged. The cost is that the two sides are no longer fully independent, and the spec's "refuse a `raises` clause" rule flips. A declaration with no `raises` would mean "no gate allowed".
- **C. Treat it as raising nothing for the MVP,** and say so. Smallest, but a `raises <>` function could then call a gated host function, and a `finalize` block could raise an interrupt. Both break promises the language makes today, so I would not pick this one.

I lean to B. It keeps effects visible in the source, which is what `policy gen` and the approval docs are built around.

### 2. The registry the plan copies is not scoped to a program (step 6, risk 1)

Step 6 says each module registers its required names when it loads, "as it registers its code fingerprint today". The fingerprint registry (`lib/runtime/moduleFingerprintRegistry.ts`) is one object for the whole process. Nothing scopes it to a program. The resume check gets its scope somewhere else: it reads only the modules that have a frame on the saved stack (`collectModuleFingerprints` in `lib/runtime/referencedModules.ts`). A check before the first statement has no stack to read, so copying the registry gives a check over every module the process ever loaded. A test process or a TypeScript app that imports two Agency programs would refuse one for the other's needs.

The plan's fallback is the better design, and it is cheap, so make it the plan:

- Every generated module already builds its own `RuntimeContext` (`const __globalCtx = new RuntimeContext({...})`).
- The compiler already has the module's whole import closure and a cross-module symbol table when it compiles a file (`buildCompiledClosure`, see `docs/dev/compiler/init-topsort.md`).
- So emit the closure's required names as one more argument to that constructor, e.g. `requiredHostFunctions: [{ name: "openUrl", file: "tools/docs.agency" }]`. The check reads `this.requiredHostFunctions`. A run started from module X checks X's closure and nothing else. No registry.

Two follow-ups:

- **Emit the argument only when the list is not empty.** Otherwise every module's generated code changes, every fingerprint changes, and every saved checkpoint is refused. That answers risk 6.
- **Stdlib modules compile without a closure.** Say in the plan that the stdlib may not declare an expected function, and refuse it.

### 3. A resume can switch between the host and the fallback body (step 5, risk 4)

Risk 4 says a resume on a host that gained or lost the function is refused by the check before the run. That holds only for a required function. A function with a fallback body is optional, and the check skips it. So this can happen:

1. The host has no `displayImage`. The fallback body runs and pauses on an interrupt inside it.
2. The program resumes on a host that now has `displayImage`.
3. If the generated code chooses again, it calls the host, and the fallback body's saved step counter points into code that no longer runs.

The fix is already in the runtime. Lower the expected function to an if/else:

```ts
// the shape the compiler writes, in pseudocode
if (__hostProvides("displayImage")) {
  __hostGate("displayImage", { path: path })   // an interrupt, when the host has a gate
  return __callHost("displayImage", { path: path })
} else {
  // the fallback body, unchanged
}
```

An if/else records which branch it took in `__condbranch_<key>` and goes back to the same branch on resume without testing the condition again (`docs/dev/runtime/interrupts.md`, "It evaluates the conditions ONCE"). Each branch also gets its own step counters, so the fallback body's step numbers never move. The step-numbering half of risk 4 goes away too.

What is left: a resume that goes back into the host branch on a host that lost the function. `__callHost` returns a failure that names the function. Add one agency-js test for that.

The gate needs an interrupt whose effect is decided at run time. `interruptWithHandlers` takes the effect as a string, but check what the builder emits for an `interrupt` statement. If it writes the effect as a literal, step 5 has to change that.

### 4. What the caller gets back (step 4 or 5)

The spec's host returns `null` for a function declared `Result<null>`. Agency wraps a thrown error in a failure, because every function has an automatic try-catch (`docs/site/guide/error-handling.md`). But a returned `null` stays `null`, not `success(null)`. So `showChart` returns `null` while its type says `Result<null>`, and `?` and `match` on it behave wrongly.

The plan should say: when the declared return type is a `Result`, the runtime wraps the host's value in `success`. Otherwise it passes the value through. Add that case to the unit tests in step 7.

## Risks the code already answers

- **Risk 3, a body with only a docstring.** It parses today. I ran `agency ast` on a `def` whose body is only `"""..."""`: `docString` is set and `body` is `[]`. One catch: a body with a docstring and a `// TODO` comment has `body: [{ type: "comment" }]`. The rule "a body with a statement is optional" has to skip comments, or a stray comment turns a required function into an optional one that returns nothing. Add a parser test for it.
- **Step 1, no body at all.** `def g(path: string): string` with no braces fails today with "Expected function body". Step 1 has to make the body optional only after `expected`, so a missing `{` on a plain `def` still gets that message.
- **Risk 5, "always" at the prompt.** An effect with no `@always` tags gets an empty scope from `alwaysScopeFor`, and an empty scope turns off the "always approve when" answer (`docs/dev/agents/approval-policies.md`, "What 'always approve when' pins"). The answers that need only the effect's name are still offered. That is a safe default. State it in the plan and drop the risk. A `gate.always` field can come later.
- **"Where a run's host is chosen" (step 6).** That place is `createExecutionContext`, at `lib/runtime/state/context.ts:642` (`execCtx.host = invocation.host ?? this.host`). It has five callers: `node.ts:298` and `:434`, `interrupts.ts:998` and `:1152`, and `rewind.ts:96`. Name it in the plan. The spec says a refused run's result is a failure, but a throw from there would surface as a thrown error. Say which one each of the five callers gives, and test one of each kind.
- **Host copies.** `withClock` and `memoryHost` copy a host with `{ ...host }`, so a new `functions` field survives them with no extra work.

## Gaps in PR 2

- **Cancel across a process.** The spec says a cancel aborts `call.signal`. In PR 2 the real function runs in the parent, so the parent's signal has to abort when the child's run is cancelled or the child exits. Nothing in steps 8 and 9 does that. Either add a `hostCancel` message or abort every call in flight for a child when it exits, and test it.
- **Rebuilding the list per instruction.** The spec says the parent rebuilds the list for each `run` and `resume`. Say where that happens (next to the config overrides in `subprocessRunInfo.ts`?) so it is not missed on the resume path.

## Smaller points

- **Tool authors and the CLI.** `agency run`, `agency debug`, `agency test`, and `agency serve` all use a host with no functions. A program with a required function is refused by all of them, so an author cannot step through a Perry tool in the debugger. That may be fine for the MVP, but the guide page should say so, and the plan should list it under what is left out.
- **Missing tests.** A `raises <>` function that calls an expected function (whichever option from point 1 is picked). The comment-only body. A resume into the host branch after the host lost the function. A policy that approves a gated call by its data. The spec's only policy example is untested.
- **Effort labels.** With point 1, step 2 is medium at best and large under option A. Step 6 gets smaller with the change in point 2, since there is no registry to build.

## Questions for the owner

1. For effects: A (an "any" flag through nine readers), B (`raises` names what a host may gate), or C (nothing, for the MVP)?
2. Should the runtime wrap the host's value in `success` when the declaration returns a `Result`?
3. Is it fine for the MVP that the CLI tools refuse programs with required host functions?
