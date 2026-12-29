# Stop a run's child process when the run is cancelled

**Problem:** cancelling a run doesn't stop a child process it started with `run()`, `runFile()` or `runFunction()`. I cancelled a run at 1.5 seconds while its child slept for 4. The run went on for 4.6 seconds and returned the child's result.

**Solution:** fix it in Agency, then delete Perry's workaround, `stopsWithRun`, in the PR that upgrades Perry.

## Steps

**1. Agency PR** (small effort, high impact)
- Commit this plan on the `cancel-stops-child` branch, in the worktree where it is saved.
- In `lib/runtime/ipc.ts`, also give the child the run's own signal: `AbortSignal.any([abortSignal, ctx.getAbortSignal()])`.
- Add an `agency-js` test that cancels a run while its child sleeps, once at the start and once after an interrupt and a resume. It checks that the child never reaches its next line.
- Run the existing subprocess, guard and race tests. `guard-around-run` matters most: an ordinary time guard must still not stop a child.
- Update `subprocess-ipc.md`, which already claims a cancel stops the child, and `CHANGELOG.md`.

**2. One Agency release** with this fix and the removal of `run.call` (medium effort, because the removal is the larger PR)

**3. Perry PR: upgrade from 0.61.2 and delete the workaround** (large effort, high impact)
- Keep saved chats working (first risk below). Do this first.
- Delete `src/agent/stopsWithRun.ts`. `packHook.agency` and `providerProgram.agency` call `launch(...)` directly. The handlers around both calls don't change.
- Fix the tests the upgrade breaks. Update the version in the worker and access `package.json` files, the core's pinned fingerprint, and `pack-hooks.md`.
- "cancelling stops the hook itself, at its start and after an answer" already covers this. Without the workaround it fails on 0.61.2 and on 0.63.0. With the Agency fix added to 0.63.0, all 21 tests in that file pass.

## Key decisions

- **Fix `ipc.ts`, not the signal every branch gets.** Only child processes have the bug. Other branches and calls to remote agents already check the run's signal.
- **Use the run's signal, not the branch's full signal.** The full one includes ordinary time guards. Those must not stop a child, because a person can approve more time.
- **Delete the workaround in the upgrade PR.** It can't go earlier, because 0.61.2 has the bug. It can't stay later, because the release removes `run.call`.

## Risks

- **The upgrade could end every saved Perry chat.** Agency 0.63.0 refuses checkpoints written by 0.61.2. Perry's `restart.ts` rewrites a saved chat but keeps the old format, and it doesn't know the new one, where each object has an ID. It needs to convert old chats. I read this in the code and have not tried a real saved chat.
- **The upgrade breaks about 20 Perry tests.** I ran the 18 test files that failed on 0.63.0 again on both versions: 24 tests fail on 0.63.0 and 5 on 0.61.2. Known causes are the new checkpoint format, stricter `run()` arguments, and local imports that now need `./`.
- **Approval cards:** the Agency fix and the deletion add no question, so neither can make a card appear. The upgrade can. `safeBash` now raises `std::copy` and `std::move`, which open PR #561 covers. One sample also loses its "always approve when" choice for a remote agent's write. I don't know why yet.
- **Hooks waiting for an answer during the upgrade can't resume.** They have to be started again.
- **Esc in `agency agent` will now stop a child program too.** I think that is right, but it is a visible change.

## Files, largest diff first

- **Agency:** the new `tests/agency-js/` program, `subprocess-ipc.md`, `CHANGELOG.md`, `lib/runtime/ipc.ts`
- **Perry:** `src/agent/driver/restart.ts` and its tests, the tests and fixtures the upgrade breaks, `stopsWithRun.ts` (deleted), the two `.agency` files, the `package.json` files, `pack-hooks.md`

## Question for you

- Should converting saved chats be its own Perry PR, landing before the upgrade? I recommend one PR, because the conversion can only be tested on the new version.
