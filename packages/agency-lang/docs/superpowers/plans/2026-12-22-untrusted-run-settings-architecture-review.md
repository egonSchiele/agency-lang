# Architecture review: two settings that protect a run of untrusted code

Reviewed: `2026-12-22-untrusted-run-settings.md`, with the architecture-review checklist. Claims I re-checked on main are marked "checked".

## What the plan touches

Part A changes how interrupts are answered under `--agency-only`. Interrupts are the most important feature of the language, and this is a deliberate, owner-approved change to a command-line flag. Part B changes where a security setting's paths are read from. Neither changes a stdlib function or the language.

## Findings, most important first

### 1. The plan leaves the same hole open one flag away (fixing a symptom)

`agency run --agency-only --approve std::read u.agency` still lets `u.agency` approve its own write. That is issue #970 again with one more flag. The plan's own stop message suggests `--approve`, which leads a person straight into it, and test `writeDefaultApprove` pins the hole in place.

Recommended change: under `--agency-only`, always append the two propagate rules after the person's own `"*"` rules. The rule becomes one sentence with no condition: "under `--agency-only`, anything your policy does not decide goes to you." `--reject '*'` is unchanged, because the person's rule matches first. This also removes the `untrustedDefault` branch from `resolveRunPolicy`.

This goes beyond the owner's decision as worded ("with no policy flag"), so the owner decides.

### 2. The "stop" mode is a new mechanism for a message (80/20)

Step A3 adds a carrier (`AGENCY_RUN_POLICY_STOP`), a fourth `UnansweredMode`, a new report function, and edits in six files. It is the only medium-effort, medium-impact row in the plan's own table. It exists because a policy run with nobody to ask rejects silently (checked: `buildDecider`, `lib/runtime/interruptResolution.ts:97-132`).

That silence is a general gap, not an `--agency-only` one: any `--policy` run whose rule says propagate, with no `--interactive`, rejects with no word. A general fix is smaller: in the existing reject-because-nobody-can-answer path, print one line to stderr the first time, naming the effect and the two flags (`--interactive`, `--wait-for-response`). No carrier, no new mode, and it helps every policy run. The run then continues with the effect rejected, as every policy run does today, which is safe.

The trade: the run does not stop and exit 1. The owner was told earlier that it would stop, so the owner decides.

### 3. "The absolute paths exist only in memory" is not true as written

The plan makes `trustedModules` entries absolute in the loaded config. The build manifest's config key is `JSON.stringify(config)` (checked: `lib/compiler/buildManifest.ts:177`), and the manifest is a file on disk. So the build machine's absolute path would be written to the manifest. The plan lists the manifest as "not verified".

The plan must find out whether the key is stored raw or hashed, where the manifest file lives, and whether it is ever committed, packed, or deployed. It must also list every other place a loaded config is serialized (child process config overrides, deploy bundle, statelog, `agency config show`). If any of them leaves the machine or the repo, the loader approach is wrong and the config folder has to travel beside the config, not inside it.

### 4. Stale compiled files after the upgrade

The new runtime throws "compile it again" for a relative entry. The plan does not say whether the incremental build reuses a compiled file made by the older compiler. If it does, a user gets that error from `agency run` with nothing they can do but delete the cache. The plan must show that an upgrade invalidates the manifest, or bump the manifest version.

### 5. Scripted test answers (open question 3)

Under `agency test run --agency-only`, a scripted `approve` in the `.test.json` stands in for the person, and the untrusted author may have written that file. This is the same hole as #970 through another file. There is a precedent for not counting scripted approvals (`testFile()` under `unansweredChildInterrupts: "propagate"`). The plan should size that change. If it is small, include it; if not, file an issue and say so in the PR.

### 6. `agency pack` (open question 4)

No known user packs a project that has trusted modules. Document the limit in one sentence and change no code.

## Tests

- B5.1 (codegen text holds no `"/p`) and B5.3 (compiled text holds no project folder) check the same thing. Keep B5.3, because it goes through the loader, which is where an absolute path would leak. Shrink B5.1 to the two shape cases.
- A5.2 and A5.3 (carrier and mode tests) go away if finding 2 is accepted.
- `writeDefaultApprove` flips if finding 1 is accepted: the file must NOT be written.
- Cost: about seven spawned CLI runs and one small project compile, roughly 20 to 30 seconds of CI, well under 1% of a run. `--agency-only` and trusted modules are used by few people, but both are safety settings, so the end-to-end tests are worth their time.

## Docs

Eight dev docs for two small fixes is heavy. Keep `test-cli-sandbox.md`, `runtime/trusted-modules.md`, `security/trusted-modules.md`, and the roadmap status. Drop the `spawn.md` edit (it exists only for the fourth mode) and the sentence in `agency-function.md`.

## What is good and should stay

- The default lives in `resolveRunPolicy`, which all four commands already call.
- The second rule for interrupts another agent sent back. A one-rule default would have left `callAgent() with approve` working.
- Baking `path.join(__dirname, "<relative>")`, the form `__sourceFile` already uses (checked: `this.outputFile`, `lib/backends/typescriptBuilder.ts:390` and `:4851`).
- An in-memory compile bakes no list, with no absolute fallback.
- The end-to-end test with a look-alike folder is red on main for the reason in the issue.
