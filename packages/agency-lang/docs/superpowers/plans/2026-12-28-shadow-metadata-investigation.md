# Investigation: can a resume read a global secret again safely?

January 1, 2027. First results for the step "Before either PR" in the [plan](2026-12-28-shadow-metadata.md). The investigation is not finished. See “Owner decisions and follow-up investigation” for the remaining work.

## Answer so far

Yes, for a resume from outside the program, and the safe place already exists. A resume runs static initializers just before it restores the checkpoint. A secret's function can be called again in that same place. There it is checked by its own `with` and by the run's policy, and it cannot touch the paused program.

The plan's candidate order, which calls the function after the checkpoint is restored, is not safe as written. The next section shows why.

Nothing found so far is a reason to stop.

## What the tests show

The tests are in `lib/runtime/globalSecretRestore.test.ts`. They add no feature code. They register a hand-written module with the real init registry and call the real `restoreForResume`. The hand-written module does what the compiler writes for this line:

```agency
const KEY = env("ACCOUNT_A_KEY") with approve
```

All thirteen tests pass, counting the four added for the follow-up below. Run them with `pnpm exec vitest run lib/runtime/globalSecretRestore.test.ts`.

### The repeat call, made before the checkpoint is restored

| What was tested | Result |
|---|---|
| `with approve` on the declaration, no policy | Approved. One read. Ordinary top-level code did not run again. |
| `with approve`, and a policy that rejects `std::env` | Rejected. No read. The policy wins. |
| No `with` and no policy | Unanswered. No read. No handler left registered. |
| What the call can see | The saved input `"ACCOUNT_A_KEY"`, read from the checkpoint's globals. |
| The stack at that moment | Empty. The paused program's frames are not loaded yet. |
| A call that fails | The resume fails. The checkpoint is unchanged, and the same checkpoint resumes under a policy that approves the read. |

This covers most of the plan's first piece of required evidence.

### One trap in that place

The globals the call sees there are a copy that is thrown away. `initStaticsForResume` in `lib/runtime/resumeSetup.ts` builds the copy from the checkpoint and discards it after. A test writes a value to the globals during the call and finds it gone after the resume.

So the new key cannot be stored in the globals at that point. It has to be kept somewhere that lasts for the whole resume.

### The repeat call, made after the checkpoint is restored

After `restoreState`, the stack holds the paused program's frames and hands them out to the next function that starts. A test asks the stack for a new frame, the way a function call does, and gets the paused program's frame with its saved variables.

A secret's function called at that point would take over a frame that belongs to the paused program. The plan warns about this. Avoiding it there needs a second stack. Calling the function before the restore needs nothing new.

### A module the paused run never initialized

If a module is loaded at resume time but the checkpoint does not mark it initialized, the resume runs the module's whole top-level code on the throwaway copy. After the resume, the module is still not marked. The first function of that module that the program calls runs the top-level code a second time, inside whatever `handle` block is open then.

This is today's behaviour, and the test records it. For a secret it would mean two reads, with the second checked by a different set of handlers. It can happen only when the set of loaded modules differs between the pause and the resume, for example when an import was added in between. Check compatibility only for modules belonging to the current program. Refuse a missing initialization mark for a required secret-bearing module before running its initializer.

## What reading the code shows

These are not tested yet.

### Where the new key goes

The globals and stack share a decoding path. `restoreState` in `lib/runtime/state/context.ts` calls `reviveNative` on the globals and on the stack with one shared table. Fork branches are inside that stack, and their saved globals are decoded in the same pass (`lib/runtime/state/stateStack.ts`, line 567).

This suggests a design with three steps:

1. Call each secret's function again before the restore, and keep the results in a table that lives for this resume.
2. When the checkpoint is decoded, replace each placeholder with the value from the table.
3. Run the program.

Every copy gets its value in step 2, in the root program and in every branch, with one read per secret. No statement runs between step 2 and step 3, so no code sees a placeholder. This answers the plan's questions about branches and about when copies are reconnected, but it needs a test with a real fork.

### `static secret`

The same three steps work for a static with no new machinery. A static's value is set before the restore, in a new process by `initStaticsForResume` and in a warm process by the earlier run. Step 2 can read it from there. The static's own initializer runs as it does today.

My answer to the plan's go or no-go question is go, once a compiled test confirms it.

### `restore(cp)` inside a running program

`applyRestoreSignal` runs when the run loop catches the signal that `restore` throws. By then the program's `handle` blocks have ended, and each block removes its handler as it ends (`Runner.handle` in `lib/runtime/runner.ts`). So the handler around the `restore` call is gone before the checkpoint is loaded.

This path runs no static initializers and no top-level code, so it has no place for a repeat call today. It may not need one. The program is still running, so the current key is still in memory, and the placeholders can be filled from it with no read at all.

One case breaks that. `restore` accepts a checkpoint that was read back from a file (`lib/runtime/checkpoint.ts`). Such a checkpoint can come from another run with a different saved input:

```agency
// this run:        secret KEY = env("ACCOUNT_B_KEY") with approve
// the checkpoint:  saved input "ACCOUNT_A_KEY"
restore(checkpointFromFile)
```

The key in memory is for account B, and the checkpoint expects account A.

## Owner decisions and follow-up investigation

These decisions supersede the candidate restore order in the plan. Keep the spec and plan unchanged until the investigation ends. The nine tests above exercise a hand-written module. The checks below are still open.

### Decisions

- **External resume:** reconstruct, decode, then run. After validation and policy installation, use the bootstrap window in `initStaticsForResume` before `restoreState` loads paused frames. Repeat each present per-run secret's call once with its saved inputs, declaration modifier and applicable policy. Do not repeat ordinary global initialization.
- **Keep results local to this restoration.** Pass a temporary lookup table to the shared decoder for globals, frames and branches. Resolve protected copies during decoding. Never serialize the table or share it across restores. Discard it on success or failure. Decoding, inspecting and cloning alone never execute an initializer.
- **In-process `restore(cp)`:** reuse the current secrets only for a compatible checkpoint from the same execution and credential context. Reject a mismatch or unverifiable origin before replacing live state. Do not read credentials again as a fallback. Leave checkpoints without secrets on their existing path. This rule does not prohibit an authorized external resume in a new process.
- **Program isolation is required.** A program must not run another program's initializers. Documentation alone is insufficient. Exclude unrelated modules before checking for missing initialization marks or invoking any affected initializer.
- **Static secrets are provisional.** Use ordinary static lifetime: cold initialization repeats the full expression; a warm process reuses the value. Defer support if the compiled test requires substantial new machinery.

### Investigate now, before either PR

Use current Agency syntax, fake hosts and hand-written registry entries where needed. Record which behavior each test actually exercises. Save focused test output and timings to files. Use distinct fake credentials and log decisions and counts, never real secrets.

1. **Reproduce cross-program initialization.** Load two independent compiled programs in one TypeScript process. Run A alone, then B, and reverse the load order. Count global and static initializers and callback registrations, including a shared dependency. Check fresh entry through a node and an exported function, then resume. A must never ask its host for B's credential. Trace `lib/runtime/crossModuleInitRegistry.ts` and `lib/runtime/node.ts`.
2. **Find the smallest isolation fix.** Trace `lib/compiler/compileClosure.ts`, `lib/compiler/initDepGraph.ts` and generated registration code. Can the entry point supply its transitive module list while preserving dependency order? Check global, static and callback registration, late imports and rewind. Distinguish an unrelated module (ignore it) from a required secret-bearing module absent from the saved initialization flags (refuse before side effects). Estimate the change and recommend whether it needs a prerequisite PR.
3. **Establish checkpoint origin for `restore(cp)`.** Follow `lib/runtime/checkpoint.ts`, `applyRestoreSignal` in `lib/runtime/resumeSetup.ts` and their callers. Test a real in-memory restore and a file round trip. Include different saved inputs and two users with identical inputs but different host credentials. Matching inputs or a caller-supplied run ID alone do not establish ownership. Identify trusted evidence available to the runtime and report which cases must fail closed. Check zero extra reads and no partial state replacement on refusal.
4. **Overlap two external resumes.** Pause both fake hosts mid-read so the calls overlap. Use identical module and declaration names with distinct results. Verify that each continuation sees only its own result. Repeat with one failure and check handler cleanup and independent retry.
5. **Check indirect dependencies.** A helper can read another global secret without receiving it as an explicit argument. Test an earlier binding, an unresolved later binding and a cycle. Can the temporary globals safely expose only completed results? Recommend a rule for unsupported reads. No code may observe a placeholder or silently read a stale credential.
6. **Exercise a real fork.** Pause one branch after a sibling finishes. Follow `lib/runtime/runBatch.ts`, `RuntimeContext.restoreState` and `reviveStackNewestFirst` in `lib/runtime/state/stateStack.ts`. Use test markers for references until the feature exists. Verify the root, branch globals and saved results agree, aliases survive, isolated clones remain independent and only one read occurs per declaration. Flag any state decoded outside the shared table.
7. **Check compiled top-level interrupts.** Use ordinary global declarations to trace unanswered, propagated and rejected reads, including `env` converting failure to `null`. Determine how the repeat call can fail a previously present credential without swallowing an unanswered read, consuming the HTTP response or producing a half-restored checkpoint. Verify root rejection still wins and the original checkpoint remains usable.
8. **Measure the baseline.** Record unmarked loop and call timings, checkpoint size, commands, iteration counts and test environment so PR 1 can repeat the comparison. Ask the owner to set an acceptable overhead once measurements are available.

Stop and report any path that skips an applicable handler, exposes an unresolved value, mixes users' credentials or consumes a paused frame or answer. Do not implement the feature to complete the investigation.

### Acceptance tests during implementation

These require the compiler or metadata changes. Record them as pending rather than blocking the investigation on syntax that does not exist yet.

- **PR 1:** repeat the baseline and verify tags and shared field identities across real JSON checkpoints, branches and node transitions.
- **PR 2:** compile a global secret and pause an authenticated `fetch`. Search the serialized interrupt, checkpoint and post-return logs for a fake sentinel. Resume in a fresh process with a changed key. Expect one repeat read with the original saved inputs, one approved request with the new credential and no request on rejection. Repeat the restore, concurrency, fork and missing-credential cases with actual compiled declarations.
- **Optional static support:** compile a static secret, check cold and warm behavior, and verify all saved copies receive the current static value before any resumed statement runs.

### Final report

Append the tested call order, evidence and remaining unknowns here. Recommend an architecture and list any decisions still needed from the owner. Give separate go/no-go recommendations and effort estimates for PR 1 (shadow metadata and tags) and PR 2 (global secrets). State whether module isolation warrants a prerequisite PR, its cost and which work it blocks. Report the static decision separately. Once the owner reviews the findings, reconcile the spec and plan together.

## Follow-up results

January 1, 2027. These are the eight checks from "Investigate now, before either PR". No feature code was written. Nothing found is a reason to stop, but check 1 found a problem that exists today and must be fixed before PR 2.

Each check says how it was tested:

- **Compiled**: real Agency programs, compiled and run. The programs are in `tests/agency-js/investigation-*`, and each folder has an `observed.json` with the recorded output.
- **Hand-written**: the tests in `lib/runtime/globalSecretRestore.test.ts`, which register a hand-written module and call the real `restoreForResume`.
- **Read**: found by reading the code, not tested.

### 1. A run of one program runs another program's top-level code (compiled)

Reproduced. The test loads two independent programs, A and B, into one process and runs only A. Both import one shared module.

```text
run of A, entered through its node:
  shared static
  shared global
  A static
  A global: reads the credential of program A
  B static
  B global: reads the credential of program B      <- B's top-level code, in A's run
  A callback fired
  B callback fired                                  <- B's callback, on A's node
```

- The same happens when A is entered through an exported function, and with the load order reversed.
- With only A loaded, none of B's code runs.
- A resume of A runs B's static initializers. It does not run B's global code, because the paused run already marked B as initialized.

With global secrets, a run of A would ask its host for B's credential. B's callbacks firing on A's nodes is a bug today, with or without secrets.

The test is `tests/agency-js/investigation-cross-program`.

### 2. The smallest isolation fix (read)

A fresh run calls `__initAllRegistered`, which loops over every module that has been loaded. The static and callback loops do the same. None of them knows which program is running.

The compiler already knows each module's imports (`lib/compiler/compileClosure.ts`). The fix I recommend has three parts:

1. Each compiled module registers the list of Agency modules it imports, next to the three registrations it makes today.
2. Each compiled program gives its own module name to its `RuntimeContext`. Every entry point already passes that context: a node, an exported function, a resume and a rewind.
3. The three loops visit only the entry module and the modules reachable from it through those lists, in the order they loaded, as today.

This also separates the two cases the owner asked about. A module outside the program's list is ignored. A module inside the list that the checkpoint does not mark as initialized is the case to refuse, before any of its code runs, when it declares a secret.

My estimate is two to three days, most of it regenerating fixtures, because every compiled file gains one line. I recommend a separate PR before PR 2. It fixes a bug that exists today, it is small, and PR 1 does not need it.

Two things I did not check: whether stdlib modules use the same module names in the registry as in import lists, and whether a module can be imported in a way the compiler's import list misses.

### 3. Where a checkpoint came from, for `restore(cp)` (compiled and read)

Today `restore` accepts any checkpoint and checks nothing about its origin.

- A checkpoint made and restored in the same run works.
- A checkpoint written to JSON and read back also works. `restore` cannot tell it from the original.
- A checkpoint has a `traceId` field. It has a `signature` only when the host has a signing key, and the test run had none.
- `restore` does not verify a signature. Only the `agency resume` command does (`lib/runtime/cliEntry.ts`).
- A checkpoint has no field naming the run that made it. Each run keeps its own list of the checkpoints it made (`ctx.checkpoints`). That list starts empty in every new process, so it is lost after a resume from outside.

That leaves two kinds of evidence the runtime can trust:

| Evidence | What it proves | When it is available |
|---|---|---|
| The checkpoint is in the run's own list, with the same contents | This run made it, in this process | Until the program is resumed from outside |
| A valid signature, and a `traceId` equal to the current run's | This host made it, for this run, and nobody changed it | Only with a signing key |

A `traceId` without a signature proves nothing, because the caller can write any value there. Matching saved inputs prove nothing either.

I recommend this rule for a checkpoint that holds a secret: `restore` accepts it when either row of the table holds, and refuses it otherwise. A checkpoint with no secrets is not affected.

The check belongs at the top of `restoreFor` in `lib/runtime/checkpoint.ts`. Today that function counts the restore and deletes later checkpoints before it throws the signal. A refusal placed before those lines changes no state and makes no read.

The two-user case cannot be tested until secrets exist. Under the rule it is refused: user 2's run did not make user 1's checkpoint, and the `traceId` differs.

### 4. Two resumes at once (hand-written)

Two resumes of the same module ran in one process, each with its own fake host. Both were stopped in the middle of their read, then finished in the opposite order.

- Each resume got only its own credential.
- When one was rejected by its policy, it failed alone. Its `with approve` handler was removed, nothing was restored, and the other resume finished normally.
- The failed checkpoint resumed on a second try.

The repeat call keeps its state on the run, not on the module, so two runs do not meet.

One difference from a real static: a compiled static initializer runs once per process. The repeat call must run once per resume, so it needs its own function in the same place. It cannot be a static initializer.

### 5. A secret's function that reads another secret (hand-written)

```agency
secret FIRST = readFirst() with approve
secret SECOND = readSecond() with approve     // readSecond's body reads FIRST
```

The function does not receive `FIRST` as an argument. It reads the global directly. During the repeat pass the globals are a copy made from the checkpoint, so:

- A secret that has not been read again yet shows its placeholder. The test confirms a function can see it.
- A secret that was read again earlier in the pass shows its new value, if the pass writes each result into the copy as it goes. The test confirms this works.

I recommend this rule. The pass runs in declaration order and writes each result into the copy. A read of a secret that has no result yet stops the resume with an error that names both secrets. Compiled code reads every global through one function, `GlobalStore.get`, so one check there covers every read. A cycle fails the same way, at its first read.

I did not test what the first run gives a function that reads a later global. If that is `null` today, the first run and the resume would differ: `null` the first time, an error on the resume. The compiler should refuse this at compile time where it can see it.

### 6. A real fork (compiled)

One branch finished and the other paused. The saved checkpoint held the marker in six places:

```text
checkpoint.stack ... locals.headers.Authorization        the root program's record
checkpoint.stack ... locals.alias.Authorization          a second name for that record
checkpoint.stack ... branches ... result                 the finished branch's saved result
checkpoint.stack ... branches ... locals.mine            the paused branch's local variable
checkpoint.stack ... branches ... globalsJSON ... KEY    the paused branch's copy of the globals
checkpoint.globals ... KEY                               the root globals
```

All six are inside `checkpoint.stack` or `checkpoint.globals`. Saved state is decoded in only three places in the runtime:

- `restoreState`, for the globals and the stack. Branch stacks and branch globals go through it with the same table.
- `initStaticsForResume`, for the throwaway copy of the globals.
- `restoreState` again, for held connections, which hold functions and no program data.

So one lookup table passed to `restoreState` reaches all six places, and I found no state decoded outside it. After the resume, both branches returned the right values and the alias still pointed at the same record.

The finished branch's result was `"finishes:MARKER-KEY-7f3a"`, a string built with interpolation. That text would be saved as plain text with the feature too, as the spec says.

This check used a marker string, not real placeholders. The one-read-per-secret part waits for PR 2.

### 7. Top-level interrupts today (compiled)

| Declaration | Policy | Value of `KEY` |
|---|---|---|
| `env(...) with approve` | none | the credential |
| `env(...) with approve` | reject | `null` |
| `env(...) with approve` | propagate | `null` |
| `env(...)` | none | `null` |
| `env(...)` | approve | the credential |
| `env(...)` | reject | `null` |
| a user's own function that raises a plain `interrupt`, no `with` | none | a failure value, and the run continues |

Three things follow for the repeat call.

- **No top-level read stops a run today.** A rejected, unanswered or propagated read leaves a value in the variable and the program carries on. The repeat call has to check the value itself.
- **With `env`, every kind of refusal looks like an unset variable.** All of them give `null`. So the rule "a secret that was a string must be a string again" catches a rejected read, an unanswered read and a missing variable alike. The error message cannot say which one happened.
- **A user's own function can leave a failure value in the variable.** The declaration has to check its result on the first run too. A result that is neither a string nor `null` should stop the run at the declaration.

A rejecting policy still wins over `with approve`. The repeat call is made before the checkpoint is restored, so it cannot use up the answer to the paused `fetch`, and a failure leaves nothing half restored. The hand-written tests cover both.

### 8. Baseline (compiled)

Measured on this worktree at main (`a7816f2c5`) plus the investigation files. Node v26.12.1, Apple M5 Ultra. Each number is the median of 7 runs of 20,000 rounds, after one warm-up run.

| What one round does | Time per round | Spread of the 7 runs |
|---|---|---|
| Copy a number and add it | 3.22 microseconds | 64.1 to 67.9 ms |
| Call a function | 12.06 microseconds | 239.9 to 242.7 ms |
| Make a record, alias it, write a field, read a field | 4.44 microseconds | 88.4 to 89.3 ms |

A checkpoint of a program holding 1,000 small records is 137,387 bytes.

To repeat it:

```bash
pnpm run agency compile tests/agency-js/investigation-baseline/bench.agency
cd tests/agency-js/investigation-baseline && node run.mjs 20000 7
```

## Final report

### The order that was tested

```text
1. check the checkpoint, apply edits, check the code is unchanged
2. install the run's policy
3. run static initializers                  on a throwaway copy of the saved globals
4. call each secret's function again        same place, same copy (hand-written tests)
5. restore the checkpoint                   one decode for globals, stack and branches
6. run the program
```

Step 4 is checked by the declaration's `with` and the policy from step 2. The stack is empty there, and the answer to the paused `fetch` is not loaded yet. Step 5 is where placeholders would be replaced. No statement runs between 5 and 6.

### Recommended design

- For a resume from outside: the order above, with the results of step 4 kept in a table on the run and passed to the decoder in step 5.
- For `restore(cp)`: no read. Fill from the secrets the program already holds, after the origin check in check 3.
- For program isolation: the fix in check 2, as its own PR.

### Go or no-go

- **Isolation PR: go, first.** About two to three days. It blocks PR 2 and nothing else.
- **PR 1, tags follow variables: go.** Nothing in this investigation touches it. Its size is unchanged from the plan. It needs the owner's limit on slowdown before it starts.
- **PR 2, global secrets: go, after the isolation PR.** Step 4 and step 5 reuse places that exist, so PR 2b needs no second stack and no new restore path. It gains three small pieces: the origin check in `restore`, the check in `GlobalStore.get`, and the check of the declaration's result. I expect PR 2b to be smaller than planned, but I have no measured number.
- **`static secret`: go, provisionally.** It needs nothing beyond step 5 reading the static's value. A compiled test has to confirm it.

### Decisions needed from the owner

1. **The slowdown limit for PR 1**, using the baseline in check 8.
2. **The origin rule for `restore(cp)`** in check 3. One consequence to accept: without a signing key, a program that was resumed from outside can no longer `restore` an older checkpoint that holds a secret.
3. **A secret's function that returns a failure value** on the first run. I recommend stopping the run at the declaration.
4. **A secret's function that reads a secret with no result yet.** I recommend an error that stops the resume, and a compile error where the compiler can see the read.
5. **The isolation fix as a separate PR** before PR 2.

### Still unknown

- Whether stdlib modules fit the import lists in the isolation fix.
- What the first run gives a function that reads a later global.
- One read per secret with real placeholders in a fork.
- The two-user case for `restore(cp)`.
- Cold and warm behaviour of a compiled `static secret`.

The last three need the feature and are listed under "Acceptance tests during implementation".

## Owner decisions after the final report

January 1, 2027.

1. **The slowdown limit for PR 1:** 10%. PR 1 measured 4% on copies, 1.5% on calls, 1% on record writes, and no change in checkpoint size (`docs/dev/runtime/shadow-metadata.md`).
2. **The origin rule for `restore(cp)`:** accepted as recommended in check 3.
3. **A secret's function that returns a failure value on the first run:** the run stops at the declaration.
4. **A secret's function that reads a secret with no result yet:** an error stops the resume, and the compiler refuses the read where it can see it.
5. **The isolation fix: not now.** This reverses "Program isolation is required" in the decisions above. Module loading and initialization are a complex area that took a long time to get right, and the bug needs two unrelated programs loaded into one process, which the owner does not need to support. No isolation PR is planned, and PR 2 does not wait for one.

What decision 5 means for global secrets: in a process that has loaded two unrelated programs, a run of one program reads the other program's global secrets at its start. The spec and the guide must state this limit. The `agency serve` command loads one program per process and is not affected.

