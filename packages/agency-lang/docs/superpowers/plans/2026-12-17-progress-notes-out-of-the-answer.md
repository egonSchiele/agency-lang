# Keep progress notes out of the answer

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Written 2026-12-17, and updated the same day after the architecture review (`2026-12-17-progress-notes-out-of-the-answer-review.md`). Tasks 1 to 3 are built. Task 4 waits for the releases.

**Where the build differs from Task 2.** The stream path below keeps one open message and lets the finished message decide the text. A review of the code showed that this loses text when a finished message comes without it, or when a message starts before the last one ends. As built, `streamedMessages` keeps every message by its `output_index`. A message's text is what was streamed. The finished copy adds its label, and its text only when none was streamed. `withStreamedScores` was not needed.

**What the live check found.** Every note was labeled at `output_item.added`. With a JSON schema, `gpt-5.4-mini` wrote its notes as JSON too, and `commentary` has them as written.

**The stream chunk stays.** The review suggested leaving out the new `commentary` chunk, since nothing uses it yet. The owner kept it (2026-12-17): a later change would mean another full round of smoltalk and agency-lang releases. This plan adds everything live notes will need from both packages.

**Changed after the second review** (top of the review file). All three findings were checked against the SDK types and smoltalk 0.23.1, and all three hold:

- The live check must see a real note. A run with none proves nothing (Task 2, Steps 1 and 6, and Task 4).
- Token scores could be lost when a streamed message finished (Task 2, the stream path).
- A reply cut off during a note had no test (Task 2, Step 3).

Two corrections came out of checking them. smoltalk's stop reason for a cut-off reply is `length`, where this plan and the review said `max_tokens`. And both repos write their changelog in the release commit, so each pull request carries the wording for it.

**Goal:** a research answer reaches the person as plain text, with real line breaks and no progress notes stuck to its front.

**Approach:** two fixes that don't depend on each other. agency-lang's researcher stops asking for JSON. smoltalk returns OpenAI's progress notes apart from the answer. Perry then takes both new versions.

**Base:** agency-lang `f36831a4a` (0.57.5), smoltalk `82944a6` (0.23.1), Perry `dee52c63`.

## What went wrong

In trace `3mquHuG0IeZtR4tN9bD38`, the model's reply was one string:

```
I'll check Cua's homepage…I'll check the Driver docs…{"response":"**Cua gives…**\n\nInstead…"}
```

1. `stdlib/agents/researcher.agency:114` says `let answer: any = llm(...)`. The type `any` makes Agency ask for `{"response": ...}`. The type `string` asks for plain text.
2. smoltalk's `openaiResponses.ts` adds the text of every message in a response to one string. Two notes ended up in front of the JSON.
3. The string no longer parsed as JSON. The type `any` accepts any string, so Agency returned it as it was, with `\n` still escaped.

## What each fix does alone

- **agency-lang only:** the line breaks are right. The notes are still stuck to the front of the answer: `I'll check the docs.Water boils at 100 C.`
- **smoltalk only:** this reply is right, because the JSON parses again. The researcher still asks for JSON it doesn't need.

The smoltalk fix is the bigger one. The `coding`, `data`, `explorer` and `oracle` agents use the same web search, so their answers can have notes stuck to the front too. `review` and `expert` return typed data, so a note there costs a second model call.

**Order:** smoltalk first, then one agency-lang pull request with Tasks 1 and 3, then Perry. If smoltalk's live check fails, Task 1 goes out alone.

## Rules for the work

- One pull request in each repo, each from its own worktree. Never push to main, force push or amend.
- agency-lang and smoltalk: no dynamic imports, objects instead of maps, types instead of interfaces.
- Publishing smoltalk and agency-lang is the owner's step.

---

## Task 1 (agency-lang): the researcher asks for plain text

**Files**
- Change: `packages/agency-lang/stdlib/agents/researcher.agency:114-126`
- Add: `packages/agency-lang/tests/agency-js/researcher-plain-reply/` (`agent.agency`, `test.js`, `fixture.json`)
- Change: `packages/agency-lang/docs/dev/agents/research-loop.md`

**The change**

```ts
  const reply: string = llm(
    question,
    llmOptions(
      // unchanged
    ),
  )
  // `any`, so the failure checks below can return it as a failure.
  let answer: any = reply
```

Everything after it stays. Changing `let answer: any` to `let answer: string` does not work: `return answer` in the failure checks then fails to typecheck (AG2001).

The second call, `answer = llm(NO_ANSWER_FOLLOWUP, ...)`, already asks for plain text. It needs no change.

**Already tried on a scratch copy.** It typechecks, and the 6 tests in `tests/agency/agents/researcher.test.json` pass. One of them covers a failed call being passed on unchanged.

- [ ] **Step 1: Write the failing test.** `test.js` sets a client with `__setLLMClient`, as `tests/agency-js/structured-output-strict/test.js` does. The client records whether `config.responseFormat` was set. It replies in the shape it was asked for:

```js
const NOTE = "I'll check the docs.";
const ANSWER = "Water boils at 100 C.\n\nSource: https://example.com/boiling";
const output = NOTE + (config.responseFormat ? JSON.stringify({ response: ANSWER }) : ANSWER);
```

`agent.agency` calls `researcherAgent(task: ..., maxCost: $1.00, maxTime: 1m)` under a handler that rejects everything. `fixture.json` expects:

```json
{
  "askedForJson": [false],
  "answer": "I'll check the docs.Water boils at 100 C.\n\nSource: https://example.com/boiling"
}
```

The note stays in this expected answer on purpose. Separating it is smoltalk's job, and this client stands in for smoltalk.

- [ ] **Step 2: Run it and see it fail** with `askedForJson: [true]` and a `{"response":` in the answer.
  `node ./dist/scripts/agency.js test js tests/agency-js/researcher-plain-reply`
- [ ] **Step 3: Make the change, rebuild with `make`, and run it again.** It passes.
- [ ] **Step 4: Run the researcher's own tests.** All 6 pass.
  `node ./dist/scripts/agency.js test tests/agency/agents/researcher.agency`
- [ ] **Step 5: Add one rule to `research-loop.md`:** the reply is typed `string`, because `any` asks the model for JSON and accepts a broken reply.
- [ ] **Step 6: Commit.**

---

## Task 2 (smoltalk): notes come back apart from the answer

OpenAI labels each message in a response. The installed SDK (openai 7.73.0) has the field on `ResponseOutputMessage`:

```ts
phase?: 'commentary' | 'final_answer' | null;
```

**Files**
- Add: `packages/smoltalk/lib/util/responsesText.ts` and `responsesText.test.ts`
- Change: `packages/smoltalk/lib/clients/openaiResponses.ts` (`_textSync`, `_textStream`)
- Change: `packages/smoltalk/lib/clients/logprobs.ts` (export `ResponsesOutputItem`, and give it `phase`)
- Change: `packages/smoltalk/lib/types.ts` (`PromptResult`, `promptResult()`, `StreamChunk`)
- Test: `openaiResponses.commentary.test.ts` (new), `openai-responses.live.test.ts`

`SmolOpenAiSubscription` (the ChatGPT plan) extends this client and reads its stream, so it needs no code of its own.

**New types**

```ts
// PromptResult
/** Progress notes the model wrote before its answer, in order. Set only
 *  when `output` leaves them out. */
commentary?: string[];

// StreamChunk
/** Text of a progress note, as it is written. Sent when the provider has
 *  labeled the message by then; text it labels later comes as `text`. The
 *  `done` result is right either way. A reply of only notes has them in
 *  that result's `output`. */
| { type: "commentary"; text: string }
```

**The one place that decides: `responsesText.ts`**

```ts
export type ResponsesText = {
  output: string | null;
  commentary?: string[];
  logprobs?: TokenLogprob[];
};

/** Whether a message is a progress note. The only code that reads `phase`. */
export function isCommentary(item: ResponsesOutputItem): boolean;

/** What a Responses reply says: its answer, and its notes apart from it. */
export function responsesText(output: ResponsesOutputItem[]): ResponsesText;

/** A finished message, with the token scores it came without taken from
 *  the same message as it was streamed. */
export function withStreamedScores(
  finished: ResponsesOutputItem,
  streamed: ResponsesOutputItem,
): ResponsesOutputItem;
```

1. A message with the phase `"commentary"` is a note. Any other message is part of the answer, including one with no phase.
2. With any answer text, `output` is the answer messages joined as today. The notes go in `commentary`.
3. With only notes, `output` is the notes joined with a blank line, and `commentary` is not set.
4. `logprobs` holds the scores of the model's tokens in those same messages, in order. The blank line between two notes in rule 3 isn't a model token, so it has none.

It takes the response's output items, as `responsesOutputLogprobs` and `responsesReasoningText` beside it do. It uses `responsesOutputLogprobs` for rule 4 and `joinReasoningTexts` for rule 3, and writes neither again.

Rule 3 matters. When the model writes a note beside a tool call, Agency reads that note from `output` and keeps it in the conversation. Moving it would break `agency agent`'s trace and Perry's notes.

**The sync path** is one call: `responsesText(response.output)`. It stops reading `response.output_text`, which the SDK builds from the same items.

**The stream path** already collects every finished item in `outputItems`. It needs one thing more: the message being written now. `openMessage` is that message, and takes the place of the two variables there today, `content` and `logprobEntries`.

| Event | What it does |
| --- | --- |
| `output_item.added`, a message | starts `openMessage` with the item's phase |
| `output_text.delta` | adds the text, and yields a `commentary` or `text` chunk by `isCommentary(openMessage)` |
| `output_text.done` | adds the scores |
| `output_item.done`, a message | puts `withStreamedScores(item, openMessage)` in `outputItems`, and clears `openMessage` |

- **Text with no `output_item.added` before it** starts a message with no phase. The existing tests send text this way.
- **Text and scores go to the part their `content_index` names,** or to the first part when the event has none.
- **The finished message decides the text and the phase.** Its scores are used when it has them. The SDK requires scores on `output_text.done` and makes them optional on the finished message, so a message without them takes the streamed ones. No token is counted twice.

At the end, the reply is `responsesText([...outputItems, openMessage])`. A reply cut off in the middle of a message keeps the text it got, because that text is still in `openMessage`.

**A late label is not waited for.** If OpenAI labels a note only when it finishes, its text has already gone out as `text`. Holding unlabeled text back until the label comes would stop live text for every model that sends no labels. The finished result is clean in both cases.

- [ ] **Step 1: One live check, before any other code.** Add it to `openai-responses.live.test.ts`: `gpt-5.4-mini`, `hostedTools: ["web_search"]`, a `{ response: string }` schema, and a prompt that asks for one sentence before each search. Print each message's id and its `phase`, at `output_item.added` and again at `output_item.done`. This needs the owner's `OPENAI_API_KEY` and costs a few cents. What to do with the result:
  - **No separate note:** it proves nothing. Try up to three prompts, then stop and report.
  - **Labeled at `added`:** go on.
  - **Labeled only at `done`:** stop and ask the owner. The finished answers would be clean, but the `commentary` chunk would never be sent, and it is in this plan for live notes.
  - **Never labeled:** stop and report. Task 1 still fixes the line breaks.
- [ ] **Step 2: Write the failing tests as one list of cases.** Each case is a list of messages and the result it should give:

```ts
type Case = { name: string; messages: ResponsesOutputItem[]; expected: ResponsesText };
```

  - two notes, then a JSON answer: `output` is the JSON alone, and `commentary` has both notes in order
  - only notes: `output` is `"A\n\nB"`, and `commentary` is not set
  - no phase on any message: joined with nothing between, as today
  - a note, then an empty answer: `output` is the note
  - no messages: `output` is null
  - scores on a note and an answer: only the answer's come back
  - scores on two notes and no answer: both notes' come back in order, with none for the blank line

  `responsesText.test.ts` runs the list through the function. `openaiResponses.commentary.test.ts` runs the same list through the sync path, the stream path and the subscription client. One helper turns a case's messages into stream events.
- [ ] **Step 3: Write the tests only a stream can have:**
  - the chunks for two notes and an answer are `commentary`, `commentary`, `text`, `done`
  - a note, then a function call: `output` is the note, and the tool call is there
  - the phase comes only on `output_item.done`: the chunk is `text`, and `output` is still the answer alone
  - scores on `output_text.done` only: they come back on the result
  - the same scores on `output_text.done` and on the finished message: each token comes back once
  - cut off in the middle of the answer (`response.incomplete`, `max_output_tokens`, no finished message): `output` has the part of the answer that came, and the stop reason is `length`
  - cut off in the middle of a note, the same way: `output` has the partial note once, `commentary` is not set, and the stop reason is `length`
- [ ] **Step 4: Write `responsesText.ts`, the types and both paths.** In `promptResult()`, `commentary` is passed on as `rawData` is.
- [ ] **Step 5: Run the tests and the typecheck.** `pnpm --filter smoltalk exec vitest run lib/util/responsesText.test.ts lib/clients`, then `pnpm typecheck`. The existing stream tests that send only text events must pass unchanged. A sync fixture that sets `output_text` with no message item gets the item a real response has.
- [ ] **Step 6: Finish the live test.** It streams, and fails if the reply had no note. It asserts that the listener got the note as `commentary`, that the result's `commentary` has it, and that `output` alone parses as JSON. Run `pnpm --filter smoltalk test:live`.
- [ ] **Step 7: Commit, and open the pull request** with this wording for the changelog: streamed notes now come as `commentary` chunks and no longer as `text`, and a TypeScript `switch` that covers every `StreamChunk` needs a new case.

---

## Task 3 (agency-lang): take the new smoltalk, and pass notes to `onStream`

After smoltalk is published, in the same pull request as Task 1.

**Files**
- Change: `packages/agency-lang/package.json` (smoltalk version) and the lockfile
- Change: `packages/agency-lang/lib/runtime/hooks.ts` (`StreamEvent`)
- Change: `packages/agency-lang/lib/runtime/streaming.ts` (`consumeStream`)
- Test: `packages/agency-lang/lib/runtime/streaming.test.ts`
- Change: `packages/agency-lang/docs/site/guide/callbacks.md` (one line in the `onStream` list)

`consumeStream` ignores chunk types it doesn't know. Without this, a program that streams would stop getting the notes it gets today as text.

```ts
// StreamEvent
| { type: "commentary"; text: string }
```

- [ ] **Step 1: Failing test:** a stream with a `commentary` chunk calls `onStream` with `{ type: "commentary", text }`, in order with the `text` chunks.
- [ ] **Step 2: Bump smoltalk, add the type, and add a case to `consumeStream` beside `"text"`.**
- [ ] **Step 3: Build, and run `streaming.test.ts` and the researcher tests.**
- [ ] **Step 4: Add the line to `callbacks.md`,** then commit. The pull request has the wording for the changelog: a listener that prints only `text` no longer prints notes, and a TypeScript `switch` that covers every `onStream` event needs a new case.

The `commentary` field on the result needs no code here. `onLLMCallEnd` and the run log already carry the whole result.

---

## Task 4 (Perry): move to the new agency-lang

After agency-lang is published. As in #351: `package.json`, `pnpm-workspace.yaml`, `src/machines/worker/package.json` and the lockfile.

- [ ] **Step 1: Bump, install, and run the session program and researcher-route tests.**
- [ ] **Step 2: Check by hand.** Ask "explain how this works https://cua.ai" on `gpt-6.3-astra` through the ChatGPT plan. The answer has paragraphs, and no note or `{"response":` in it. In the log, that call has no `responseFormat`, and its `completion.commentary` holds at least one note. **With no note in the log, the check proves nothing:** ask again with another question that needs a web search.

This shows that the ChatGPT plan labels notes, and that they are kept out of the answer. It can't show whether the labels come early enough for live notes, because Perry doesn't stream. The live notes plan has to check that first.

**Can this make an approval reach the person?** No. No tool, effect or policy changes.

**Saved chats:** `core.agency` doesn't change, and the test that pins its fingerprint checks that. A chat stopped at an approval inside the researcher when the update lands can't be continued, as with any change to a running tool's code.

---

## What to look at in review

1. A reply of only notes must never become an empty answer.
2. A model that sends no phase must behave as it does today.
3. A tool round's note must stay in `output` and in the conversation.
4. A reply cut off during its notes must keep its `length` stop reason.
5. Logprobs must match the text in `output`.
6. A program that streams must still get every note, as `commentary` where it was `text`.

## Not in this plan

- **Showing notes live between web searches.** See the next section.
- **The notes already in old chats.** The saved text stays as it is.
- **Sending `phase` back to OpenAI.** The SDK says dropping it can make follow-ups worse. smoltalk drops it today, and this plan doesn't change that.
- **Gemini's notes.** Some also run together in the log. That is another client.

## Showing the notes as the agent works

- **Notes beside a tool call: built,** in Perry's `progress-notes` branch. It needed no streaming and doesn't depend on this plan.
- **Notes between OpenAI's own web searches: later, with its own plan.** These searches happen inside one model call, so Perry hears nothing until it ends. The trace's call took 24 seconds. After this plan, the work left should all be in Perry: check that the ChatGPT plan labels notes as they start, turn on Agency's `stream: true`, and show the `commentary` chunks.
