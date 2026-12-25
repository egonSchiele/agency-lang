# Close three holes in `--agency-only` (#967, #974, and `distDir`)

**#967:** a `node_modules/agency-lang` folder shipped beside an untrusted program is loaded in place of the real package. Its JavaScript runs before any handler exists. The fix is to look in the real install first.

**#974:** a program under `--agency-only` can compile and run a child program that skips the `--agency-only` checks. The fix is to give every child the same checks.

**`distDir`, found in review:** an `agency.json` beside the test files can name a folder of compiled JavaScript. `agency test --agency-only` checks the Agency source and then runs that folder's JavaScript instead. The fix is to ignore `distDir` under the flag, as `agency debug` already does.

I reproduced the first two. #967 also happens in `agency test` and `agency debug`, and when the untrusted folder's own `package.json` is named `agency-lang`. For #974, a child read `process.env.HOME`, and another child built and ran code from a string.

## Steps (one PR, in a new worktree from `main`)

1. **Commit this plan** to `docs/superpowers/plans/`. *Effort: tiny.*
2. **Put the setting in one place**, a new file `lib/runtime/agencyOnly.ts`. *Effort: small. Impact: every later step uses it.*

   ```ts
   const agencyOnly = processSlot<boolean>("agency.agencyOnly", () => false);

   /** Only ever turns on, so clearing the variable later changes nothing. */
   export function turnOnAgencyOnly(): void {
     agencyOnly.set(true);
   }

   export function isAgencyOnly(): boolean {
     return agencyOnly.get();
   }

   if (process.env[AGENCY_ONLY] === AGENCY_CARRIER_ON) {
     turnOnAgencyOnly();
   }
   ```

   The file reads the variable when it loads, not inside a function. A program's imports load before any of its code runs, so this covers `run`, `resume`, `test` and child programs. `launchSettings.ts` is the nearest existing pattern, but only `runCliEntry` reads it, and `test` and child programs never call that. `debug` calls `turnOnAgencyOnly()` itself, because the CLI has loaded the runtime before it has read its flags.

   The Node flag's name moves here too, because both the CLI and `ipc.ts` need it.
3. **Send it to programs the CLI starts.** `AGENCY_ONLY` becomes a field of `RootCarriers`. On/off carriers get a table like the existing `TEXT_CARRIERS`, so this one and `saveHeldCheckpoint` are one row each. *Effort: small.*
4. **#967: resolve from the install first.** `registerAgencyLangResolver` takes `{ installFirst }`, and `register.mjs` sets it from `AGENCY_ONLY`. The resolver never reads the environment itself, so a later `setEnv` cannot change it. On Node 22.13 and 22.14 the resolver runs on another thread, so the value goes there through the `data` option of `module.register`. *Effort: small. Impact: high.*
5. **#967 and #974: one function builds the Node arguments.** `compiledOutputNodeArgs(agencyOnly)` returns the resolver and, when on, `--disallow-code-generation-from-strings`. It replaces `sandboxRuntimeNodeArgs`. `run`, `resume` and `agency test --agency-only` all call it. Ordinary `agency test` runs do not load the resolver, so they don't change. *Effort: small. Impact: high, because the eval grader runs agent-written code through `agency test`.*
   - **`distDir`:** `runAgencyNode` ignores the config's `distDir` when `agencyOnly` is set. *Effort: tiny. Impact: high.*
6. **`agency debug` runs the program in its own process**, so it calls `turnOnAgencyOnly()` and registers the resolver with `installFirst` before loading the program. *Effort: tiny. Impact: low.*
7. **#974: cover child programs.** `compileToProgram` uses `strict || isAgencyOnly()` for the name check. `typecheckWithTrustedModules` does the same, so `typecheck()` and `compile()` give the same answer. `buildForkOptions` adds the Node flag and sets `AGENCY_ONLY` for the child, so grandchildren are covered. *Effort: small. Impact: medium, because of #1366.*
8. **Cover `spawn` and the printed `agency resume` command.** Each already builds its flags as a list, so each gets one more entry, `--agency-only`. `resumeCommand` reads `AGENCY_ONLY` through the settings it is already given, because the browser bundle includes that file and cannot import `agencyOnly.ts`. *Effort: tiny. Impact: medium.*
9. **Tests: four new CLI runs, plus unit tests.**
   - `register.test.ts` already builds a fake install. Add a planted package, the `package.json` name case, and a control with the signal off, on both loader APIs.
   - Two CLI runs in a temp folder with a planted package that only writes a marker file: `run` and `test`. The `test` case also has an `agency.json` with a planted `distDir`, which writes its own marker, and a program that reaches `Function` through a computed key. If a fix breaks, the worst result is a marker file. The folder is removed with `safeDeleteDirectoryWithin`.
   - One Agency program, run with and without `--agency-only`. It first sets `AGENCY_ONLY` to "" with an approved `setEnv`, and reads it back to prove the call worked. Each child's result is recorded separately. It then runs a harmless child with a `let` inside `fork ... as`, a child and a grandchild that name `process`, and a child that reaches `Function` through a computed key.
   - Unit tests for `buildForkOptions`, `resumeCommand` and `spawnCommand`, in their existing test files.
   - `debug` gets a manual check only. It needs a terminal, and few people debug untrusted programs.
10. **Update the sentences that become wrong** in roadmap A1, B3 and C1, `agency-only-bound-names.md`, `test-cli-sandbox.md` and `spawn.md`. No new docs. They must not say that children are contained: "Child programs get the same checks as their parent. A program can still get around them by editing the compiled record before it calls `run()` (#1366)." *Effort: small.*

## Decisions

- **Install-first applies only under `--agency-only`.** The issue suggests doing it always. That would make a normal project with its own `agency-lang` version load the CLI's version instead.
- **The setting can turn on but never off.** A program with an approved `setEnv` could otherwise switch the checks off for its children.
- **Use a separate signal, not the Node flag.** Checking whether the process has `--disallow-code-generation-from-strings` would avoid a new variable. But roadmap F3 wants that flag on ordinary programs too, and their children would then be treated as untrusted.
- **Keep child programs working.** Refusing `run()` under `--agency-only` would be less code and would also close #1366 for these runs. It fails #974's first acceptance item, which says a harmless child must still run.
- **`spawn` passes the setting on** (you decided this). A spawned program that imports TypeScript is now refused under `--agency-only`. A `with approve` inside it no longer settles what its policy left open, so it waits for `agency attach`. `spawn.md` will say both.
- **One field for one fact in `agency test`.** `runAgencyNode` already takes `ignoreScriptedApprovals`, which only `--agency-only` sets. It will read `rootCarriers.agencyOnly` for that and for the Node arguments, and the old parameter goes away.
- **No type checker work.** #974 calls the `fork ... as` scope bug the main blocker, and it no longer happens.

## Not in this PR

- **#1366:** a program can write its own JavaScript into the record it passes to `run()`, which skips the name check. I confirmed it works under `--agency-only` once `std::run` is approved: the child wrote a file with `std::write` rejected. The Node flag does not stop it either. So an approved `std::run` still means arbitrary JavaScript for a program that is trying. I suggest doing #1366 next.
- **Code a model writes when the parent is not `--agency-only`**, from the second comment on #974. That changes normal runs, so it belongs with #992.

## Risks

- **Legitimate child programs could be refused.** I forced both #974 checks on and ran the 63 test files in `tests/agency/subprocess`; all 95 tests passed. Workflows, toolbox tools and learned tools already compile with the name check. The one built-in child program that would be newly checked is the toolbox's test-case generator, and it names no JavaScript globals.
- **A few eval scores could change.** The grader passes `--reject '*'`, which already stops every child program from starting. Two cases remain: a solution that only calls `compile` on source naming `process` now gets a failure, and a solution that builds code from a string now throws.
- **`agency debug` runs the program inside the CLI process**, where turning the Node flag on late had no effect when I tried it. The debugged program itself stays without the flag, and the docs will say so. Its children get it.
- **Node 22.13 and 22.14 use an older loader API.** I tried the resolver change only on Node 26, so the existing test for the old API needs an install-first case.

## Files, largest change first

- `tests/agency-js/test-cli-agency-only/`
- `lib/cli/runShim/`: `resolver.mjs`, `registerResolver.mjs`, `register.mjs`, their `.d.mts` files and tests
- `lib/runtime/agencyOnly.ts` (new), and its entry in `eslint.node-exceptions.mjs`
- `lib/cli/util.ts`, `lib/cli/childEnv.ts`, `lib/cli/commands.ts`, `lib/cli/test.ts`, `lib/cli/debug.ts`
- `lib/runtime/ipc.ts`, `lib/stdlib/agency.ts`, `lib/stdlib/spawn.ts`, `lib/runtime/heldCheckpoint.ts`, `lib/constants.ts`
- The docs in step 10
