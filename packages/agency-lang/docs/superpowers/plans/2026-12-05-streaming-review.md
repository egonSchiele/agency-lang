# Review of the streaming plan

Plan: `/Users/adityabhargava/agency-lang/packages/agency-lang/docs/superpowers/plans/2026-12-05-streaming.md`

## Verdict

The plan is the right size and the four changes are the right ones. I checked each claim it makes about the code. Two claims are wrong and would break the Perry work the plan is for. One part of the code the plan edits has a bug that the new `stream` default makes much easier to hit. The rest are small.

I did not reopen the decision to remove the lock and let chunks interleave. The plan says that was agreed.

## Must fix before building

### 1. `threadId` is not the id `currentThreadId()` returns

The plan says `threadId` is `args.run.threads.activeId() ?? null`, "the same id `currentThreadId()` gives Agency code on that thread". These are two different strings.

- `activeId()` returns the raw id, for example `"0"`.
- `currentThreadId()` returns the slug form. It calls `agency.threads.current()`, which wraps the raw id with `toSlug` (`lib/runtime/agency.ts:180`, `lib/runtime/agency.ts:247`). The same thread comes back as `"t0"`.

The "Later" section has Perry remember the conversation thread with `currentThreadId()` and keep only the chunks whose `threadId` matches. With the plan as written, `"t0"` is compared with `"0"`, nothing matches, and Perry shows no text.

The other callbacks that carry a `threadId` (`lib/runtime/promptRequest.ts:102`, `lib/runtime/promptEvents.ts:86`) send the raw id, so there is a convention on each side. The plan needs to pick one and say so:

- Send the slug in `onStream`, because the listener is user code and the slug is the only form Agency code can get. This makes `onStream` differ from the other callbacks.
- Or send the raw id like the other callbacks, and document that it is `currentThreadId()` without the leading `t`. This leaves every listener to do the conversion.

I recommend the slug. Whichever you choose, change the test `each chunk carries the call's id and thread` so that it compares the chunk's `threadId` with what `_currentThreadId()` returns for that thread. As written, the test compares it with "the run's active thread id", which passes with either form and would not catch this.

### 2. Two streams on one run throw `RunInUseError` once the lock is gone

Each chunk is delivered through `invokeCallbacks`, which calls `fireWithGuard`. That function starts with `assertUsable(run, "fire a callback")` (`lib/runtime/hooks.ts:228`), and `assertUsable` throws `RunInUseError` when the run is already waiting on something (`lib/runtime/asyncContext.ts:194`). While a callback is running, `withChildRun` counts the run as waiting. `fireWithGuard` rethrows `RunInUseError` on purpose, so the stream fails.

Today the lock hides this. The second stream sits in the 0.1-second polling loop and never fires a callback while the first is delivering. After the plan, two streams that share one `Run` value will fire callbacks at overlapping times, and the second one throws.

The plan needs two things:

- Say that the test `two streams deliver at once` gives each stream its own run, sharing one context. If the test passes the same `run` to both calls, it will fail with `RunInUseError`, and the tempting fix is to loosen `assertUsable`, which would be wrong.
- Add a step to Task 1 that confirms every way a program can have two `llm()` calls in flight gives each call its own run: fork branches, `parallel` blocks, `async` calls, and tool branches inside one `llm()` call. `runBatch.ts` hands each branch a `branchRun`, so I expect this to hold. The plan should confirm it and name what it found, because the lock was the only thing that made the question not matter.

A test at the Agency level would cover this better than the unit test does: two branches of a `parallel` block, each streaming, with one `callback("onStream")` registered above both. `tests/agency-js/streaming-scoped-onstream/` is the existing fixture to copy from. Note that the deterministic client's `textStream` yields only a `done` chunk (`lib/runtime/deterministicClient.ts:361`), so this test needs a client that yields text chunks.

### 3. A stream with no listener returns a broken result when the provider sends an error

Task 1 edits the no-listener branch of `handleStreamingResponse` to delete the `console.log`. That branch has a bug the plan should fix in the same edit (`lib/runtime/streaming.ts:50-72`):

- On an `error` chunk it prints to stderr and keeps going.
- If no `done` chunk follows, it returns `{ success: true, value: { completion: undefined, toolCalls } }`.

The caller then reads fields off an undefined completion. The listener branch handles the same case correctly and returns a failure that carries the provider's error (`lib/runtime/streaming.ts:118-129`).

Today this branch is rare, because a program that sets `stream: true` on a call nearly always has a listener. Task 2 changes that. With `setLlmOptions({ stream: true })`, every call on the branch streams, including calls in code paths where no listener is registered. `perry -p` with the default on and no listener is one such case, and it is the case the plan names as its reason for deleting the `console.log`.

Suggested change to Task 1: make the no-listener branch return the same failure as the listener branch, and add a test `a stream with no listener fails with the provider's error`.

## Should fix

### 4. The plan does not say how `callId` is made

"Unique within the process" could be read as a module-level counter, which this codebase does not allow. The runtime already uses `nanoid` for ids of this kind (`lib/runtime/interrupts.ts`, `lib/runtime/lock.ts`). Name it in the plan.

### 5. The typed-call test cannot fail with a stub client

`a typed call streams and still parses` drives `runPrompt` with a stub. The stub's `textStream` returns whatever the test gives it, so the test only shows that Agency parses a finished result, which is the same code path as a call that did not stream. The risk the plan's own note describes is in the provider: whether smoltalk returns well-formed structured output when `stream` is true. A stub cannot show that.

Keep the unit test for the routing (`textStream` was called). For the parsing, add one Agency test with a real model: a typed `llm()` call after `setLlmOptions({ stream: true })`. `tests/agency/streaming/noCallback.agency` already makes a real streaming call, so one more is in keeping. If a per-call typed `stream: true` is already known to work with the default provider, say so in the plan and drop the test instead.

### 6. The two documentation edits and the changelog

The plan edits `docs/site/guide/callbacks.md`, `docs/site/guide/streaming.md`, and the changelog. Your standing rules for me are to leave `docs/site/**` and `CHANGELOG.md` alone in a feature PR unless you ask. If you asked for these in the chat where the design was agreed, add one line to the plan saying so. Otherwise the person building it will stop to ask.

The plan has no developer note. `docs/dev/runtime/callback-hooks.md` is the place for one short section: what `callId` and `threadId` are, that a retry and each tool round get a new `callId`, and that concurrent streams interleave.

## Small things

- **The line numbers are right.** `onStreamLock` is at lines 121, 463, 665, and 1045 of `lib/runtime/state/context.ts`, and nowhere else in `lib/` outside `streaming.ts`. Log fixtures under `lib/logsViewer/` and `tests/agency-js/cli-policy-handler/` contain `"onStreamLock":false` as recorded data. They can stay.
- **The Task 2 claim holds.** `stream` in `stack.other.llmDefaults` stays in `stackSmolDefaults` (`lib/runtime/prompt.ts:364-371`), `mergeLlmConfig` spreads it under the per-call options, and `_runPrompt` reads it from the merged config (`lib/runtime/promptRequest.ts:197`). `_setLlmOptions` already deletes a key set to `null`. So the runtime tests should pass before any code changes, as the plan expects. Decision-model calls ignore `stream`, and memory extraction passes `stream: false` itself.
- **`lib/typeChecker/builtins.ts` needs no change.** `stream` is already in the per-call option list there. Only the `LlmDefaults` type in `stdlib/llm.agency` needs the field, and its doc comment should gain a sentence about `stream`, since that comment generates the stdlib reference page.
- **The old idea file.** `docs/superpowers/ideas/2026-07-03-concurrent-streaming-serializes-on-global-lock.md` describes this lock and proposes a different fix. Delete it in this PR, or it will read as open work.
- **Task 2 Step 5** says to open the PR "with this plan in it". The plan file is currently in the main checkout. It needs to move into the task's worktree before the first commit.
- **"A second call standing in for the retry"** (Review Focus 1) is fine. A retry calls `dispatchLLMRequest` again (`lib/runtime/llmDispatch.ts`), which calls `handleStreamingResponse` again, so a new id per call covers it.
