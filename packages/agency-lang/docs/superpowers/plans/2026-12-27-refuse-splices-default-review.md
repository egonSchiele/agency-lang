# Review: refuse splices by default when checking code

The approach is right and small. After it, an Agency agent running under `minimal`, `recommended`, or `with-writes` has no way I could find to run a generator without being asked. Three things need to change before it is built: the advice in the new error message is wrong, `agency mcp` should refuse in this PR, and the plan leaves out `describe()`.

I ran the commands with the built CLI at main's commit, against a generator that imports a JavaScript file. Loading that JavaScript file writes a marker file, so the marker shows that the generator ran. I did not build the plan's change, so every "after" below comes from reading the code or from setting `refuseSplices` today.

## Must fix

### 1. The new AG8016 message gives advice that is wrong or cannot be followed

The plan changes the message to say "`agency compile --strict` runs it and type checks the file", and says elsewhere that this command "reports the same type errors" as `tc`. There are four problems.

**It is stricter than `tc`.** On `compile`, `--strict` also requires a type on every variable (`lib/config/config.ts:992-993` sets `strict` and `strictTypes` together). This file passes `agency tc` and fails `agency compile --strict` with AG2004:

```ts
def f(x) {
  return x
}

node main() {
  let y = f(1)
  print(y)
}
```

**It stops at the first bad file.** With two bad files in a folder, `tc` reported both. `compile --strict` reported one and exited, because `runTypecheck` calls `process.exit(1)` (`lib/compiler/buildSession.ts`). It had already written `gen.js` by then.

**The same message appears when the build itself refuses.** `agency compile --strict --refuse-splices` gives AG8016 today. So does `agency compile --strict` with `"refuseSplices": true` in `agency.json`. With the new text, both would tell the user to run the command they just ran.

**The coding agent cannot follow it as written.** The plan says the agent "can run `agency compile --strict` in the shell, which asks first". I ran `safeBash("agency compile --strict host.agency")` under `recommended`. It was refused with "The agency command line is not available here" and nobody was asked. `pnpm exec agency compile --strict host.agency` does ask.

Proposed change:

- Keep the message to what is true everywhere: "`host.agency` contains a splice, and its generator `makeGreeter` was not run."
- Put the advice in the `agency explain` text, with one case for a check and one for a build that was told to refuse.
- Have the `tc` action print one extra line after AG8016 that names `agency compile --strict` and says it also requires a type on every variable.
- For people who want exactly what plain `tc` checks, document `"typechecker": { "strict": true }` in `agency.json` with plain `agency compile`. I checked that this passes the file above and still fails on a real type error.
- Correct the same claim in "Decisions", in "Who has to change what", and in owner item (b).

### 2. `agency mcp` should refuse in this PR

The plan leaves the MCP tools as they are and describes the risk as running a generator. The risk is larger than that. The MCP tools and the language server take their config from the project of the file being opened (`getWorkspaceForFile`, called at `lib/mcp/tools.ts:44` and `lib/lsp/server.ts:116`). A cloned repository can therefore ship `"allowNonAgencyGenerators": true`, which switches off the rule that generators may not load JavaScript.

I called the tools from a different project's folder, on a file in a folder with that setting. `agencyDiagnostics` ran the repository's JavaScript. `agency tc` from the same place refused with AG8006, because it reads the config of the folder it is run in. So the MCP path is the weaker of the two today, and the plan fixes only the stronger one. From inside the repository's folder, diagnostics, hover, definition, document symbols, and completions all ran the JavaScript. Only format did not.

Who can reach this:

- **`agency agent` and the stdlib agents cannot reach it unasked.** Connecting raises `mcp::connect` and each tool call raises `mcp::call`. No built-in policy except `approve-all` approves either one, and the agents are not given this server by default.
- **Claude Code, Codex, and similar tools can.** `agency mcp setup codex` installs the server for them, and no Agency policy applies there. The tool describes itself as "Parse and type-check an .agency file and return diagnostics" (`lib/mcp/server.ts:37`), so a client or a person has no reason to treat it as running code.

The fix is small. `getSymbolTableAndConfig` in `lib/mcp/tools.ts` returns `{ ...config, refuseSplices: true }`. The plan's `runDiagnostics` lets the config decide, so nothing else has to change for the refusal.

One more change is needed to make the result usable. With `refuseSplices` on today, diagnostics return AG8016 followed by "Type alias 'Greeting' is not defined" and "Function 'greet' is not defined". A coding agent would try to fix those. `runDiagnostics` should skip the type checker's errors when the splice was refused, as `tc` does.

The language server can wait for the separate PR. Owner section (a) must say that opening a file in a cloned repository can run that repository's JavaScript, because the owner is being asked to accept that.

### 3. The plan misses `describe()`, and understates `typecheck()`

`describe(source)` with no directory calls `getEffectsFromSource` with no config (`lib/stdlib/agency.ts:420`). That is the same pipeline as `getEffects`, so it can run a generator today and will fail after the change. Neither the table nor "Who has to change what" mentions it. For source whose generator cannot be found, `describe` returns export metadata today and will return a failure. `describe` with a filename already refuses.

Proposed change: add `describe()` to the table row, the list of affected callers, the docstring work, and the tests. State that failing is intended.

The plan also says `typecheckFile()` "asks only for `std::read`". `typecheck(source, dir: ".")` and `getEffects(source)` ask for nothing. I ran `typecheck` with no policy on source that imports `./gen.agency`. It returned a clean report that depended on a generated type, so the generator had run. It also worked with no `dir`, by importing `../../gen.agency`, because the made-up path is two folders below the working directory (`unwrittenSourcePath` in `lib/compiler/typecheck.ts`). This belongs in the problem statement.

## Should fix

### 4. Put the default in `expandSplices`, so both callers share it

The plan gives `prepareProgram` a default of refusing while `BuildSession` keeps a default of running, and lists that as a risk. Both already go through one function, `expandSplices`, and it already takes an options object.

Add `refuseSplices?: boolean` to `ExpandOptions`, default true. `expandSplices` refuses unless the caller passes `false` and the config does not ask for a refusal. `PrepareOptions` passes the option through. Three callers then pass `false`: `expandSplicesOrExit` (`lib/compiler/buildSession.ts:696`), `compileSource`, and `runDiagnostics`.

A new caller that forgets the option then refuses. The cost is a handful of direct calls in `expandSplices.test.ts` and `splice/rebuild.test.ts` that must pass `false`. The "opposite defaults" risk and its warning in `splices.md` go away. The option keeps the existing name, so there is no new term.

### 5. Tell the agents what to do with a refusal

- `stdlib/agents/prompts/agency-code.md` says to typecheck every Agency file and fix the cause of each error. For a file with a splice, the only way to clear AG8016 is to delete the splice. Add one line saying that AG8016 means the file was not checked, and that the splice should be left alone.
- `reviewAgencyFile` turns the failure into an error finding, "Typecheck failed: AG8016…" (`typecheckFeedback` in `stdlib/agents/agency/review.agency`). Every review of a file with a splice will now report an error. The hidden `agency review` command does something similar, and it approves its own `std::read`. Add both to the plan's list of affected callers.

### 6. Tests

These planned tests fail on main today, as they should: `prepareProgram` with no options, `prepareProgram` with `"refuseSplices": false` in the config, `typeCheckSource` with an empty config, the `analyzeInterrupts` warning, and `agency tc` in `cli-main`.

These pass on main and guard against a lost opt-in: `compileSource` still expands, `runDiagnostics` still expands, and `compile --strict` exits 0. They are worth keeping, and the plan should say that is their purpose. The `compileSource` one is needed because `tests/agency/splices` compiles through `BuildSession`.

Changes:

- The `cli-main` file for `compile --strict` should contain a variable with no type. A fully typed file hides the difference described in item 1.
- Add a test of `_typecheck(source, dir)`, `_getEffects`, and `_describe` in `lib/stdlib/agency.test.ts`. These are the calls an agent makes with no question asked.
- Add a test of `agencyDiagnostics` that expects AG8016 and no "not defined" errors, with `allowNonAgencyGenerators` set in the project's config.
- Add a `tc` run over a folder with one splice file and one file with an ordinary type error, expecting both to be reported. The plan promises this and does not test it.
- Drop "names the generator that was declined" from `typecheckRefusesSplices.test.ts`, or merge it into the refusal test.

### 7. The table and the severity

- The `check` alias of `tc` is missing. It runs the generator too.
- The build row leaves out `eval run`, `optimize`, `listen`, and `test js`. They compile in order to run, so they do not change. `workflow run` already refuses.
- The problem statement should say that `minimal` and `with-writes` also approve `agency tc`. Under `with-writes` the problem is worse. That policy approves writing `agency.json` and `.agency` files in the project, and it approves `agency tc`. An agent can therefore write `allowNonAgencyGenerators`, a JavaScript file, and a generator, then run the JavaScript with nobody asked. I checked each approval against the policy and ran the last step. This PR closes that route.
- For `interrupts`, say that no command gives the complete list for a file with a splice after this change. `compile --strict` does not print one.

### 8. Docs the plan does not list

- `docs/dev/compiler/interrupts-command.md:134` says the analysis expands splices.
- `docs/dev/compiler/effect-propagation.md:270-271` says type checking already expands splices.
- `docs/dev/security/hardening/README.md:230-233` describes the flag and says the default is still to come.
- `docs/site/stdlib/agency.md` and `docs/site/diagnostics/index.md` are generated and will change.
- The comment at `lib/lsp/diagnostics.ts:90` says the language server "never executes anything". That is false while the editor runs generators.

## Checked and correct

**The callers of `prepareProgram`.** There are five in production code: `compileSource`, `runCheckerPipeline`, `runDiagnostics`, `analyzeOneFile`, and the `tc` action. The only other caller of `expandSplices` is `BuildSession`. No other package in `packages/` calls any of these.

**What runs a generator today.** I saw the marker file from `tc`, `check`, `interrupts`, `compile`, `pack`, `test`, `debug`, and `serve http`. I did not see it from `fmt`, `ast`, `parse`, `preprocess`, `doc`, `lint`, `diagnostics`, `definition`, `literate weave`, or `policy gen`. The plan is right that the issue and the roadmap are out of date here. I did not run `coverage report`, `resume`, or `remote deploy`. From the code, all three compile the program.

**The policy claim.** `checkPolicy` gave these answers for `std::exec`:

| Command | `minimal`, `recommended`, `with-writes` | `approve-all` |
| --- | --- | --- |
| `agency tc x`, `agency tc --allow-splices x` | approve | approve |
| `agency check`, `interrupts`, `compile`, `test`, `lsp`, `mcp` | ask | approve |

So leaving out an `--allow-splices` flag on `tc` is the right decision, for the reason the plan gives.

**The other agent paths.**

- `compile()`, `run()`, `runFile()`, and `runCode()` in `std::agency` go through the closure validator, which refuses splices before anything runs. `docs/dev/stdlib/std-agency-test.md` says the same for `test()` and `testFile()`.
- `typecheck(strict: true)` ran the validator first and returned an error.
- A lone `agency tc` line in `safeBash` runs `typecheckFile` in process, so step 1 covers it.
- `safeBash` has no rule for `agency` inside a longer line, so that asks.
- `approve-all` still approves `agency compile`, as it is meant to.

**Smaller claims.**

- A file that only imports from a file with a splice passes `tc` with splices refused.
- A file with both `import test` and a splice passes `tc` today and is refused by `compile --strict`.
- `interrupts` with splices refused prints both warnings, lists the hand-written sites, and exits 0.
- `tc` skips the type check after a splice failure and carries on to the next file, so it needs no new code for that.
- No workflow, makefile, or package script runs `agency tc`, and no shipped skill mentions splices. The copies of the AG8016 text under `evals/` are fixed inputs for the writing evals and should stay as they are.

**Repo rules.** One PR based on main, no new terms, and no dynamic imports. Apart from the opposite defaults in item 4, I found nothing from the anti-pattern list.
