# Review of the plan "Two settings that protect a run of untrusted code"

Plan reviewed: `docs/superpowers/plans/2026-12-22-untrusted-run-settings.md`, read against the code in this worktree (branch `untrusted-run-settings`, based on main at 8ce77e3c1). File and line references are relative to `packages/agency-lang`.

## Verdict

Part A (`--agency-only`, issue #970) is correct against the code. I found no handler that is skipped, and no rule of the person's whose decision changes, so Part A needs only the small corrections listed below. Part B (`sandbox.trustedModules`, issue #1367) has one must-fix: the plan reads the entries against the `agency.json` nearest each source file, and the command line loads the config from a different place, so the trusted folder can move to a folder the config never named.

## Findings

### 1. Must-fix: Part B reads the entries against a different folder from the one the config was loaded from

**What is wrong.** The plan says a relative entry is relative to "the folder of the `agency.json` nearest the program's source", found with `findProjectRoot` on each source file (plan section B2 and Step B1). It also says "In the usual project, that is the folder of the `agency.json` the config was loaded from". The second sentence is true only when the person runs the command from the same folder that `findProjectRoot` finds.

**Evidence.**

- The command line loads the config from the working directory, and it does not walk up. `getConfigTarget` returns `projectTarget(process.cwd())` unless `-c` is given (`scripts/agency.ts:326-328`). `targetPaths` joins that one folder to `agency.json` and `agency.local.json` (`lib/config/target.ts:42-47`). `loadConfig` has the same default (`lib/cli/commands.ts:116-118`).
- `findProjectRoot` walks up from the source file (`lib/config/target.ts:85-93`).
- The plan's `trustedModulesCode` runs once per compiled module, with that module's own source file (plan Step B1, and the table row "Modules an entry imports").

Three ordinary layouts where the two folders differ:

1. **A folder with its own `agency.json` below the project.** `/proj/agency.json` trusts `{ "source": "src/agent" }`. The person runs `cd /proj && agency run examples/demo/main.agency`, and `examples/demo/` has an `agency.json`. Today the entry resolves to `/proj/src/agent`, which is what the config means (`lib/compiler/trustedModules.ts:111`). After the plan it resolves to `/proj/examples/demo/src/agent`. If that folder exists, the program trusts a folder that the outer config never named and that the author of the example controls. That is the bug in #1367 with the nested `agency.json` in the role the working directory plays today. This repository has 60 tracked `agency.json` files below the package root (`git ls-files | grep agency.json`), so the layout is common here.
2. **A module imported from outside the project.** `/proj/app/agency.json` sets the list, and `/proj/app/main.agency` imports `../shared/util.agency`. There is no `agency.json` at or above `/proj/shared`, so compiling `util.agency` throws the plan's refusal and the whole build fails. This program compiles today.
3. **`-c`.** The plan already lists this one in risk 6.

**The change I want in the plan.** Pass the folder of the loaded config to the builder, and read every entry against it. Details are in the paragraph on `findProjectRoot` below. The plan's tests B4.1 and B4.2 then need one more case each: a source file under a nested `agency.json`, compiled with the outer config, bakes paths that point at the outer folder.

### 2. Should-fix: the plan does not say that `agency run --agency-only` with no policy flag changes its exit code

**What is wrong.** Today `agency run --agency-only prog.agency`, where an interrupt reaches the person, prints "Interrupt … was not handled" and exits 1. After the plan it rejects the interrupt, prints the note, carries on, and usually exits 0. The plan shows the new output in section A4, and its list of behaviour changes for the PR description leaves this one out. A script that checks the exit code of such a run will see a different result.

**Evidence.** `resolveCliInterrupts` reports and exits when there is no policy (`lib/runtime/cliInterruptResolution.ts:109-112`). The plan adds `agencyOnly` to `hasAny` in `resolveRunPolicy` (`lib/cli/runPolicy.ts:89-95`), so the run now always has a policy and takes the reject branch (lines 121-126).

**Change.** Add a sixth item to the PR description list in "Checks before the PR", and one sentence to the `docs/dev/cli/test-cli-sandbox.md` step.

### 3. Should-fix: the builder's refusal is unverified and its message does not tell the person what to do

**What is wrong.** The plan lists "How a throw from the builder is shown at the command line" under "Not verified" and leaves it to the executor. `generateTypeScript` is called with no `try` around it (`lib/compiler/buildSession.ts:549-551`), while the neighbouring failure prints one line and exits 1 (`buildSession.ts:534-539`). I could not run it, so I do not know whether the person sees one line or a stack trace. The message also says "there is no agency.json at or above <file>. Its paths are relative to the folder of that file", where "that file" is a file that does not exist.

**Change.** Decide in the plan how the refusal is printed, following `buildSession.ts:534-539`. If finding 1 is accepted, the refusal becomes "the config sets `sandbox.trustedModules`, and this compile was not told which folder the config came from", and it should name the command the person ran.

### 4. Should-fix: the new interactive test does not do what its description says

**What is wrong.** Step A6.4 adds a case to `lib/cli/runPolicy.spawn.test.ts`: `--agency-only --interactive` "with `n` on standard input". The `runCli` helper there has no way to send standard input (`runPolicy.spawn.test.ts:108-121`). It would not matter if it had: on a terminal that is not interactive, `terminalPrompt` returns "reject" without asking (`lib/runtime/interruptPrompts.ts:81-84`).

**Change.** Describe the test as what it is: under `--agency-only --interactive` in a process with no terminal, the write is rejected, the file is not written, and stderr does not hold the note. It fails on main, because the author's `with approve` writes the file. Also name the program it runs, because `runCli` always runs `writer.agency` and the plan does not say whether that file approves its own write.

### 5. Should-fix: three test steps leave the executor guessing

- **B4.1** (`lib/backends/providerModules.codegen.test.ts`). The `generate` helper builds a `TypeScriptBuilder` with no source file and no output file (lines 9-17), and the existing case "bakes the trusted modules … as written" (lines 38-45) will fail after the change. Say that this case is replaced, and say which source path, output path and project folder the new case passes.
- **B4.2**. "none contains `process.cwd()`" can mean the text `process.cwd()` or the value it returns. Say which.
- **A6.2** (`lib/runtime/cliInterruptResolution.test.ts`). The case "with no `AGENCY_RUN_POLICY`, the note is not printed" has to look for the note's own text, because `reportUnhandledInterrupts` also calls `console.error` on that path (the existing case at lines 78-80 spies on it). The existing cases at lines 93 and 256 take the reject branch and will start printing the note into the test output, so they should spy on `console.error` too.

### 6. Optional: the table of compile paths is wrong for `--agency-only`

The table in Part B says `agency run`, `agency test` and `agency debug` all go through `BuildSession.compileEntry`. Under `--agency-only` they go through `compileAgencyOnly`, which calls the in-memory compile with no output file and writes the result itself (`lib/compiler/compileSandboxed.ts:54-69`, `lib/compiler/compileValidatedClosure.ts:110-128`). That compile passes no `sandbox` block today, so nothing changes: a program run with `--agency-only` trusts no folders before and after. The dev doc sentence about in-memory compiles should name this case, since it is the most common one.

### 7. Optional: `--interactive` with no terminal still rejects in silence

A run with `--interactive` whose terminal is not interactive rejects every interrupt that reaches the person (`interruptPrompts.ts:82`) and prints nothing, because the plan prints the note only in "reject" mode. This is today's behaviour, and the plan does not make it worse. I mention it so the owner can decide whether the note should cover it.

### 8. Optional: write the template line in the plan

Step A4.1 says "write the template so the generated script reads like this". The template uses sections for booleans (`{{#hasInterruptHandlers}}`, `lib/templates/cli/evaluate.mustache:13`), so the line can be given exactly: `const ignoreScriptedApprovals = {{#ignoreScriptedApprovals}}true{{/ignoreScriptedApprovals}}{{^ignoreScriptedApprovals}}false{{/ignoreScriptedApprovals}};`, placed inside the `hasInterruptHandlers` section.

## The `findProjectRoot` choice

I recommend the argument version: the loader's folder is passed to the builder. `findProjectRoot` is this codebase's convention for where a project's build cache goes (`manifestDirFor`, `lib/compiler/buildManifest.ts:92-101`), and that use never refuses, because it falls back to the entry's own folder. It is not the convention for which config applies to a program. The config comes from the working directory or from `-c`, with no walk up (`scripts/agency.ts:326-328`, `lib/config/target.ts:42-47`). So the plan would have one folder choose the entries and another folder give them their meaning, and finding 1 shows that this moves a security setting in a layout this repository itself uses. The refusal message is also unclear, as finding 3 says. The argument version does not have to reach every one of the call sites the plan counts (I counted 22 lines that call `compile(` outside tests and did not trace each one). `compile` already takes an options object (`lib/cli/util.ts:290-294`), `scripts/agency.ts` already pairs a config with the file it came from in `getConfigContext` (lines 344-346), and the test runner knows the fixture's folder where it loads the fixture's config (`lib/cli/precompile.ts:102`). A call site that passes no folder compiles as before when the config has no `trustedModules`, and is refused when it has. That keeps the change to the commands that load a config and can run a host program: `run`, `resume`, `compile`, `test`, `debug` and `serve`. The folder must travel as an argument and must not be stored in the config, for the reason the plan gives in B1: the config is written to the build manifest.

## Checked and found correct

- **Handlers.** The root policy handler is installed on a fresh run (`lib/runtime/node.ts:159`) and on every resume (`lib/runtime/resumeSetup.ts:236`). `run` and `resume` share `runSettings` (`scripts/agency.ts:388-397`), `test run` sends the policy as a carrier (`lib/cli/test.ts:577`, `lib/cli/childEnv.ts:81-82`), and `debug` sends it as `invocation.policy` (`lib/cli/debugFlags.ts:89-99`). For the debugger's resumes and rewinds I relied on the comment at `debugFlags.ts:82-88` and did not trace the code. The plan removes no handler.
- **Rule order.** The matcher tries the effect's own rules, then the `"*"` rules, each in order (`lib/runtime/policy.ts:102-131`). `layerPolicy` puts the person's `"*"` rules ahead of the base's (`lib/runtime/policyFlags.ts:124-131`). So `--reject '*'`, `--approve <effect>`, `recommended`, `approve-all` (`lib/runtime/builtinPolicies.ts:360-362`), a scoped rule, a `from.` rule and a propagate rule the person wrote all decide what they decide today. The two new rules apply only where the root handler said nothing before.
- **Reject beats propagate, and propagate beats approve**, in one process and across a child process (`lib/runtime/interrupts.ts:473-518` and `538-547`).
- **The note.** Only the generated command-line entry calls `resolveCliInterrupts` (`lib/backends/typescriptBuilder.ts:5053-5058`). A policy's reject or approve settles inside the chain (`lib/runtime/runPolicyHandler.ts:61-70`) and never reaches it. A child process returns earlier (`cliInterruptResolution.ts:109`). `test run` and `agency workflow run` call the node from the evaluate script, so they do not print it (`lib/cli/util.ts:309-334`, `lib/cli/workflow/runDriver.ts:74`). `spawn` uses wait mode (`lib/stdlib/spawn.ts:150`). The agent clears the policy carrier (`lib/cli/runBundledAgent.ts:281`). `serve`, `remote call` and `attach` do not use this function. It prints once per process. The tests that require an empty stderr (`lib/cli/workflow/workflow.spawn.test.ts`, `lib/stdlib/args.test.ts:1023`) do not reach it.
- **Scripted approvals.** The rule matches `test()` in `std::agency` (`stdlib/agency.agency:743-752`, `lib/stdlib/agency.ts:172-178`): the answer is used up, its message is checked, and it approves nothing. The precedent passes the interrupt on and the command line rejects it, which is right because the evaluate script is the last place an answer can come from. No workflow, Makefile or `package.json` script runs `--agency-only`. The eval grader adds `--reject '*'` (`lib/eval/grading/agencyTestGrader.ts:46`), so the chain rejects before a scripted answer is read. I could not check suites outside this repository.
- **`compilerStamp`.** A changed compiler makes every manifest entry stale (`lib/compiler/buildManifest.ts:365-367`, `lib/compiler/manifestTracker.ts:94`).
- **Nothing absolute is written.** The config is unchanged, so the manifest's `configKey` is unchanged (`buildManifest.ts:176-178`). The baked form matches `__sourceFile` (`typescriptBuilder.ts:4849-4862`, `imports.mustache:46-49`).
- **Child processes** still get the parent's resolved list, and a failure there is returned as a `Failure` (`lib/runtime/ipc.ts:1616-1661`). `_toolRefs` turns the new error into a workflow problem (`lib/stdlib/workflow/index.ts:72-82`).
- **The end-to-end test B4.4** is red on main for the reason in the issue and does no harm when it fails. It passes `dir` as an absolute path, which the workflow code needs because it also reads the working directory (`lib/stdlib/workflow/tools.ts:76`).
- **Agency snippets.** The `u.agency` program and the B4.4 `agent.agency` both parse with the main checkout's `agency ast`. The probe file is deleted.
- **Tests.** None needs an LLM call. Deletes use `safeDeleteDirectoryWithin`. Each planned test can fail, with the corrections in findings 4 and 5.
- **Coding rules.** The plan's code has braces on every `if`, no dynamic imports, no maps, sets or interfaces, and it does not edit `CHANGELOG.md` or `docs/site`. The doc line numbers it cites are right (`docs/dev/security/roadmap.md:219-226` and `448`, `docs/misc/config.md:63-72`).
