# Review: Let a host trust a pack's TypeScript, inside a sandbox

**Verdict: the design is good, but change the plan before building.** The grant comes from the host, it covers one run, and a missing sandbox stops the child. Those are the right choices. Five problems need fixing in the plan (1 to 5), one decision is yours (6), and I would cut PR 3 (7).

I read the code each step touches, and ran small checks against the built code in `dist/`. Items marked "ran it" come from those checks.

## Fix before building

### 1. `runFunction` won't work by passing it the trusted list (step 6)

This is the function the plan exists for. I gave the validator a trusted list and compiled the same trusted file in three ways (ran it):

| Path | Trusted files recorded | Import in the compiled program |
|---|---|---|
| `runCode` | `dist/s3.js` | `file:///.../dist/s3.js`, correct |
| `runFunction` | none | `./src/s3.js`, which is never written for the child |
| `runFile` on the trusted file | none | `./helper.js`, which is never written either |

`runFunction` generates a small program that imports the pack. `withGeneratedEntry` in `lib/compiler/closureValidator.ts` gives that program an empty `trustedImports`, so the import is never pointed at the compiled file.

The missing record also breaks three other things:

- The `std::run` question doesn't show the trusted files.
- The child gets no trusted list.
- Step 7's check has nothing to refuse.

Step 6 should say that:

1. `withGeneratedEntry` records trusted imports. `learn` uses the same path, so it gets the fix too.
2. `runFile` on a file that is itself trusted either works or is refused with a clear message.
3. A test checks that the `std::run` question lists the pack's files for `runFunction`, `learn`, and `runFile`.

### 2. Keys still reach the child in three ways (step 3)

Removing keys from the settings and filtering variables by name misses these:

- **`AGENCY_CONFIG_OVERRIDES`.** It holds JSON config, which can include `client.apiKey` and `log.apiKey`. Its name has no `KEY` or `TOKEN` in it, so the filter keeps it. I passed a fake key through `sandboxedEnvironment` and it came out the other side (ran it).
- **`modelCalls`.** When the host sets `sandbox.restrictChildModelCalls`, the start message carries the parent's API keys in `modelCalls.apiKeys` (`modelCallLimitsForChild` in `lib/runtime/childModelCalls.ts`).
- **The signing key file.** With no `AGENCY_CHECKPOINT_KEY`, the key is in `~/.agency/keys/`. The sandbox allows all reads unless the host lists a folder as unreadable. A sandbox with no `unreadable` folders could list that folder (ran it).

Remove the variable, send an empty key list, and always add the key folder to the sandbox's `hidden` list. Test it by putting a fake key in each place and having the child look for it.

### 3. Shell commands in a contained child will fail (missing from the steps)

The plan says a shell command "runs in the sandbox the child is already in". No step builds that. Today the child's host receives the parent's sandbox and wraps each sandboxed command in `sandbox-exec` again.

- A second sandbox with different rules fails with `sandbox_apply: Operation not permitted` (ran it). The rules will differ, because step 2 adds Agency's own folders to the child's.
- A second sandbox with identical rules succeeds (ran it). A simple test could therefore pass by accident.
- If the sandbox lists sites, the child also tries to start its own proxy. That needs a local port, which the sandbox blocks unless `localPorts` is on.

Add to step 2: tell the child it is already contained, so its host runs "sandboxed" commands directly and keeps the proxy variables it was given. Also decide what happens when a command asks to leave the sandbox. It can't, so refuse it before asking the person to approve it.

### 4. Protect Agency's folders and the trusted folders from writes (step 2)

The plan leaves the "rewrite a program that is about to start" problem to PR 3. It can happen in PR 1, because every run on the machine writes its programs under `~/.agency/tmp`. If the host's `writable` list covers that folder, one child can change another run's program.

The trusted `compiled` folders have the same problem. A child that can write there can change pack code that later runs outside a sandbox.

Add the Agency home and every trusted folder to the sandbox's `protected` list, which already wins over `writable`. It is a small change.

### 5. An environment variable could set `trustedModules` (step 6)

`hostConfig` and `AGENCY_CONFIG_OVERRIDES` go through the same function, `applyRuntimeConfigOverridesToContextArgs`. Adding `trustedModules` there, next to the other sandbox settings, would let the variable set it. The plan promises that can't happen.

Read it straight from `invocation.hostConfig` in `createExecutionContext`, as `hostBudget` is today. Three details to settle in the same step:

- Does the run's list replace the one in `agency.json`, or add to it? I suggest replace, so the host can see the whole grant in one place.
- Relative paths should be refused. Today's message for that blames "an older Agency", which would be wrong here.
- Add a test that the variable has no effect.

## Your decision

### 6. Turning on `containChildren` also widens what `agency.json` trusts

Today only workflows can use the `agency.json` list. Under "one rule for every trusted list", turning on `containChildren` opens that list to `runCode`, `runFunction`, and the rest. A setting that sounds like it only adds safety would also grant access.

BMO is the example. Its `agency.json` trusts `src/agent`, and its October plan splits its write tools into a check and a write. I did not check how far that got. If BMO turned on `containChildren`, any code its run compiles could import the write without the check. The sandbox wouldn't help if the write is a call to a site on its list. `docs/dev/security/trusted-modules.md` gives this case as the reason for the current rule (decision 2).

- **A. Only a list passed in `hostConfig` opens to all the functions (my suggestion).** The `agency.json` list stays for workflows. Perry gets everything it needs, and no existing app gains access by turning on a safety setting. The cost is two rules, chosen by where the list came from.
- **B. Keep the plan's single rule.** It is simpler. The docs for `containChildren` must then say that it also opens the list, and decision 2 must be rewritten.

## Scope

### 7. Cut PR 3

The plan rates both of its steps low impact and says "nothing needs them yet". It costs medium effort, adds a second signing key that must survive a pause, and holds the plan's least tested part. Keep the refusal from step 5 and write down the limit. This still meets the goal, since Perry blocks nested programs today. Fix 4 covers the shared-folder risk without it.

One effect to document: a trusted tool that runs a nested workflow will be refused when `containChildren` is on.

### Effort against impact

- **Steps 2, 3, 4, 6, and 7:** needed, and worth the effort. Step 6 is larger than "medium" because of item 1.
- **Step 5:** needed. Check whether the existing `maxDepth` limit can do the refusing, with a clearer message, before adding a new check.
- **Steps 8 and 9:** cut.

## Smaller points

- **Logs (step 3).** The child can already send its log lines, but the parent only passes them to an `onLog` callback. Writing them to the parent's log file and log server is new work. Lines must not also reach `onLog` twice.
- **Log size (risks).** The limit is 1 GB by default, or the run's `ipcPayload` if that is lower. A longer line is dropped without a message in the log. Write a short "line dropped" entry in its place.
- **Provider modules.** The child loads the host's `client.providerModules` at startup, and any failure stops it. Those files may be unreadable in the sandbox. A contained child can't use `llm()`, so don't send them.
- **Blocked sites.** Shell commands report a refused site through `onSandboxBlocked`. Do the same for a contained child. Otherwise a pack that ignores the proxy, or needs an unlisted site, fails with only a network error.
- **The pack's dependencies.** The AWS SDK is usually in a `node_modules` folder outside `compiled`. Say in the docs that the host must make it readable.
- **Files missing from the list.** `closureValidator.ts`, `childModelCalls.ts`, `default.node.ts`, `nodeSubprocess.ts`, `hostConfigPaths.ts`, `config.ts`, and `state/schemas.ts`. The last one matters: a checkpoint field missing from its schema makes a valid signed checkpoint fail verification.

## Tests

- **The Mac job is worth adding.** No CI job runs the sandbox on a Mac today. The main suite runs on Ubuntu, and the only Mac job tests the MLX server. So `seatbelt.mac.test.ts` doesn't run on pull requests. Include it in the new job.
- **CI time.** The main suite takes about 20 minutes. This job would run beside it, so it shouldn't make a pull request wait longer, as long as it finishes sooner. It needs a full build, so measure the first run. Few programs will use this feature, so keep the path filter narrow.
- **Path filter.** Include `closureValidator.ts` and `nodeSubprocess.ts`, or the job will miss the changes in items 1 and 3.
- **Most rules don't need a Mac.** Which list applies, what a resume refuses, and what the child is sent can all be tested on Ubuntu. Keep the Mac job for what the sandbox itself blocks.
- **Keep the harmless-escape rule.** It is right, and it matches the anti-patterns doc.

## What I didn't check

I didn't rerun the plan's own test results (the 16 checks, the S3 download, or the blocked reads and writes). I also didn't read Perry's code, so its part in this review comes from the plan.
