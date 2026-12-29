# `runBatch` — the concurrent-interrupt primitive

`lib/runtime/runBatch.ts` is the single runtime primitive that owns
concurrent-interrupt orchestration. Four callers delegate to it:

- `Runner.runForkAll` — `fork(items) as item { ... }` (mode `"all"`).
- `Runner.runRace`    — `race(items) as item { ... }` (mode `"race"`).
- `PromptRunner.parallel` — parallel tool calls inside `runPrompt`
  (mode `"all"`, `recordBranchOutcomes: false`).
- `_run` in `lib/runtime/ipc.ts` — subprocess execution via
  `std::agency run()` (mode `"all"`, a single child whose invoke forks
  the subprocess; a paused child's interrupts get the parent-side
  shared checkpoint stamped by `runBatch`).

The full architectural context — what BranchState looks like, why the
slice rule exists, how the leaf checkpoint vehicles into the parent's
serialised state — is in
[`docs/dev/runtime/concurrent-interrupts.md`](./concurrent-interrupts.md). This
doc focuses on the **primitive's API and contracts**.

## Signature

```ts
export async function runBatch<T>(opts: RunBatchOpts<T>): Promise<RunBatchResult<T>>;

type RunBatchResult<T> =
  | { kind: "values";     values: T[] }
  | { kind: "interrupts"; interrupts: Interrupt[] };
```

For the full `RunBatchOpts` field set (`parentStack`, `parentFrame`,
`checkpointLocation`, `children`, `mode`, `raceWinnerLocalKey`,
`recordBranchOutcomes`, `hooks`), read the JSDoc on the type in the
source — it's the canonical reference and stays in sync with the code.

## Three modes

- **`"all"`** — `Promise.allSettled`; every child runs concurrently.
- **`"sequential"`** — `for...of` loop; each child runs after the
  previous resolves.
- **`"race"`** — `Promise.race`; first to settle wins, losers get
  `abortController.abort()` and their branches are deleted. Resume
  dispatch is folded in: if `raceWinnerLocalKey` holds a number, only
  the winner re-runs.

### Sequential mode

`"sequential"` is currently unused by any caller — `Runner.hook` was
the previous user and was removed when callback-interrupt propagation
was deleted. The mode is preserved for callers that want ordered side
effects with shared batch-checkpoint semantics.

## The slice rule (caller contract)

`opts.parentStack` MUST be the **local slice** that the caller is
holding (e.g. the branch stack you were handed if `runBatch` is itself
called inside a child of an outer `runBatch`), NEVER `ctx.stateStack`.
The shared batch-level checkpoint stamps from this stack; passing the
wrong slice yields a checkpoint that captures the wrong frame chain
and silently breaks resume.

This is the **one** discipline `runBatch` callers must observe. Every
existing adapter (`runForkAll`, `runRace`, `PromptRunner.parallel`,
`_run`) gets this right; review any new adapter against the slice rule
before merging.

## The `invoke` no-throw contract

Each `BatchChild.invoke` MUST RETURN `T | Interrupt[]` and never THROW
an `Interrupt[]`. Other JS errors may be thrown — `runBatch` rethrows
the first one it sees and abandons any interrupts that sibling
branches collected (the rethrown error wins; callers that need both
must catch inside `invoke`).

An aborted branch can also FULFILL with an `AbortedResult` (compiled
frames convert aborts into return values — see `docs/dev/runtime/saveDraft.md`).
`startInvoke` normalizes that immediately: one `.then` drops the
branch's partial (`atForkBoundary`) and rethrows the exception form, so
every join path below keeps seeing branch failure as a rejection, and
an aborted value can never be recorded as a branch result. Raw abort
exceptions from a branch's own frames (fork-branch blocks have no
conversion catch) take the rejected path directly, as before.

A pre-Task-4 audit (recorded at the top of `runBatch.ts`) found one
violation site: `PromptBailout` throws inside `promptRunner.ts`. Those
were converted to returns when `runPrompt`'s tool loop migrated.
Future adopters should re-run the audit on their code path
(`grep -nE "throw .*[Ii]nterrupt"`).

## Defensive guards

- **Duplicate child key.** `runBatch` validates `children[*].key`
  uniqueness up front and throws a clear error if two children share
  a key. Same key would clobber the branch state.
- **Mode-flip mismatch.** If `parentFrame.locals[raceWinnerLocalKey]`
  is set but `mode !== "race"` (or vice versa), `runBatch` throws.
  Catches caller bugs where a frame previously ran a race batch and
  was then re-entered with a different mode.

## `onBranchSettled` and `decisionCollector`

`hooks.onBranchSettled(key, index)` fires the moment a branch's body settles,
and at once for a cached branch. `onBranchEnd` fires at the join, which is
too late for anyone who has to act while siblings are still running: the
decision-call collector needs to know when a block is idle, and a branch
waiting on the collector never reaches the join.

`opts.decisionCollector` is that collector. Each branch's frame carries it as
`decisions: { collector, armKey }`. A batch that passes none forwards the
outer frame's scope, so a tool-dispatch batch inside a fork arm keeps its
tools registered under the arm. `Runner.runForkAll` is the one caller that
passes it; see `docs/dev/llm/decision-models.md`.

## `recordBranchOutcomes`

Default `true`: `runBatch` records the per-branch outcome via
`setResultOnBranch` (success) or `setInterruptOnBranch` (interrupt).
This is what fork / race / hook need.

`false`: the caller's `invoke` is responsible for managing branch
state itself (via `stack.setResultOnBranch` / `setInterruptOnBranch`
inside the body). `runBatch` still stamps the shared checkpoint and
overwrites `intr.checkpoint`/`checkpointId`, but does NOT touch
BranchState fields. `runPrompt`'s tool loop sets this because the
body manages the real tool result on the branch (see
`docs/dev/runtime/concurrent-interrupts.md` for the longer rationale).

When this flag is false, `runBatch` also disables the
cached-branch short-circuit — `branch.result` being set no longer
means "the body is fully done." Idempotency is the caller's
responsibility.

## `shareGlobals` / `shareThreads` (per-branch state isolation)

Two independent dials, both default `false` (isolated):

- **`shareGlobals: false` (default)**: each child runs inside its own
  ALS frame seeded with a clone of the parent's `GlobalStore`
  (`GlobalStore.clone`). Writes inside a branch stay branch-local.
- **`shareGlobals: true`**: the branch's ALS frame pointer-shares
  the parent's `GlobalStore`. Writes accumulate; siblings see them;
  the parent observes them after join. User syntax `fork(items,
  shared: true)` / `parallel(shared: true)` / `race(items, shared:
  true)` opts into this.
- **`shareThreads: false` (default)**: the branch gets a
  `ThreadStore.forkBranchView` — the registry is aliased so threads
  created in the branch are visible to siblings and the parent, but
  the `activeStack` is branch-local and seeded with a fresh subthread
  of the parent's active thread.
- **`shareThreads: true`**: the branch's ALS frame pointer-shares
  the parent's `ThreadStore` (and its `activeStack`). Reserved for
  `runPrompt`'s tool-dispatch loop, where parallel tool calls in one
  LLM round must all write into the same active thread. User
  `shared: true` does NOT set this — concurrent push/pop on a shared
  activeStack would corrupt the conversation.

`fork` / `parallel` / `race` use defaults for both (fully isolated)
or `shareGlobals: true` only when the user writes `shared: true`.
`runPrompt`'s tool dispatch sets both `shareGlobals: true` and
`shareThreads: true`.

Per-branch state survives interrupt resume via
`BranchState.globals` and `BranchState.activeStack`. An isolated
branch keeps its `GlobalStore` in `BranchState.globals` while it
runs, and every checkpoint writes the branch's globals from it. So a
checkpoint built while the branch runs (a rolling checkpoint of a
step inside it, or a sibling's interrupt) carries its current
globals, and an object its globals and its frames both hold is
stored as one object. A branch that returns clears the field,
because successful returns are discarded at join. `activeStack` is
captured when the body settles as `Interrupt[]`
(`hasInterrupts(value)`). After a restore the globals are in
`BranchState.globalsJSON`, and re-entry uses `GlobalStore.fromJSON`
and `ThreadStore.restoreBranchView`.

Implementation lives in `runInBranchAlsFrame` (top of `runBatch.ts`):
it picks the seed values per dial, installs the frame with
`agencyStore.run`, and (when the corresponding dial is isolated)
captures-on-Interrupt to write back to `BranchState`. Errors skip
the capture (error branches are torn down, not resumed).

## What `runBatch` deliberately does NOT touch

Per commit `c72b9c1574` (which removed the buggy `isForked` approach
that broke nested-fork composition):

- The leaf `interruptReturn` template still stamps a per-leaf
  checkpoint. `runBatch` reads it off each surfaced `Interrupt` and
  writes it to `BranchState.checkpoint` — the leaf checkpoint is the
  vehicle that carries the pre-pop branch stack into
  `State.toJSON`'s branches walk.
- Per-branch handler chains (`handle` blocks) — safety-critical and
  must not be skipped.
- The `__race_winner_<id>` key shape — preserved deliberately for
  in-flight checkpoint compatibility.

## The subprocess adapter

`runBatch`'s shape, one branch per child with idempotent re-entry and
shared-checkpoint batching, is also what a subprocess executor needs. That
adapter now exists: `_run` in `lib/runtime/ipc.ts` builds its
`BatchChild.invoke` around an IPC round-trip instead of a synchronous call,
surfaces the subprocess's interrupts as the return value, and reuses the
branch lifecycle and checkpoint stamping unchanged. See
[`docs/dev/runtime/subprocess-ipc.md`](./subprocess-ipc.md).
