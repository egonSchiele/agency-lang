# Let a host trust a pack's TypeScript, inside a sandbox

**Problem:** `runFunction` and its sibling functions refuse a pack whose Agency code imports TypeScript. The process they start has no operating system sandbox.
**Solution:** the host names the trusted folders and a sandbox when it starts a run. Agency code can't set either one.

```ts
await runProviderFunction(call, {
  host: nodeHost({ functions, sandbox }),
  hostConfig: {
    sandbox: {
      containChildren: true,
      trustedModules: [{ source: "/packs/s3/src", compiled: "/packs/s3/dist" }],
    },
  },
})
```

## Test results (Mac, Node 26, no Agency code changed)
- **Messages work in the sandbox.** All 16 checks in the `expected-function-child` test passed, including pause, resume, time limits and a nested program. I saw no added startup time.
- **The AWS SDK works after one change in the pack.** By default it ignores the sandbox's proxy, and every request fails. With `new https.Agent({ proxyEnv: process.env })` it listed a public bucket and downloaded 11 MB. I didn't test uploads.
- **The limits hold.** An unlisted site, a file in the home folder, and a write outside the staging folder were all refused.

## Steps
1. Create a worktree and copy this plan into `docs/superpowers/plans/`. Effort: small. Impact: low.

**PR 1, the sandbox**

2. Add one setting, `sandbox.containChildren`. With it on, every child program of the run starts in the host's existing `sandbox`, reusing `seatbelt.ts` and `sandboxProxy.ts`. One function returns everything a child starts with: its command, environment, settings and log destination. Agency adds the folders it needs itself, such as Node's, so the host lists only its own. Effort: large. Impact: high.
3. In that same function, keep the host's keys from the child. Filter its environment with the filter sandboxed shell commands use, and also remove `AGENCY_CONFIG_OVERRIDES`. Send no model keys, log keys or provider modules. Hide the signing key folder. Effort: medium. Impact: high.
4. Always protect Agency's home folder and every trusted folder from writes, even when the host lists them as writable. Effort: small. Impact: high.
5. Tell the child it is already contained. Its shell commands then run directly in the sandbox it is in, with the proxy it was given. A command that asks to leave the sandbox is refused before anyone is asked. Effort: medium. Impact: high.
6. Have the parent write a contained child's log lines to its own log, without sending them to `onLog` twice. Report blocked sites through `onSandboxBlocked`, as for shell commands. Effort: medium. Impact: medium.
7. Save `containChildren` in the checkpoint, the way `unansweredChildInterrupts` is saved. A resume can turn it on but never off. A resume with no host sandbox is then refused by the same check as a first start. Effort: small. Impact: high.
8. Refuse a nested program in a contained child, with a clear error. Use the existing `maxDepth` limit if it fits. Other programs still nest as they do now. Effort: small. Impact: medium.

**PR 2, the trust**

9. Let a run's `hostConfig` set `sandbox.trustedModules`. Read it straight from `hostConfig`, so an environment variable can't set it. It replaces the `agency.json` list for that run, needs `containChildren`, and refuses relative paths. Effort: small. Impact: high.
10. One function decides which list a caller may use, and every import check asks it. That covers `compile`, `typecheck`, `describe`, `runFile`, `runCode`, `runFunction`, `learn`, `test`, `testFile` and workflows. Effort: medium. Impact: high.
11. Make a program whose own file is trusted work, or refuse it with a clear error. Today `runFunction` on a trusted file compiles to a broken import. Effort: medium. Impact: medium.
12. Add one rule to the check from step 7: refuse a program whose trusted files aren't in a list this run has. Effort: small. Impact: high.

**PR 3, nested programs**

13. Give each contained child its own temporary folder, outside Agency's home, and its own signing key, which stays the same after a pause and resume. Effort: medium. Impact: low until a host needs it, since Perry blocks nested programs today.
14. Remove the refusal from step 8, and pass the same trusted list to nested programs. Effort: small. Impact: low for the same reason.

**In every PR**

15. Add tests and docs. Run the existing `expected-function-child` and `trusted-modules` tests in the sandbox, in a small Mac CI job that runs only when these files change. Add `seatbelt.mac.test.ts` to that job, since CI never runs it today. Test rules that don't need a real sandbox on Linux. Write new tests only for what those miss. Every escape a test tries must be harmless if the sandbox fails to stop it, such as writing a file in a throwaway folder. Effort: medium. Impact: high.
    - PR 1: escapes, a fake key in each place a key could leak, and resuming without a sandbox.
    - PR 2: the trusted files shown in `std::run`, an environment variable that tries to set the list, no grant, another pack's helper, a denied launch and concurrent runs.
    - PR 3: a nested program that tries to widen the grant or leave the sandbox.

## Key decisions
- **Reuse the settings that exist.** The host's `sandbox` and the `trustedModules` setting stay as they are, and `containChildren` is the only new name. An environment variable still can't set `trustedModules`.
- **The grant covers one run, not one call.** Perry already starts one run per provider call. A per-call argument would let a model trust its own files.
- **All the related functions get the grant.** `runFunction` already accepts source text, so leaving out `runCode` would protect nothing.
- **Nested programs inherit the grant and the sandbox, and come last.** Nothing needs them yet. macOS applies the sandbox to every process a sandboxed process starts. Each nested launch still raises `std::run` and lists its trusted files.
- **Only a list passed in `hostConfig` opens to all the functions.** The `agency.json` list stays for workflows. Otherwise turning on `containChildren`, which sounds like it only adds safety, would also give code more access.
- **Each rule lives in one function.** One builds what a child starts with, one picks the trusted list, and one decides whether a program may start. Adding a function like `runCode` later means calling them, with no new rules to copy.
- **A sandbox that can't be applied stops the child from starting.** The same goes for `containChildren` with no host sandbox. Agency never falls back to running without it. This makes the feature Mac-only for now.
- **`spawn` doesn't change.** It starts the file with `agency run`, which already allows TypeScript, so it doesn't need the grant. It runs outside the sandbox, so the docs should tell hosts to control it with `std::spawn` rules. Agency already refuses `spawn` inside a child program.
- **Shell commands and child programs share one sandbox.** macOS can't put a second sandbox inside the first, so a shell command in a contained child runs in the sandbox the child is already in.
- **Approval questions don't bind a pack's TypeScript.** It can skip them, including the ones on host functions. The sandbox and the functions the host provides are the limits. The docs must tell hosts to provide only functions the pack may call freely.
- **The resume check applies to workflows too.** Today a workflow still resumes after its folder leaves the trusted list. One rule for both is simpler, but it changes that behavior.

## Risks and unknowns
- Any program in the run can call any exported function in a trusted folder. A pack shouldn't export a helper that is only safe after another function's check.
- My nested test shared one temporary folder. That isn't safe to ship, because a child could rewrite a program that is about to start outside the sandbox. Step 13 fixes this and still needs testing, including pause and resume.
- Every pack that uses the AWS SDK needs the proxy line. Other npm packages may ignore the proxy in their own way.
- The AWS SDK usually sits in a `node_modules` folder outside the pack's compiled folder. The docs must tell hosts to make it readable.
- Until PR 3, a trusted tool that runs a nested workflow is refused when `containChildren` is on.
- Approved Agency reads and writes also happen in the child, so the sandbox blocks them outside its folders.
- `llm()` won't work in a sandboxed child, because it gets no model keys.
- The environment filter goes by name, such as `KEY` or `TOKEN`, so it can miss an oddly named secret.
- Perry must choose how a pack gets its S3 keys. An expected function could return them, but I need to check they stay out of logs and checkpoints.

## Files, largest change first
- Tests under `tests/agency-js/`, then `lib/runtime/ipc.ts`
- `lib/stdlib/agency.ts`, `lib/stdlib/agencyFunctions.ts`, `lib/runtime/invocationOptions.ts`, `lib/runtime/state/context.ts`, `lib/runtime/state/checkpointStore.ts`, `lib/compiler/trustedModules.ts`
- `lib/runtime/state/schemas.ts`, `lib/compiler/closureValidator.ts`, `lib/runtime/childModelCalls.ts`, `lib/host/node/default.node.ts`, `lib/host/node/nodeSubprocess.ts`, `lib/runtime/hostConfigPaths.ts`, `lib/config/config.ts`
- `lib/runtime/compiledProgram.ts`, `lib/host/node/seatbelt.ts`, `lib/stdlib/workflow/trusted.ts`, `stdlib/agency.agency`, a new Mac workflow in `.github/workflows/`, and the trusted-module, subprocess and expected-function docs
