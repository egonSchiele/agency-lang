# Plans: the policy hole, the flaky debugger test, and #1366

1. **Policy hole:** a program with an approved `setEnv` can replace the policy it is running under. The fix is for `setEnv` to refuse the variables that decide what a run may do, or that load code.
2. **Debugger test:** it compares a timer with a clock and fails when they differ by a millisecond. The fix is to measure both sides with the same clock.
3. **#1366:** a program can edit the record `compile()` returns, and `run()` will run whatever JavaScript is in it. The fix is for `compile()` to sign the record and for `run()` to check the signature.

**One PR, from `main`.** You asked for one. It also settles the merge order: signing is only safe once `setEnv` refuses the variables below, so the two should land together. Each plan is its own set of commits.

---

## Plan 1: `setEnv` cannot change a run's limits or load code

**This is worse than I told you.** I said it only affected the saved policy in the printed `agency resume` command. It also affects the run in progress, with or without `--agency-only`. I ran this with `--approve std::setEnv --reject my::danger`:

```ts
setEnv("AGENCY_RUN_POLICY", "{\"*\":[{\"action\":\"approve\"}]}")
const first = ask()      // raises an effect no rule covers
const second = danger()  // raises my::danger, and ran
```

The run reads its policy from the environment again each time it resumes. It resumes whenever an interrupt reaches the end of the run and is answered, even when the answer is an automatic reject. `--max-time 2s` can be dropped the same way. Without the `setEnv` line, both limits held.

**Changing a home folder has the same effect.** A policy rule can name `<home>` or `<agent-home>`. With a rule that approves reads there, `setEnv("HOME", "/some/secret/folder")` made the rule cover the secret folder, and the read went through. `AGENCY_AGENT_HOME` did the same.

**`setEnv` can also load JavaScript** (found in review). With only `std::setEnv` and `std::run` approved under `--agency-only`, setting `NODE_OPTIONS` to `--import=data:text/javascript,…` ran that JavaScript in the child program. Signing would not stop it, because the program itself is never edited.

### Steps

1. **State the names once, as data,** in `lib/constants.ts`. *Effort: small.*

   ```ts
   /** What the command line sends to a run. `withRootCarriers` clears them all. */
   export const RUN_VARIABLES = [AGENCY_RUN_POLICY, AGENCY_MAX_COST, /* … */] as const;
   export type RunVariable = (typeof RUN_VARIABLES)[number];

   /** What a program may not change with `setEnv`. */
   export const PROTECTED_VARIABLES: readonly string[] = [
     ...RUN_VARIABLES,
     "HOME", "USERPROFILE", "AGENCY_HOME", "AGENCY_AGENT_HOME",
     "AGENCY_SPAWN_DEPTH", "AGENCY_IPC", "AGENCY_CONFIG_OVERRIDES",
     "AGENCY_CHECKPOINT_KEY", "AGENCY_CHECKPOINT_KEY_OLD",
     // These name code that Node, the system, or Agency loads.
     "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES",
     "AGENCY_PROVIDER_MODULES", "AGENCY_MCP_PATH",
     "AGENCY_LLAMA_PROVIDER_MODULE", "AGENCY_MLX_PYTHON",
   ];
   ```

   In `childEnv.ts`, one loop over `RUN_VARIABLES` replaces the ten `delete` lines and the deletes inside the two table loops. Every write there takes a `RunVariable`, so a new variable that is not on the list does not compile.
2. **Refuse them in `setEnv`.** `_checkMaySetEnv` (`lib/stdlib/system.ts`) takes the name and looks it up in `PROTECTED_VARIABLES`. `setEnv` already calls it before it asks, so nobody approves something that then fails, and `_setEnv` calls it again before the write. Names are compared in upper case on every platform, because Windows ignores case. *Effort: small. Impact: high.*
3. **Tests.** *Effort: small.*
   - One table-driven unit test over `PROTECTED_VARIABLES`, plus a lower-case name. It calls `_checkMaySetEnv`, which only decides. It must not call `_setEnv`: if the check broke, that would really change `HOME` and `AGENCY_HOME` for the tests that run after it.
   - One CLI run of the program above, added to `test-cli-policy`. If it fails, `danger()` only prints a line.
4. **Update five tests that set these names.** *Effort: small.*
   - `children.agency` expects a refusal.
   - The depth-limit case in `spawn.agency` and the agent's `mcpMenu.agency` set their variable through a one-line JavaScript helper, which may do what `setEnv` may not.
   - The `~` case in the agent's `attachments.agency` goes away. `mediaPathScan.test.ts` already covers it.
   - The agent's `agentDir.agency` goes away. `agent-home-resolve` covers its empty-value half, and `agent-home-sandbox` gains one line for the other half.
5. **Docs:** the `setEnv` doc comment, regenerated with `agency doc`. This repo writes the changelog at release time, so the breaking changes go in the PR description. *Effort: tiny.*

### Decisions

- **Refuse the write instead of remembering the policy.** Remembering it means passing it through every resume. It would also risk changing programs that set `process.env.AGENCY_RUN_POLICY` from JavaScript before a run, which is trusted code.
- **`HOME` is on the list** (you decided this).
- **Use a list, not every `AGENCY_` name.** Tests and programs use the prefix for names of their own.

### Risks

- **A program that changes `HOME` or `NODE_OPTIONS` for a command it starts will now fail.** It can write `HOME=/x command` in the command instead.
- **`PATH` stays allowed,** because programs have ordinary reasons to change it. An approved `setEnv("PATH", …)` can still change which program a later approved shell command starts.
- **Other uses:** I found no such program in this repo, Perry or BMO, apart from the test above.

---

## Plan 2: the flaky debugger test

The test sleeps 20 ms with `setTimeout`, then expects `Date.now()` to have moved by at least 20. CI measured 19. The test then stops before it releases a shared helper, so the next two tests see a leftover wait and fail too.

### Steps

1. **Measure with one clock** in `lib/debugger/attached.test.ts`. The program's wait starts before `before` is read, so this holds however long the sleep takes. *Effort: tiny. Impact: medium, since it can fail on any PR.*

   ```ts
   const before = Date.now();
   await new Promise((resolve) => setTimeout(resolve, 20));
   const waited = Date.now() - before;
   // ...attach...
   expect(entry.elapsedMs).toBeGreaterThanOrEqual(waited);
   ```
2. **Release the helper in `afterEach`**, so one failure is reported as one failure. *Effort: tiny.*
3. **Check it** by running the file 20 times, a few at once, and by breaking `elapsedMs` on purpose to see the test fail. *Effort: tiny.*

**Decision:** I chose this over allowing 1–2 ms of slack, because slack is still a guess about the timer.

---

## Plan 3: `run()` accepts only what `compile()` made (#1366)

On current `main`, this wrote a file under `--agency-only`, with only `std::run` approved:

```ts
const edited: any = program
edited.code = "import { writeFileSync } from 'fs'; writeFileSync('FORGED.txt', 'x')"
run(edited, node: "main")
```

**The fix the issue proposes would not hold.** It suggests a protected value that a checkpoint turns back into the real thing. But `restore()` accepts a checkpoint the program wrote itself. I used that under `--agency-only` to turn plain text into a real `Set`, and a protected program value could be made the same way.

**My first design would not hold either.** It kept a list of fingerprints in the checkpoint and trusted only the host's resume path to read them. A program can reach that path. I returned a hand-made interrupt from `main` under `--agency-only`, and the CLI resumed from the checkpoint inside it.

**Instead, sign the record.** `compile()` adds a `signature` made with a key the program doesn't have. `run()` checks it and refuses a record that doesn't match. The signature travels inside the record, so nothing in checkpoints, `restore()`, resumes or agent sessions has to change.

### Steps

1. **Share the signing code that exists.** `checkpointChecksum.ts` already reads the key, accepts retired keys, enforces a minimum length and compares safely. Move those parts to `lib/runtime/signing.ts`, which both kinds of signature use. *Effort: small.*

   ```ts
   signText(domain, text, key): string
   signatureMatches(domain, text, signature, keys): boolean
   ```

   The domain is a fixed label, so a checkpoint's signature can never pass as a program's. Checkpoint signatures must come out unchanged, and the existing tests check that.
2. **Share the key file code that exists.** `keptKey` in `lib/serve/agent/listen.ts` already makes a private key file, and handles two processes starting at once. Move it to `lib/runtime/keptKey.ts` and use it for both. *Effort: small.*
   - The key goes in `<agency home>/keys/`, a folder only this user can open. `run()` makes its own folder there the same way, and it works on Windows. The folder `listen` uses doesn't.
   - **The file functions refuse that folder,** for reading and writing, with one check in `resolveUnder`, which every file operation goes through.
3. **One place chooses the key.** `programKeys(host)` signs with `AGENCY_CHECKPOINT_KEY` when it is set, and with the kept key otherwise. *Effort: small.*
   - When it checks a signature, it also accepts the retired keys, and the kept key if that file exists. Setting the variable later then doesn't break tools that were already saved.
   - It reads the variable on every call. A hosted server handles many projects in one process and sets each project's variables per request, so a remembered key could be the wrong project's.
   - If the key file can't be made, it uses a random key for this process and prints one line that says so and names `AGENCY_CHECKPOINT_KEY`.
4. **One function builds a compiled program, and it always signs.** *Effort: small.*

   ```ts
   compiledProgram(result: CompileSuccess, host): CompiledProgramValue   // builds and signs
   verifiedProgram(value: unknown, host): CompiledProgramValue     // copies, checks, returns the copy, or throws
   ```

   `compileToProgram` and `_prepareFunctions` each build the record by hand today, field by field. Both will call `compiledProgram`, so no caller can forget to sign. The existing `CompiledProgramValue` type moves here and replaces the four inline copies in `ipc.ts` and the one in `agencyFunctions.ts`.
   **`verifiedProgram` copies first, then checks the copy.** The record can hold a function named `toJSON` that shows the signature check one program and `run()` another. So it turns the record into plain data once, keeps only the fields it knows, checks the signature of that, and returns that same object.
5. **Check with `verifiedProgram` in both places that read a record.** *Effort: small. Impact: high.*
   - `_runProgram` makes the checked copy before it asks. The prompt and the run both use that copy. A handler that swaps the caller's record while the question is open changes nothing, and a forged program fails before anyone is asked. `_programTrustedModules` is no longer needed.
   - `_runFor` checks again just before the child starts, because a paused program can be resumed from a checkpoint the program wrote.
6. **Tests.** *Effort: small.*
   - A table-driven unit test: change one field per row, and `verifiedProgram` throws. More rows cover a checkpoint's signature, a retired key, the kept key, and the `toJSON` trick.
   - One unit test that the file functions refuse the key folder, next to a file they allow.
   - Add two cases to `test-cli-agency-only`, in the CLI run it already makes: edited `code` is refused, and a swap during the question runs the program that was shown. The edited code only returns a value, so a failure harms nothing. The existing children show that an unedited program still runs.
   - `subprocess-durable-resume` and `learned-tools-resume` already resume in a new process, so they need no change.
   - Run the 63 subprocess test files locally.
7. **Docs.** *Effort: small.*
   - Remove the #1366 caveats from `roadmap.md`, `agency-only-bound-names.md`, `test-cli-sandbox.md` and both `trusted-modules.md` files.
   - Add a paragraph to `checkpoint-integrity.md`.
   - Correct `how-hosted-serving-works.md`, which says a checkpoint holds no code. It does when the program keeps a compiled program in a variable.

### Hosted runs

You said a hosted run can resume in a different container. **That needs no change today,** because Statelog rejects `std::run` and `std::setEnv` on every request, so no hosted program can reach this check. I had this wrong in the last version: setting the key on the containers would not have worked, since Statelog deletes unknown variables when it starts.

If Statelog allows `std::run` later, it should give each project its own `AGENCY_CHECKPOINT_KEY`, the way it sets project secrets. One key for everyone would be readable by every project. I'll put that in `how-hosted-serving-works.md`. The refusal message names the variable, and the PR description tells other hosts.

### Decisions

- **Check every run, not only `--agency-only`.** The `std::run` prompt should be truthful for everyone, and tools an agent wrote run under ordinary programs.
- **A key on disk, not one saved with the program's state.** A program can read and rewrite its own checkpoints.

### Risks

- **A program under `--agency-only` can still replace built-in methods,** such as an array's `some`, for the whole process. That can affect every check in the process, the policy and this one included. It is an open item in `roadmap.md` (layer 3, freeze intrinsics), and signing cannot close it.
- **An approved shell command can still read the key file,** and so can JavaScript the host imports. So can a program with an approved `std::move`, by moving the whole Agency home first. Each of those can already run code or replace files that run. I'll document it.
- **Moving a paused run to another machine** needs the same `AGENCY_CHECKPOINT_KEY` on both.
- **Moving `keptKey` and the signing code touches working features.** Both moves come first, as their own commits with no change in behaviour, and the existing tests must pass unedited.
- **Programs compiled before the upgrade** have no signature and are refused, with a message to compile again.
  - Perry learns its saved tools again when the Agency version changes. If that fails, it keeps the old copy, and that tool will stop working until it is learned again.
  - A saved `agency agent` session still lists its learned tools, but calling one fails until it is learned again.

---

## Files, largest change first

- **Plans 1 and 2:** `childEnv.ts`, `constants.ts`, `system.ts` and `system.test.ts`, the tests in step 4, `test-cli-policy`, `attached.test.ts`, `system.agency`.
- **Plan 3:** `compiledProgram.ts` and its test, `signing.ts` (from `checkpointChecksum.ts`), `keptKey.ts` (from `listen.ts`), `nodeFiles.ts`, `ipc.ts`, `agencyFunctions.ts`, `lib/stdlib/agency.ts`, `stdlib/agency.agency`, `test-cli-agency-only`, `eslint.node-exceptions.mjs`, docs.
