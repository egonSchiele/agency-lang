# Streaming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A program that streams can tell which `llm()` call each chunk came from, parallel streams don't wait for each other, a stream with no listener neither prints nor returns a broken result, and `stream` can be set as a default with `setLlmOptions`.

**Architecture:** Small changes to the runtime's streaming path and `std::llm`:
- Each `onStream` chunk gets the id of the call it came from and the id of its thread.
- The lock that makes streams take turns goes.
- With no listener, a stream no longer prints, and it fails the way it does with one.
- `LlmDefaults` gains `stream`, so a program built on `std::agents` can turn streaming on for calls it doesn't write itself.

**Tech Stack:** agency-lang runtime and stdlib (TypeScript, Agency).

**Spec:** No separate spec. The design was agreed in chat on 2026-12-05, while planning streaming for Perry. Reviewed in `/Users/adityabhargava/agency-lang/packages/agency-lang/docs/superpowers/plans/2026-12-05-streaming-review.md`.

## Why

Perry, and any program with subagents, can't use streaming today:
- **A chunk doesn't say where it came from.** With subagents, titles and checks all calling models, a listener can't tell the main reply's text from anyone else's.
- **`onStreamLock` makes streams take turns.** A second streaming call waits, up to 60 s, until the first finishes delivering. Parallel subagents would run one after another.
- **A stream with no listener prints** "No onStream callback provided…" to stdout. That corrupts the output of a program whose stdout is its answer, such as `perry -p`. If the provider sends an error, the same path returns success with no completion.
- **`stream` can only be set per call.** The main agent's call is inside `std::agents/agency`, so a program using it has no way to turn streaming on.

## Global Constraints

- `onStream`'s new fields are additions: code that reads the chunks today keeps working.
- `threadId` in `onStream` is the **slug** (`"t0"`), the form `currentThreadId()` returns. A listener is user code, and the slug is the only form Agency code can get. `onLLMCallStart` and the other callbacks keep sending the raw id. The dev note says so.
- `callId` is made with `nanoid`, as `lib/runtime/interrupts.ts` and `lib/runtime/lock.ts` make theirs. No module-level counter.
- No edits to `docs/site/**` or `CHANGELOG.md`. The change in behavior (two streams at once now interleave their chunks) goes in the PR description. The stdlib reference comes from the doc comment in `stdlib/llm.agency`, which does change.
- No change to smoltalk. Tool calls still arrive together at the end of a reply.
- The work goes in a worktree. Move this plan and its review into it before the first commit.

## Review Focus

1. **A retried stream.** `streamInterrupted` retries the call, and the retry calls `handleStreamingResponse` again, so it gets a new `callId`. A listener can throw away the first attempt's text. (Task 1: `each chunk carries the call's id and thread`, with a second call standing in for the retry.)
2. **Two streams at once.** Each `llm()` in flight must have its own `Run`. If two calls share one, the second callback throws `RunInUseError` once the lock is gone. The lock was the only thing hiding this. (Task 1: Step 3's audit, and the test `two parallel branches stream at once`.)
3. **The thread id's form.** `threadId` must equal what `currentThreadId()` returns on that thread, including inside a tool branch. (Task 1: the thread tests compare against `_currentThreadId()`.)
4. **A provider error with no listener.** It must come back as a failure carrying the provider's error, not as success with no completion. This path becomes common once `stream` is a default. (Task 1: `a stream with no listener fails with the provider's error`.)
5. **A typed call with streaming on as the default.** With a real model, its result must parse. (Task 2: `tests/agency/streaming/typedDefault.agency`.)

---

### Task 1: Chunks say where they came from, parallel streams run at once, the no-listener path is fixed

**Files:**
- Modify: `lib/runtime/hooks.ts` (`CallbackMap["onStream"]`)
- Modify: `lib/runtime/streaming.ts` (`handleStreamingResponse`: both branches)
- Modify: `lib/runtime/agency.ts` (export the slug helper at L180 under a clear name, such as `threadSlug`, for `streaming.ts` to use)
- Modify: `lib/runtime/state/context.ts` (remove `onStreamLock`: the field at L121, the resets at L463 and L665, and the copy at L1045. Recorded log fixtures under `lib/logsViewer/` and `tests/agency-js/cli-policy-handler/` that contain `"onStreamLock":false` stay as they are.)
- Modify: `docs/dev/runtime/callback-hooks.md` (one short section: what `callId` and `threadId` are; that `threadId` is the slug, unlike the other callbacks; that a retry and each tool round get a new `callId`; that streams running at once interleave)
- Delete: `docs/superpowers/ideas/2026-07-03-concurrent-streaming-serializes-on-global-lock.md` (this PR settles it differently)
- Test: `lib/runtime/streaming.test.ts` (new), `tests/agency-js/streaming-parallel-onstream/` (new, copied from `tests/agency-js/streaming-scoped-onstream/`)

**Interfaces:**
- Produces:
  ```ts
  type StreamSource = { callId: string; threadId: string | null };
  onStream: StreamSource & (
    | { type: "text"; text: string }
    | { type: "tool_call"; toolCall: ToolCallJSON }
    | { type: "done"; result: PromptResult }
    | { type: "error"; error: any }
  );
  ```
  `callId` is a new `nanoid()` for each `handleStreamingResponse` call. `threadId` is the slug of `args.run.threads.activeId()`, or `null` when there is none.

- [ ] **Step 1: Write the failing tests.**

  In `streaming.test.ts`:
  - `each chunk carries the call's id and thread`: two calls one after the other. Every chunk of a call has the same `callId`, and the two calls' ids differ. `threadId` equals `_currentThreadId()` read on that thread: the slug, such as `"t0"`.
  - `a chunk from a tool branch carries the branch's thread`: a streaming call inside a branch whose active thread differs from the parent's. Its chunks' `threadId` equals `_currentThreadId()` read in the branch.
  - `nothing is printed when no one listens`: with a spy on `console.log`, a stream with no listener prints nothing, and still returns its completion and tool calls.
  - `a stream with no listener fails with the provider's error`: no listener, and a stream that yields `{ type: "error", error: "boom" }` and no `done`. The result is `{ success: false }` and its error contains `"boom"`, the same as the listener branch returns.

  In `tests/agency-js/streaming-parallel-onstream/`:
  - `agent.agency`: one `callback("onStream")`, registered above a `parallel` block with two branches. Each branch makes a streaming `llm()` call. The callback records each chunk's `callId` and `type`.
  - `test.js`: a custom client, as in `streaming-scoped-onstream/test.js`, because the deterministic client's `textStream` yields only `done`. Each stream yields one text chunk, then waits on a shared promise that resolves once **both** first chunks have been delivered, then yields `done`. With the lock, the second stream can't deliver its first chunk until the first stream finishes, so the test times out.
  - `fixture.json`: two distinct `callId`s, each with `text` then `done`, and no error.
- [ ] **Step 2: Run them.** `pnpm vitest run lib/runtime/streaming.test.ts`, and the agency-js fixture the way the other `tests/agency-js` fixtures run. Expected: FAIL.
- [ ] **Step 3: Check that every in-flight `llm()` has its own `Run`.** Read how each of these gives its calls a run, and list what you find in the PR description, one line each with the file and function:
  - fork branches
  - `parallel` blocks
  - `async` calls
  - the tool branches inside one `llm()` call (`runBatch.ts`'s `branchRun`)

  If any shares one `Run` between two calls that can stream at once, stop and report it. Don't loosen `assertUsable`.
- [ ] **Step 4: Implement.**
  - Add the two fields to every chunk sent to `onStream`.
  - Delete the lock loop.
  - In the no-listener branch, delete the `console.log`, and on an `error` chunk with no `done`, return the same failure the listener branch returns (`streaming.ts` L118–129). The `run.log.debug` line stays. The `console.error` on an error chunk becomes a `run.log` call, so nothing in this path writes to the console.
- [ ] **Step 5: Run the new tests, `lib/runtime/callbackForwarding.test.ts`, and `tests/agency-js/streaming-scoped-onstream/`.** Expected: PASS. Fix any test or doc that names `onStreamLock`.
- [ ] **Step 6: Commit.**

---

### Task 2: `setLlmOptions({ stream: true })`

**Files:**
- Modify: `lib/stdlib/llm.ts` (`LlmDefaults`: add `stream?: boolean` with a one-line doc)
- Modify: `stdlib/llm.agency` (`LlmDefaults`: add `stream?: boolean`. Its doc comment, which generates the stdlib reference page, gains one sentence: `stream` turns streaming on for every later call, and `onStream` receives the chunks.)
- Test: `lib/runtime/prompt.streamDefault.test.ts` (new, with `promptTestHelpers.ts`), `tests/agency/streaming/typedDefault.agency` (new, shaped like `noCallback.agency`)

`lib/typeChecker/builtins.ts` needs no change: `stream` is already a per-call option there.

**Interfaces:**
- Produces: `setLlmOptions({ stream: true })` makes every later `llm()` on that branch stream, typed calls included. A per-call `stream` option wins. `setLlmOptions({ stream: null })` removes the default. Decision-model calls ignore `stream`, as today.

- [ ] **Step 1: Write the tests.**

  `prompt.streamDefault.test.ts` checks which path a call takes:
  - `a stream default streams a text call`: after `_setLlmOptions({ stream: true })`, a call goes through `textStream`, not `text`.
  - `a stream default streams a typed call`: the same, with a `responseFormat`.
  - `a per-call stream option wins`: with the default on, `stream: false` on the call goes through `text`.
  - `a null stream removes the default`: `_setLlmOptions({ stream: true })`, then `_setLlmOptions({ stream: null })`. A call goes through `text`.

  In the typechecker tests:
  - `setLlmOptions({ stream: true })` checks without errors.

  `tests/agency/streaming/typedDefault.agency`, with a real model:
  - `setLlmOptions({ stream: true })`, then a typed `llm()` call, such as a `boolean` answer to a yes-or-no question. The value parses.
  - This is where a provider that returns broken structured output while streaming would show. If it fails, the bug is in typed streaming, which a per-call `stream: true` hits today. Fix it there, and don't add a rule that skips the default.
- [ ] **Step 2: Run them.** `pnpm vitest run lib/runtime/prompt.streamDefault.test.ts lib/typeChecker`. Expected: the typechecker test FAILS until the `.agency` type has the field. The runtime tests should already pass: the default flows through `stackSmolDefaults` (`prompt.ts` L364–371) into the merged config that `promptRequest.ts` L197 reads `stream` from, and `_setLlmOptions` already deletes a key set to `null`.
- [ ] **Step 3: Implement.** Add the field to the two types and the sentence to the doc comment.
- [ ] **Step 4: Run them again, and `typedDefault.agency` the way `noCallback.agency` runs.** Expected: PASS.
- [ ] **Step 5: Commit, run format and lint, push, and open the PR** with this plan and its review in it. The PR description:
  - Says that streams running at once now interleave their chunks, told apart by `callId`.
  - Lists Task 1 Step 3's findings.

  After it merges: a release, then a version bump in Perry.

---

## Later: showing Perry's reply as it's written

Not part of this plan. Once Perry wants it, this release has what it needs:
- Each turn calls `setLlmOptions({ stream: true })` and says which thread is the conversation's (`currentThreadId()`, the same slug `onStream` sends).
- Perry's `onStream` keeps only the conversation thread's text. A new `callId` starts the text over, and a tool call clears it.
- The engine sends that text as its own event, apart from the session view, at most every 100 ms, and never saves it. The final reply replaces it.
- The Mac app draws it as a growing reply.
- The test stub model must stream `tool_call` chunks, because with a listener Agency builds the tool calls from the chunks.

Widget previews and starting tools early are not planned. Tools in one reply already run at the same time, and each widget shows as soon as its tool has built it.
