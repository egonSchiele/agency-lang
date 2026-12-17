# Keep progress notes out of the answer

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Written 2026-12-17. Not approved. Nothing is built.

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
- Change: `packages/smoltalk/lib/types.ts` (`PromptResult`, `promptResult()`, `StreamChunk`)
- Test: `openaiResponses.stream.test.ts`, `openaiResponses.logprobs.test.ts`, `openaiSubscription.test.ts`, `openai-responses.live.test.ts`
- Change: `packages/smoltalk/CHANGELOG.md`, `README.md`

`SmolOpenAiSubscription` (the ChatGPT plan) extends this client and reads its stream, so it needs no code of its own.

**New types**

```ts
// PromptResult
/** Progress notes the model wrote before its answer, in order. Set only
 *  when `output` leaves them out. */
commentary?: string[];

// StreamChunk
| { type: "commentary"; text: string }
```

**The one function that decides**

```ts
export type ResponsesMessage = { text: string; phase?: string | null; logprobs?: OpenAILogprob[] };
export type ResponsesText = { output: string | null; commentary?: string[]; logprobs: OpenAILogprob[] };

export function responsesText(messages: ResponsesMessage[]): ResponsesText;
```

1. A message is a note when its phase is `"commentary"`. Any other message is part of the answer, including one with no phase.
2. With at least one non-empty answer message, `output` is the answer messages joined as today. The notes go in `commentary`, and `logprobs` covers the answer only.
3. With only notes, `output` is the notes joined with a blank line, and `commentary` is not set.

Rule 3 matters. When the model writes a note beside a tool call, Agency reads that note from `output` and keeps it in the conversation. Moving it would break `agency agent`'s trace.

**The sync path** builds the list from `response.output`. If that has no messages, it uses `response.output_text`, as today.

**The stream path** keeps one entry per `item_id`:
- `response.output_item.added` gives the phase, before the first text.
- `response.output_text.delta` adds text. It yields a `commentary` chunk for a note and a `text` chunk for everything else.
- `response.output_text.done` adds logprobs.
- `response.output_item.done` sets the phase again, in case it was missing at first.

- [ ] **Step 1: One live call, before any other code.** Add this to `openai-responses.live.test.ts`: `gpt-5.4-mini`, `hostedTools: ["web_search"]`, a `{ response: string }` schema, and a prompt that asks for one sentence before each search. Print each message's `phase`. This needs the owner's `OPENAI_API_KEY` and costs a few cents.
  **If notes arrive with no phase, stop and report.** The log doesn't keep raw responses, so this is the one thing the trace can't prove. Task 1 still fixes the line breaks.
- [ ] **Step 2: Write the failing unit tests for `responsesText`:**
  - two notes, then an answer: `output` is the answer, `commentary` has both notes in order
  - only notes: `output` is `"A\n\nB"`, `commentary` is undefined
  - no phase on any message: joined with nothing between, as today
  - a note, then an empty answer: `output` is the note
  - no messages: `output` is null
  - logprobs on both: only the answer's are returned
- [ ] **Step 3: Write the failing client tests:**
  - stream: two notes and a JSON answer. `JSON.parse(result.output)` works, and the chunks are `commentary`, `commentary`, `text`, `done`
  - stream: a note, then a function call. `output` is the note and the tool call is there
  - stream: the phase comes only on `output_item.done`. `result.output` is still the answer alone
  - stream: deltas with no `item_id` still make one answer
  - sync: the same two notes and answer
  - subscription client: the same, through `textSync`
- [ ] **Step 4: Write `responsesText`, the types and both paths.**
- [ ] **Step 5: Run the tests and the typecheck.** `pnpm --filter smoltalk exec vitest run lib/util/responsesText.test.ts lib/clients/openai`, then `pnpm typecheck`.
- [ ] **Step 6: Finish the live test.** It asserts that `output` parses as JSON and that no note is inside it. Run `pnpm --filter smoltalk test:live`.
- [ ] **Step 7: Changelog and README,** then commit. The changelog says that a stream now sends notes as `commentary` chunks.

---

## Task 3 (agency-lang): take the new smoltalk

After smoltalk is published. Same pull request as Task 1 if the timing works, or a second one.

**Files**
- Change: `packages/agency-lang/package.json` (smoltalk version) and the lockfile
- Change: `packages/agency-lang/lib/runtime/hooks.ts` (`StreamEvent`), `lib/runtime/streaming.ts` (`consumeStream`) and its tests
- Change: `docs/site/guide/streaming.md`

`consumeStream` ignores chunk types it doesn't know. Without a change, a program that streams would stop receiving the notes it gets today as text.

- [ ] **Step 1: Failing test:** a stream with a `commentary` chunk calls `onStream` with `{ type: "commentary", text }`.
- [ ] **Step 2: Add the type to `StreamEvent` and a case to `consumeStream`.** Run the streaming tests.
- [ ] **Step 3: Document it in the streaming guide,** then commit.

`commentary` needs no other code in Agency. `onLLMCallEnd` and the run log already carry the whole result.

---

## Task 4 (Perry): move to the new agency-lang

After agency-lang is published. As in #351: `package.json`, `pnpm-workspace.yaml`, `src/machines/worker/package.json` and the lockfile.

- [ ] **Step 1: Bump, install, and run the session program and researcher-route tests.**
- [ ] **Step 2: Check by hand.** Ask "explain how this works https://cua.ai" on `gpt-6.3-astra` through the ChatGPT plan. The answer has paragraphs, and no note or `{"response":` in it. In the log, that call has no `responseFormat`.

**Can this make an approval reach the person?** No. No tool, effect or policy changes.

**Saved chats:** `core.agency` doesn't change, and the test that pins its fingerprint checks that. A chat stopped at an approval inside the researcher when the update lands can't be continued, as with any change to a running tool's code.

---

## What to look at in review

1. A reply of only notes must never become an empty answer.
2. A model that sends no phase must behave as it does today.
3. A tool round's note must stay in `output` and in the conversation.
4. A reply cut off during its notes must keep its `max_tokens` stop reason.
5. Logprobs must match the text in `output`.

## Not in this plan

- **Showing notes in Perry.** See the next section.
- **The notes already in old chats.** The saved text stays as it is.
- **Sending `phase` back to OpenAI.** The SDK says dropping it can make follow-ups worse. smoltalk drops it today, and this plan doesn't change that.
- **Gemini's notes.** Some also run together in the log. That is another client.

## Next: showing the notes as the agent works

This doesn't need streaming first. It comes in two parts:

1. **Notes beside a tool call: no streaming.** Agency's prompts already ask every model for these (`PROGRESS_NOTE`). They arrive in `onLLMCallEnd`, before the tools run. Perry's handler in `src/agent/events.ts:810` keeps the cost and the tokens and drops the text. In the current log, 86 of the 189 replies that called a tool had a note, from Claude, Gemini and GPT. Showing them needs a new transcript item, the engine's wire format and a row in the Mac app.
2. **Notes between OpenAI's own web searches: streaming.** These searches happen inside one model call, so Perry hears nothing until it ends. The trace's call took 24 seconds. Agency already supports `stream: true` and `onStream`. Perry would turn it on and handle the new `commentary` chunks. The answer's own text wouldn't have to stream.

Part 1 covers every provider and is the smaller piece, so it should come first, with its own plan.
