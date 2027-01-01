# Implement shadow metadata and global secrets

> **Status, January 1, 2027.** This plan was built as PRs #1789 and #1790 and then reworked. The design of how tags are decided and how they cross a call, and of how `tag` works, is replaced by `2027-01-01-rework-tags-and-secrets.md`, beside this file. Read that plan and `docs/dev/runtime/shadow-metadata.md` for what the code does now. Neither PR is merged.

A checkpoint can expose an API key through a helper's arguments even if the approval question omits it. Track direct copies separately from their JavaScript values, then use that tracking to restore credentials from module-level declarations before the current node resumes.

Revised December 31, 2026 · [Behavior and examples](../specs/2026-12-28-shadow-metadata.md) · **Awaiting owner review.** Paths are relative to `packages/agency-lang` in the task worktree. The adjacent review of January 1, 2027 covers this scope; its requests are included below.

## Outline

- [ ] **Before either PR — prove restoration is safe.** Medium effort, critical impact. Stop on any missing handler or observable placeholder. Record results and revise the estimate.
- [ ] **PR 1a — location-based tags and direct copies.** Very large effort, high impact on every compiled program.
- [ ] **PR 1b — persist tags, preserve redaction and measure cost.** Large effort, high compatibility impact. Ship PR 1 independently.
- [ ] **PR 2a — compile global declarations and save JSON inputs.** Medium effort, high impact on API clients.
- [ ] **PR 2b — protect checkpoints and reconstruct copies.** Large effort, critical safety impact. Include statics only if ordinary static initialization suffices.
- [ ] **PR 2c — verify an authenticated provider across processes and document limits.** Medium effort, high impact.

These are two sequential PRs, not five. Run the feasibility investigation after plan approval and before opening either PR. The previous rough estimate for module scope was 31–51 engineering days including both PRs. Replace that estimate with a breakdown after the investigation. Measure CI time against the same baseline rather than extrapolating from a hypothetical job.

## Decisions and vocabulary

- A **location** is a variable, argument, result or member holding a value. **Shadow metadata** belongs to that location. Tags follow direct copies. Equal strings need not have the same tags.
- A **declaration** is a module-level `secret NAME = f(...)`. The module and binding identify it within a run. The **initializer** is the compiled outer call. A **saved input** is an explicit argument's public JSON snapshot. The result is a string or initial absence.
- Global secrets belong to a run. All tracked copies, including fields reached through aliases, may cross `goto`. Never revive the previous node. Reject `secret` inside nodes and functions. Omit `Runner.secret()`, secret-specific node-exit checks, per-call identities, reference counting and old handler stacks. Ordinary tags remain usable anywhere.
- Optional `static secret` means ordinary shared static lifetime. Cold initialization repeats the **whole expression**. Warm initialization reuses the value. No saved inputs for statics. If this needs a new lifecycle, defer it. The required global feature must work without it.
- A global secret is read when its module loads, at the start of every run, and again on every resume, whether or not the run uses it. No person can approve that read, because top-level code cannot pause. A resume fails when any secret that was present cannot be read again. The owner accepted this on January 1, 2027. A `static secret` is read once per process instead.
- Each PR raises `CHECKPOINT_FORMAT` once, so saved checkpoints stop resuming twice. The owner accepted this on January 1, 2027.
- PR 1 still ships if the investigation finds that secrets cannot be restored safely. Tags that follow variables are wanted on their own.
- Keep the existing interrupt system and checkpoint signing. Reject secret-bearing arrays and secret inputs. No general closure capture, effect allowlist, hash comparison, interpolation tracking, provenance API or changes to public HTTP signatures.

## Read first

Read `CLAUDE.md`, `docs/site/guide/{interrupts,handlers,effects,policies,global-vs-static,nodes,expected-functions}.md` and `docs/dev/runtime/{interrupts,checkpointing,concurrent-interrupts,runBatch}.md`. Then read `docs/dev/compiler/{init,init-topsort,prepare-program,hoist-calls,effect-propagation}.md`, `docs/dev/language/with-approve.md` and `docs/dev/runtime/{globalstore,async-context,checkpoint-integrity,checkpoint-patch,checkpoint-code-fingerprints,rewind}.md` as you reach those paths.

Trace `requestEnvRead` in `stdlib/system.agency` and `fetch` in `stdlib/http.agency`. The environment read and HTTP request are distinct approvals. `State.toJSON` in `lib/runtime/state/stateStack.ts` saves both locals and arguments, including the headers that `fetch` received before it interrupted.

## Before either PR: prove bootstrap and restoration

Start with a fake host, a test-only module initializer and an event log in focused tests beside `lib/runtime/resumeSetup.ts`. Model the saved global and a copy in a paused `fetch` frame. Use an inert test marker. No actual credential, network, model or pack dependency. Record first-run and restored call order, handler decisions and frame identities. Follow this with a compiled fixture in PR 2.

### Trace the existing paths

| Path | Starting points and question |
|---|---|
| Fresh node and exported `def` | `lib/runtime/node.ts`, `initFreshExecCtx`, `runExportedFunction`, `runInBootstrapFrame`, `__initAllRegistered` in `crossModuleInitRegistry.ts`. Which modules initialize before user statements and which can initialize later? |
| Global modifier | `lib/backends/typescriptBuilder/sectionAssembler.ts`, `partitionProgram`, `buildInitializeGlobalsFn`, `withHandlerWrapper.mustache`. Reuse the existing top-level modifier path. There is no runner during bootstrap. |
| External resume | `restoreForResume` in `lib/runtime/resumeSetup.ts` installs policy, runs `initStaticsForResume`, registers callbacks and calls `restoreState`. The restored module flags skip ordinary global init. Find the safe point after restoring globals and before any observer can read a protected copy. |
| In-process restore | `applyRestoreSignal` calls `restoreState` separately. Trace its callers, `lib/runtime/rewind.ts`, debugger stops, CLI and served resumes. Do not assume every path passes through `restoreForResume`. Keep plain decoding side-effect free. |
| Fork or parallel call | `lib/runtime/runBatch.ts` clones or restores `branch.globalsJSON` and refreshes it through `beforeCheckpoint`. Confirm how to reconnect all copies without a read per branch. |

**Candidate design:** generate a per-module function that repeats only completed secret calls. Register it alongside the existing module init callbacks, with compiled declaration order. Use the same call emission and top-level handler wrapper for fresh and repeat calls. Drive it once per actual restoration, using restored public inputs and the current host and policy. Ordinary globals and argument expressions must stay skipped. A new stack for the initializer must not claim the suspended program's frames, consume an answer, reset budgets or lose applicable handlers. Test this before committing to the mechanism.

### Required evidence

1. The read sees its declaration modifier, initializer-internal handlers and current root policy. Root rejection beats `with approve` and causes zero host reads. A handler only around the paused request is absent. Propagation or an unanswered repeat read fails clearly without another approval prompt, request or half-restored checkpoint. Retrying the original checkpoint works. The original HTTP answer cannot authorize the read.
2. Test imported modules, direct exported functions and any late-loading path. The fresh bootstrap normally initializes every loaded module. Verify whether any supported path first initializes a module under a node handler. In particular, `__initAllRegisteredStatics` calls `__awaitGlobalsInit` for modules missing from the restored initialization flags. Check that a newly loaded module cannot run a secret twice or lose its inputs when bootstrap discards temporary globals. **Stop** if a repeat call would run with fewer applicable handlers. Do not recreate historical node handlers or silently approve to make a test pass.
3. Before paused code, callbacks, guards or handlers use saved state, every marked location holds the restored string. Check bootstrap reads by initializers too: an unresolved read must fail, never expose an inert marker. Check callbacks registered before `restoreState`, temporary globals used by static init, globals read indirectly by helpers, interruption answers and the order of restore overrides. A failure must leave the source checkpoint usable.
4. One read per global declaration per restore, even with a paused branch and a completed sibling. Zero extra reads for cloning, inspecting or editing. Two runs in one process with different hosts must never share a global key. Test independent concurrent restores.
5. **`restore(cp)` inside a `handle` block.** A program can load a checkpoint while it runs:

   ```agency
   node main() {
     handle {
       restore(savedCheckpoint)
     } with (data) {
       return reject()
     }
   }
   ```

   The handler around `restore` was not around the first read. The correct result is that the repeat read is checked by the same set as on the first run: the declaration's `with` and the run's policy. Record whether the handler around `restore` is asked. If the existing code leaves it registered during the repeat read, report that to the owner; do not add code that removes it or relies on it.
6. **Static go/no-go:** with an ordinary cold static initializer, show that after `initStaticsForResume` and `restoreState` every marked saved copy receives the current static before any resumed statement. A warm process must reuse the static. If extra static storage, special replay or host isolation machinery is necessary, omit static secrets and keep ordinary statics unchanged.

End the investigation with the observed event sequence, a failing-then-passing test or a documented blocker, baseline timings and a revised estimate for each PR. The owner uses the baseline timings to set a limit for PR 1: the largest slowdown allowed for a program that uses no tags. PR 1 does not start without that number. Escalate if the design would require `Runner.secret()`, restoring a previous node, skipping a handler or exposing an unresolved value.

## PR 1 — Tags follow variables

### 1a. Centralize copy semantics

Start with `lib/stdlib/tag.ts`, `stdlib/tag.agency` and `lib/runtime/state/{stateStack,globalStore,tagSymbol}.ts`. Replace primitive value lookup and durable symbol writes for new state. Resolve `std::tag` by declaration, including import aliases. Only these operations may update the caller's tag location directly.

```agency
const first = "Paris"
const second = "Paris"
tag(first, "source", "guide")
const copy = first
tag(copy, "reviewed", true)
```

Assert that `first` has only `source`, `copy` has both tags, and `second` has neither. Keep `setTags` merging, shallow `getTags` snapshots, literal-call results and custom labels. No compatibility registry keyed by plaintext.

- Add sparse location records beside `State` and `GlobalStore`. Use null-prototype keys. Keep read, copy, overwrite and delete rules in one runtime module. Preserve the ordinary unmarked path. An overwrite clears stale marks.
- Copy top-level tags independently. Aliases share metadata for actual members even when the first mark comes **after** alias creation. Rebinding detaches one location. Preserve nested sharing, independent branch clones and returned records after frame release. Test `null`, `false`, index zero, empty and `__proto__` keys, deletion and readonly values.
- Extend `lib/backends/typescriptBuilder/assignmentEmitter.ts` and scope resolution to describe source and destination. Evaluate receivers, computed keys and calls once in order. Do both writes in the same runner step. Reuse `lib/lowering/patternLowering.ts`, not a second pattern walker.

| Copy path | Cases to verify |
|---|---|
| Construction and extraction | Record/array literals, duplicate fields, index writes, rest/spread, destructuring, match bindings and comprehension pairs |
| Values chosen without transformation | Conditional arms, `??`, `||`, compound equivalents, `Result`, `?`, catch and early returns |
| Calls | Argument aliases, named and positional calls, defaults, variadics, bound values, blocks, recursion and simultaneous equal-valued returns |
| Runtime temporaries | Hoists, loop variables and reset, `__round_`, `__matchval_`, pipes, drafts, caches, branch results and node transitions |

Use the existing binding pass in `lib/runtime/agencyFunction.ts`, including `mergeWithBound`. Pass metadata on the invocation's own `Run` and return it before releasing the frame. No mutable last-return field or change to `_fn(run, ...args)`. Resumed frames keep saved marks. Audit `resumableScope.ts` and Agency-owned native copy helpers. For `goto`, capture outgoing metadata before `generateNodeCallExpression` releases the source frame in `lib/backends/typescriptBuilder.ts`; `tests/typescriptGenerator/gotoWithArgs.mjs` shows the order. The previous node never resumes.

### 1b. Persist tags and preserve existing redaction

Extend `lib/runtime/state/{schemas,checkpointStore,stateStack,globalStore,context}.ts`, `state/checkpointPatch/` and `lib/runtime/revivers/`. Use existing object identities where possible. Keep metadata links shared within one object graph and independent across branch clones. Keep live cloning separate from durable writing. Test real JSON round trips, nested aliases, a resumed loop, branches, edits and rewind. PR 1 must be independently usable after a fresh-process resume.

Keep text scrubbing separate from tag lookup in `redactForStatelog.ts` and `childRedactions.ts`. Persist ordinary `redact` text across restores even after the variable dies. Cover longest-first literal replacement, labels containing `$&`, URL and binary handling, branch joins, child arguments and native `markRedacted` calls in `lib/stdlib/aws/s3.ts`.

Update `tests/agency/tag*.agency` and expectations, including negative equal-literal assertions. Measure unmarked loops and calls, allocation, checkpoint size and test time versus baseline. Compare the result with the owner's limit from the investigation. Stop and report if it is over. Document the behavior change. Ship no secret syntax in this PR.

## PR 2 — Global secrets

### 2a. Compile the call and save public inputs

```agency
let config = { name: "ACCOUNT_A_KEY" }
secret KEY = env(config.name) with approve
config.name = "ACCOUNT_B_KEY"
```

First run: evaluate `config.name` and save `"ACCOUNT_A_KEY"` in hidden module state. Invoke the named function with that value. Resume: call `env` with the saved name; `config.name` stays `"ACCOUNT_B_KEY"`. The old node frame and the original expression are irrelevant.

1. Add the declaration to `lib/parsers/parsers.ts`, `lib/types/`, `lib/backends/agencyGenerator.ts` and the checker. Preserve source locations and round-trip formatting. Test ordinary identifiers named `secret` where unambiguous. Reject reassignment, non-module declarations, dynamic targets, partials, non-calls and invalid result types. Check imported aliases, `with`, visibility, capabilities, effects and initialization dependencies using `lib/compiler/initDepGraph.ts` and `lib/typeChecker/{validateStaticInit,staticInitRules}.ts`.
2. Lower Agency AST before ordinary hoisting can lift the protected outer result into an unmarked temporary. See `lib/preprocessors/{typescriptPreprocessor,hoistCalls}.ts`, `lib/utils/expressionSlots.ts` and `sectionAssembler.ts`. Generate ordinary hidden module values for explicit arguments and a compiled call using them. Keep normal source evaluation order and call binding. On the first call the modifier covers input evaluation and invocation; on restore it covers only invocation. No free-variable analysis, generated partials or second parameter matcher.
3. Validate public inputs **before** losing their metadata. Use one JSON snapshot helper. Reject marked fields, cycles, sparse arrays, accessors, functions, native handles and nonfinite numbers. Do not invoke `toJSON` or silently coerce. Error messages name the path, not the value. Preserve marker-shaped and `__proto__` keys as data. Repeated subobjects may become independent JSON copies. Detach the stored snapshot from caller and callee, including on call one.
4. Test nested records and arrays mutated through aliases and inside the initializer. Check omitted defaults versus explicit `null`, named arguments, a nested helper that runs only once and a selector saving only its result. A dynamic invalid value must fail before persistence. Keep ordinary initializer side effects and global dependencies the author's responsibility.

### 2b. Protect every supported copy and restore before execution

Mark the outer string result before post-return logging, hooks, temporary storage or durable writes. Initial `null` stays ordinary absence. Record which declarations completed with a present string. A present-to-missing transition on restore fails. Keep secrets independent of removable user tags. Optional static marks point at the module binding without storing inputs.

```agency
const headers = { Authorization: KEY }
const alias = headers
const forbidden = [alias]  // Refuse: this record contains a secret
```

Also test the reverse order: insert an empty record in an array, then add a secret field through another alias.

```agency
const headers = {}
const rows = [headers]
headers.Authorization = KEY     // the record is already inside an array
```

The metadata links a record to its fields, not to the arrays that hold it. So the refusal happens in two places. Refuse at the assignment when the array is visible there, as in `[alias]`. Always check again when a checkpoint is written, by walking from each array down to its members; that is the only place the reverse order can be found. The second error appears at the next pause, not at the line that caused it, so its message names the variable and the path, never the value. Cover array literals, index assignments, methods, spread and variadics. Reject protected inputs to another initializer, including nested fields. A plain array of public account names remains a valid input. Do not use a plaintext search as a production guard. Stop if a supported operation can silently persist an unmarked copy.

Extend PR 1's writer. `Checkpoint.fromStateStack` runs `beforeCheckpoint` refreshes, then serializes stack and globals. Replace protected locations with inert references before detached serialization. Include modules defining declarations and initializers in existing code fingerprints. Audit these paths separately:

- Function args and locals, global copies, hidden inputs, user tags, `FunctionRefReviver` bound values and runtime `other`.
- Branch `globalsJSON`, completed results and pre-encoded branch stacks. Never encode twice or resolve on clone.
- Threads, draft state, interrupt payloads, traces, log events and checkpoint readers. Keep inspection inert. Use memory-only secret scrubbing and never add secret text to durable redaction data, even if explicitly redacted.

Wire in the bootstrap path proven before PR 1. Restore once per present declaration per run, including copies in saved node arguments, without overwriting later public writes. Test two independent declarations returning equal strings, a changed result, a second pause and restore, and an ordinary public string equal to the credential. Reinstall memory-only scrubbing before resumed logging.

For each PR that changes the durable format, update `CHECKPOINT_FORMAT` (currently 2) and schemas together. Preserve older inspection and reject unsupported resumes. Use existing checkpoint signatures and host verification for tampering. No separate secret authentication scheme. Extend normal patch rules in `fieldKinds.ts`, `lower.ts` and `validate.ts`: protect input and identity fields, clear obsolete marks on ordinary edits, and keep references valid. Test overrides and rewind too. Signing covers the final serialized representation; unsigned external input is not trustworthy.

### 2c. End-to-end acceptance and release

Use `tests/agency-js/fetch-cache-resume` and `tests/agency-js/resume-fresh-process-statics` as harness examples. Build a self-contained fake DigitalOcean-style provider from the spec. The actual pack is background only; CI must not require Perry or a real account.

1. Use a host-provided expected function with a credential interrupt. Format the complete bearer header in the named initializer. Pass the result through a helper, destructuring, an alias and `goto`. Pause at HTTP. Expect one argument evaluation, one credential read, zero requests and no headers in the question.
2. Search the complete serialized interrupt, checkpoint, metadata, post-return trace and supported logs for a unique host-only sentinel. Include controls for plaintext `redact` checkpoints, pre-return initializer exposure and interpolation outside the initializer. Do not suppress tracing.
3. Supply the host again in a fresh process. Change the key. Approval sends exactly one request with the new header; rejection sends none. Assert saved input A despite later mutation to B. Test unavailable credentials, root refusal, propagation, retry, a paused branch, a completed sibling and a second checkpoint. Test the exported-function path separately from the node entry path, recording any host limitations rather than assuming they are equivalent.
4. Check the design against `~/perry-tools/digitalocean/providers/{droplets.agency,api.ts}`: preserve credential scope, origin restrictions, team/SSH identity checks and no duplicate create on ambiguous responses. Report gaps separately; do not implement a Perry migration in either PR.
5. In each PR save test output to files. Run focused Vitest and specific Agency/Agency-JS tests only. Edit `.mustache` sources, regenerate via `pnpm run templates` when needed, run `make` after stdlib edits, `make fixtures` as needed, `pnpm run fmt:ts` and `pnpm run lint:structure`. Leave the full Agency suite to CI. Update guide examples, developer docs and index, `stdlib/tag.agency` comments and generated reference pages from source.

## Risks and stop conditions

A skipped handler is a critical safety failure. Stop if restoration needs fewer handlers, consumes a pending approval, exposes unresolved values or mixes users' credentials. Flag any unsupported copy that could leak plaintext. Measure overhead on programs that never use tags or secrets. Defer static secrets rather than making global support depend on them.

## Expected changes, largest first

1. Generated fixtures in `tests/typescriptGenerator/`, focused `tests/agency/` and `tests/agency-js/` cases.
2. `lib/runtime/state/`, checkpoint patches, revivers and tests.
3. `lib/backends/typescriptBuilder.ts`, `lib/backends/typescriptBuilder/`, `lib/preprocessors/`, `lib/ir/` and templates.
4. `lib/runtime/{agencyFunction,asyncContext,node,crossModuleInitRegistry,resumeSetup,runBatch,rewind,resumableScope}.ts` and tests. Runner-owned copy operations may change; no special secret step.
5. `lib/parsers/`, `lib/types/`, `lib/typeChecker/`, `lib/backends/agencyGenerator.ts` and compiler initialization checks.
6. Tag and redaction code, stdlib source, migration notes and guides.

## Status

Added January 1, 2027. Both PRs are built. PR 1 is #1789. PR 2 is stacked on it. The investigation's results and the owner's five decisions are in `2026-12-28-shadow-metadata-investigation.md`, and the shipped design is in `docs/dev/runtime/global-secrets.md` and `docs/dev/runtime/shadow-metadata.md`. `static secret` was deferred: it is a parse error.

> **Replaced, January 1, 2027.** A secret is no longer followed by a mark, and a list or `.partial()` can hold one. A checkpoint now saves a reference wherever a value is equal to a secret. `docs/dev/runtime/global-secrets.md` describes what the code does.
