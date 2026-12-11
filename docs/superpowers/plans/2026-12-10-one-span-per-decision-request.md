# One OTel span per decision request: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a fork or parallel block batches several decision calls into one request, the OpenTelemetry export shows that request as one `chat <model>` span, not one span per call.

**Architecture:** When the decision collector sends a request, it gives it an id and tells each call in it, through a callback the call passed in. The call's `_runPrompt` logs that id as `decisionRequest` on the line that ends it: `promptCompletion`, an `llmError`, or `promptCancelled`. The `decisionBatch` line lists it for each group. The OTel export puts the calls that share an id into one span.

**Tech Stack:** TypeScript, vitest, agency-lang's runtime, statelog and `lib/otel`.

**Spec:** none separate. The design was agreed in chat on 2026-12-10; "What it does" below is its record. Review: `/Users/adityabhargava/agency-lang/.worktrees/decision-request-span/docs/superpowers/plans/2026-12-10-one-span-per-decision-request-review.md`.

## What it does

Perry's source check asks Jev one yes/no question per knowledge base,
dataset and notebook, as 12 forked `llm()` calls. Agency already sends them
to Jev as **one** request (one `decisionBatch` group: 12 calls, 12
questions). But the log has 12 `promptStart`/`promptCompletion` pairs, so the
OTel export sends 12 `chat jev-1.14` spans, and a backend shows 12 model
calls per message.

After this change:

- **One span per request.** A backend shows one `chat jev-1.14` span for the
  source check. It starts at the first call's `promptStart` and ends at the
  last call's end. Its input and output tokens and its cost are the sums of
  the calls' shares, which is what the request used, because the collector
  split it by weight. It carries `agency.decision.calls`: the number of
  calls in the request (12).
- **Content.** With content on, its `gen_ai.input.messages` are the shared
  state once, then one user message per question, in call order. Its
  `gen_ai.output.messages` are each answered call's answer, in the same
  order.
- **A failed request is one span too.** A request Jev refused, or one the
  5-second timeout ended, is one span with status ERROR, not 12 error spans.
- **A partly failed request is one span.** One call's answer may not fit its
  type, or its own signal may abort mid-request. The span is then ERROR,
  `agency.decision.calls` still counts every call that was sent, and the
  tokens and cost are the answered calls' shares.
- **Nothing else changes.** A decision call outside a block, a block that
  sends each call alone, and every text call export exactly as before, with
  the same span ids.
- **Old turns.** Turns logged before this change have no id, so they still
  export one span per call.
- **The log keeps one line per call.** Each `llm()` is a call in the program,
  with its own thread, answer and share of the cost.

Chat Logs and Perry's Stats read the same log and still count one call per
source. That's a follow-up (a Linear ticket), using the same field.

The brain router's Jev call is a separate request after `turnStart`, so a
message with both shows two Jev spans. That is correct.

## Global Constraints

- One field name, `decisionRequest`, top level, on all three lines that can end a decision call (`promptCompletion`, `error` with `errorType: "llmError"`, `promptCancelled`). It is left out when the call was sent alone: never null.
- The id never reaches the reply message: `DecideResult`, `rawData` and checkpoints are unchanged.
- A span id stays a hash (`otlpSpanId`), so sending a turn twice cannot make two spans. The merged span's key is `request:<id>`.
- A request with one call exports as a plain call span, with the span id it has today.
- Nothing in Perry changes until Task 3, which waits for an agency-lang release.

## Review Focus

1. **Two rounds in one block.** An arm that asks a second decision call after its first answer goes in a new request: a new id, and a second span. Tests in Tasks 1 and 2.
2. **Two groups in one round.** Calls with different models or states in one round are two requests: two ids, two spans. Tests in Tasks 1 and 2.
3. **A failed or timed-out request.** Its calls end in `llmError` with the id, and export as one ERROR span. Tests in Tasks 1 and 2.
4. **A partly failed request.** Two answered calls and one `llmError` sharing an id are one ERROR span, with `agency.decision.calls` 3 and tokens from the two. Test in Task 2.
5. **A retry.** A call that fails and is retried is sent again in a new request. The line that ends it carries the last request's id, the one it ended in. Test in Task 1.

Known limits, written in `otel-export.md`:

- **A call aborted before its request was sent** has no id, and stays its own span: it never went out.
- **A thread that holds only the prompt** has one message, which is both state and question. The input messages are then just the questions.

---

### Task 1: A decision call logs the request it went out in

**Files:**
- Modify: `packages/agency-lang/lib/runtime/decision/collector.ts` (`DecisionRequest`, `BatchGroupReport`, `fire`)
- Modify: `packages/agency-lang/lib/runtime/decision/dispatch.ts` (`dispatchDecision` takes and forwards `onSent`)
- Modify: `packages/agency-lang/lib/runtime/llmDispatch.ts` (`dispatchLLMRequest`, `dispatchWithRetry` take and forward `onDecisionSent`)
- Modify: `packages/agency-lang/lib/runtime/promptRequest.ts` (`_runPrompt` holds the id, `dispatchFailureToThrow` logs it)
- Modify: `packages/agency-lang/lib/runtime/promptEvents.ts` (`emitPromptCompletion` passes it)
- Modify: `packages/agency-lang/lib/statelogClient.ts` (`promptCompletion`, `error`, `promptCancelled` take `decisionRequest?: string`)
- Modify: `packages/agency-lang/lib/statelog/wireAccessors.ts` (new `decisionRequestOf`)
- Modify: `packages/agency-lang/docs/dev/hosting/statelog.md`, `packages/agency-lang/docs/dev/llm/decision-models.md`
- Test: `packages/agency-lang/lib/runtime/decision/collector.test.ts`, `packages/agency-lang/lib/runtime/decision/dispatch.test.ts`, new `packages/agency-lang/lib/runtime/prompt.decisionRequest.test.ts`, `packages/agency-lang/lib/statelog/wireAccessors.test.ts`

**Interfaces:**
- Produces:
  - `DecisionRequest.onSent?: (requestId: string) => void`. The collector calls it once for each call in a request, when the request is sent.
  - `BatchGroupReport.requestId: string`. `runner.ts` logs `report.groups` as they are, so the `decisionBatch` line carries it with no change there.
  - `dispatchDecision(run, config, plan?, onSent?: (requestId: string) => void)`.
  - `dispatchLLMRequest({ …, onDecisionSent?: (requestId: string) => void })` and `dispatchWithRetry({ …, onDecisionSent?: (requestId: string) => void })`.
  - `decisionRequest?: string` on the event data of `promptCompletion`, `error` and `promptCancelled`.
  - `export function decisionRequestOf(ev: EventEnvelope): string | undefined` in `wireAccessors.ts`: `ev.data.decisionRequest` when it is a non-empty string, else undefined.

- [ ] **Step 1: Write the failing tests**

`collector.test.ts`, in `describe("DecisionCollector")`:

```ts
it("tells the calls of one request one id, and each request its own", async () => {
  const reports: DecisionBatchReport[] = [];
  const collector = new DecisionCollector(["a", "b", "c"], sender([]), {
    ...hooks(),
    runRound: async (report, work) => {
      reports.push(report);
      await work();
    },
  });
  const ids: Record<string, string> = {};
  const sent = (arm: string) => (id: string) => { ids[arm] = id; };
  await Promise.all([
    collector.submit("a", request({ onSent: sent("a") })),
    collector.submit("b", request({ onSent: sent("b") })),
    collector.submit("c", request({ config: { model: "jev-other", provider: "typesafe" }, onSent: sent("c") })),
  ]);
  expect(ids.a).toBe(ids.b);
  expect(ids.c).not.toBe(ids.a);
  expect(reports[0].groups.map((group) => group.requestId).sort()).toEqual([ids.a, ids.c].sort());
});

it("gives a later round's request a new id", async () => {
  // one arm: submit with onSent → id1; submit again → id2; expect(id2).not.toBe(id1)
});

it("never tells a call aborted before its request was sent", async () => {
  // the "drops an aborted call" setup: the aborted call's onSent is never called
});
```

`dispatch.test.ts`, in `describe("dispatchDecision inside a block")`:
- In "submits to the run's collector…", pass `onSent` as the fourth argument and expect it to have been called once with a non-empty string.
- In "sends directly when the run has no collector", expect `onSent` not to have been called.
- Add: `rawData` of the completion has no `requestId` key.

New `prompt.decisionRequest.test.ts`. Use `runPrompt` in `runInTestContext`, built as `prompt.decisionRouting.test.ts` builds it. Set `run.decisions` to a `DecisionCollector` with one arm, and spy on `ctx.statelogClient.promptCompletion` and `ctx.statelogClient.error`.

```ts
it("logs the request on the completion of a batched call", async () => {
  // sender answers; expect(promptCompletion spy arg.decisionRequest).toBe(the report's group requestId)
});
it("logs the request on the llmError of a batched call whose request failed", async () => {
  // sender returns failure("Jev is down"); runPrompt rejects;
  // expect(error spy arg).toMatchObject({ errorType: "llmError", decisionRequest: reportedId })
});
it("logs the last request's id when a failed call is retried", async () => {
  // retries: 1; sender fails once, then answers; promptCompletion.decisionRequest equals the second report's id
});
it("logs no request for a call sent alone", async () => {
  // no run.decisions; expect("decisionRequest" in promptCompletion arg).toBe(false)
});
```

`wireAccessors.test.ts`, in `describe("usageKindOf / decisionOf")`:

```ts
it("reads the request a decision call went out in, and nothing from an older line", () => {
  expect(decisionRequestOf(ev({ type: "promptCompletion", decisionRequest: "r1" }))).toBe("r1");
  expect(decisionRequestOf(ev({ type: "error", errorType: "llmError", decisionRequest: "r1" }))).toBe("r1");
  expect(decisionRequestOf(ev({ type: "promptCompletion" }))).toBeUndefined();
});
```

- [ ] **Step 2: Run the tests and check that they fail**

Run: `cd packages/agency-lang && pnpm vitest run lib/runtime/decision lib/runtime/prompt.decisionRequest.test.ts lib/statelog/wireAccessors.test.ts`
Expected: the new tests FAIL. `onSent` is never called, `decisionRequest` is absent, and `decisionRequestOf` is not exported.

- [ ] **Step 3: Implement**

- `collector.ts`:
  - In `fire`, give each group `nanoid(12)`, the same generator the runner's `forkId` uses.
  - Put the id in that group's `BatchGroupReport`.
  - Call each firing call's `request.onSent?.(id)` before the round runs.
- `dispatch.ts`: pass `onSent` into `collector.submit`'s request. A direct send never calls it.
- `llmDispatch.ts`: thread `onDecisionSent` from `dispatchWithRetry` through `dispatchLLMRequest` to `dispatchDecision`.
- `promptRequest.ts`:
  - `_runPrompt` keeps `let decisionRequest: string | undefined` and passes `onDecisionSent: (id) => { decisionRequest = id; }`. A retry overwrites it with the request it was sent in.
  - On success, pass it to `emitPromptCompletion`.
  - On failure, pass it to `dispatchFailureToThrow`, which logs it on the `llmError` and on `promptCancelled`.
- `promptEvents.ts` and `statelogClient.ts`: take `decisionRequest?: string` and post it only when defined: `...(decisionRequest === undefined ? {} : { decisionRequest })`.
- `wireAccessors.ts`: `decisionRequestOf`, using the file's `nonEmptyString`.
- Docs:
  - `statelog.md`: beside the `decision` paragraph, add: "A decision call that a fork or parallel block sent with others carries `decisionRequest`, the id of that request, on the line that ends it: `promptCompletion`, an `llmError`, or `promptCancelled`. The `decisionBatch` line lists the same id for each group. Absent on a call sent alone, and on logs from before it was recorded."
  - `decision-models.md`, in "Batching inside `parallel`": each group gets an id when it is sent, and each of its calls logs that id as `decisionRequest`.

- [ ] **Step 4: Run the tests and check that they pass**

Run: the Step 2 command, and `pnpm vitest run lib/runtime/llmDispatch.decision.test.ts lib/runtime/prompt.decisionRouting.test.ts lib/statelogClient.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/agency-lang/lib packages/agency-lang/docs/dev
git commit -m "A decision call logs the request it went out in"
```

---

### Task 2: The OTel export sends one span per decision request

**Files:**
- Modify: `packages/agency-lang/lib/otel/pairing.ts` (new `byDecisionRequest`)
- Modify: `packages/agency-lang/lib/otel/spans.ts` (new `requestSpan`; `turnSpans` uses both)
- Modify: `packages/agency-lang/lib/otel/testFixtures.ts` (new `decisionForkEvents`)
- Modify: `packages/agency-lang/docs/dev/hosting/otel-export.md` ("Pairing and parents", the mapping table, the known limits)
- Test: `packages/agency-lang/lib/otel/spans.test.ts`

**Interfaces:**
- Consumes: `decisionRequestOf(ev: EventEnvelope): string | undefined` (Task 1).
- Produces:
  - `export function byDecisionRequest(calls: readonly CallRecord[]): CallRecord[][]` in `pairing.ts`. It puts calls whose `end` has the same `decisionRequestOf` in one list, and every other call in a list of its own, in the order of each list's first call. A call with no end is always alone.
  - `function requestSpan(parts: CallRecord[], context: TurnContext, parentSpanId: string): OtlpSpan` in `spans.ts`, for a list of two or more. A list of one goes to `callSpan` as today.

- [ ] **Step 1: Add the fixture**

`decisionForkEvents(): EventEnvelope[]` in `testFixtures.ts`. One turn (`agentStart`, `agentName` "perry", `turnStart`), then, under one fork span `F1`:
- Calls `D1`, `D2` and `D3` to `"jev-1.14"`. Each has a `promptStart` at 0.2 s and a `promptCompletion` at 1.5 s, with:
  - `usageKind: "decision"` and `decisionRequest: "R1"`;
  - messages `[{ role: "user", content: "STATE-TEXT" }, { role: "user", content: "QUESTION-<n>-TEXT" }]`;
  - completion output `ANSWER-<n>-TEXT`, and `usage(10, 1)` each;
  - `decision` in the real shape: `state` is the array of state messages.
- Call `D4` in a second round, from 2 s to 3 s, with `decisionRequest: "R2"`.
- `exitNode`.

Add the state, question and answer strings to `CONTENT_STRINGS`.

Variants come from small helpers in the test file over this fixture:
- the `decisionRequest` fields removed;
- `D3`'s completion swapped for `error`/`llmError` with `decisionRequest: "R1"`;
- all three of R1's ends swapped for `llmError`s.

- [ ] **Step 2: Write the failing tests**

In `spans.test.ts`, add `describe("a batched decision request")`:

```ts
it("sends the calls of one request as one chat span, with summed tokens and cost", async () => {
  const chats = named(spansOf(otlpSegments(await traceOf(decisionForkEvents()), full)[0]), "chat ");
  expect(chats).toHaveLength(2); // R1 (three calls) and R2 (one call)
  const [request] = chats;
  expect(request.name).toBe("chat jev-1.14");
  expect(attribute(request, "agency.decision.calls")).toBe("3");
  expect(attribute(request, "gen_ai.usage.input_tokens")).toBe("30");
  expect(attribute(request, "gen_ai.usage.output_tokens")).toBe("3");
  expect(attribute(request, "agency.cost_usd")).toBeCloseTo(33 / 1_000_000);
  expect(request.startTimeUnixNano).toBe(String(BigInt(T0 + 200) * 1_000_000n));
  expect(request.endTimeUnixNano).toBe(String(BigInt(T0 + 1500) * 1_000_000n));
});
it("sends the shared state once, then each question, and each answer in order", ...);
it("gives a request's span the same id on every translation", ...);
it("sends a request of one call as the call's own span", ...);          // R2: no agency.decision.calls; same spanId as with its id removed
it("sends one span per call for decision calls logged without a request", ...); // four chat spans
it("sends a failed request as one error span", ...);                   // all R1 ends llmError: one span, status.code 2, calls 3
it("sends a partly failed request as one error span with the answered calls' tokens", ...); // D3 llmError: one span, status.code 2, calls 3, input_tokens "20"
it("sends no state, question or answer text when content is none", ...);
```

- [ ] **Step 3: Run the tests and check that they fail**

Run: `cd packages/agency-lang && pnpm vitest run lib/otel/spans.test.ts`
Expected: the new tests FAIL (four chat spans, not two). The existing tests PASS.

- [ ] **Step 4: Implement**

- `byDecisionRequest` in `pairing.ts`, as in Interfaces.
- `requestSpan` in `spans.ts`:
  - `spanId`: `otlpSpanId(context.statelogTraceId, \`request:${id}\`)`.
  - `name`: `chat <model>`, from the first part.
  - `parentSpanId`: from the first part's span.
  - Times: the earliest `startOf`, and the latest end.
  - Attributes from the first answered part, as `callSpan` sets them: provider, request and response model, finish reason. Tokens and `agency.cost_usd` are summed over the answered parts. `agency.decision.calls` is the number of parts, set with `int`. `agency.thread_id` is left out, since each part has its own.
  - Status and events: the failed parts' `notesOf`, so any `llmError` makes the span ERROR, with one `exception` event per failed part. `agency.cancelled` is set only when every part was cancelled.
  - Content, from the answered parts: `gen_ai.system_instructions` from the first. `gen_ai.input.messages` is the first part's `inputOf` messages without its last, then each part's last input message. `gen_ai.output.messages` is each part's `outputOf`, joined.

  Pull out of `callSpan` what both builders share; don't copy it.
- `turnSpans`: map `byDecisionRequest(paired.calls)`. A list of one goes to `callSpan`, a longer one to `requestSpan`.
- `otel-export.md`:
  - Under "Pairing and parents", add a bullet: calls whose ends carry the same `decisionRequest` went to the model as one request, and are one span, answered or failed.
  - In the mapping table, add a row: "a decision request of several calls | one `chat <model>`: summed tokens and cost of the answered calls, `agency.decision.calls`; ERROR if any call failed; with content, the state once, each question and each answer".
  - Add the two known limits from Review Focus.

- [ ] **Step 5: Run the tests and check that they pass**

Run: `cd packages/agency-lang && pnpm vitest run lib/otel`
Expected: PASS, the existing segment, send and export tests included.

- [ ] **Step 6: Check the whole change, then commit and open the PR**

Run: `cd packages/agency-lang && pnpm run typecheck && pnpm run lint:structure && pnpm run fmt:ts:check`
Expected: no errors. If `fmt:ts:check` fails on the files you changed, run `pnpm prettier --write` on those files only.

Real-log check, with no network: run `pnpm run build`, then `node ./dist/scripts/agency.js logs export ~/.agency-agent/perry-log.jsonl --dry-run`. Today's log was written before the change, so it still shows 12 spans a source check. That is the "before".

```bash
git add packages/agency-lang/lib/otel packages/agency-lang/docs/dev/hosting/otel-export.md docs/superpowers/plans/2026-12-10-one-span-per-decision-request*.md
git commit -m "OTel export: one span per decision request"
```

Push and open the agency-lang PR. File a Linear ticket: Chat Logs and Perry's Stats count one call per source check, and should read `decisionRequest`. The release is the user's.

---

### Task 3: Perry picks it up (a separate Perry PR, after the agency-lang release)

**Files:**
- Modify: `/Users/adityabhargava/perry/package.json`, `pnpm-lock.yaml` (the `agency-lang` version)
- Modify: `/Users/adityabhargava/perry/docs/dev/trace-export.md` (Decisions)
- Modify: `/Users/adityabhargava/perry/docs/dev/source-check.md` ("The questions")

**Interfaces:**
- Consumes: the released `agency-lang` with Tasks 1–2. Perry calls `otlpSegments` as before, so no code changes.

- [ ] **Step 1:** In a Perry worktree (`/Users/adityabhargava/perry/.worktrees/decision-request-span`), bump `agency-lang` to the release and run `pnpm install`.
- [ ] **Step 2:** Docs:
  - `trace-export.md`: one bullet. Decision calls that Agency sent as one request, such as the source check's, export as one span, failed or not.
  - `source-check.md`'s "They go in one request" bullet: add that the run log still has one `promptCompletion` per source, which Chat Logs and Stats count, while the trace export shows one span.
- [ ] **Step 3:** Run `pnpm vitest run src/agent/sourceCheck.program.test.ts src/engine/traceExport` once. Expected: PASS.
- [ ] **Step 4:** Commit, push, and open the Perry PR.
- [ ] **Step 5: Hand check (the user's):** with trace export on, send one message in a chat with knowledge bases. The backend shows one `chat jev-1.14` span for the source check, with `agency.decision.calls` equal to the number of sources.
