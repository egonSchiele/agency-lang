# Review: One OTel span per decision request

Plan: `/Users/adityabhargava/agency-lang/.worktrees/decision-request-span/docs/superpowers/plans/2026-12-10-one-span-per-decision-request.md`

Reviewed 2026-12-10 against the worktree's code (agency-lang 0.54.0) and
`~/.agency-agent/perry-log.jsonl`.

## Verdict

The plan's premise is right, and the change is the right one. Approve after
the fixes under "Change before building". None of them changes the design.

## Is it really one request?

Yes. Checked two ways.

**The code.** `sourceCheck.agency` forks one `llm()` per source on one
thread. Inside a fork, `dispatchDecision` does not call the model: it hands
the call to the block's `DecisionCollector` (`collector.submit`). The
collector waits until no arm is still running, then `fire` sends each
*group* with one `decide` call (`sendGroup`, one `this.send`). A group is
the calls that share model, provider, key, cap and state. Every source
check arm has the same model and the same state (the one "The user wrote:"
message), so they are one group. `deliverAnswers` then splits the one
reply's tokens and cost across the calls by question count.

**The log.** All 11 source checks in the current log have one
`decisionBatch` line with one group: `callCount: 12, questionCount: 12`,
reason `idle`. In trace `B1O2dKUZ_lqcST5M6wneB`, the 12 `promptStart`
lines fall within 3 ms, then one `decisionBatch` (316 ms), then the 12
`promptCompletion` lines within 3 ms. Twelve separate requests would not
all return in the same 3 ms.

So the 12 `chat jev-1.14` spans are the export's doing: `pairCalls` in
`lib/otel/pairing.ts` makes one call per `promptStart`, and `turnSpans`
makes one span per call.

## Does it grow with the number of sources?

- **Requests:** one for up to 64 sources (Jev's cap, `DEFAULT_QUESTION_CAP`),
  then one more per 64. So `ceil(sources / 64)`, not one per source.
- **Tokens and cost:** these do grow per source. The log shows about 108
  input tokens a question: 1,298 input tokens and $0.000055 for 12 sources.
  The shared state is sent once.
- **Latency:** one round trip, 316 ms to 1.6 s in the log.
- **Spans, log lines, and Stats' call count:** one per source today. Only
  the spans are fixed by this plan.

One more thing the backend will show after the fix: **two** Jev spans per
message, not one. The brain router's call (`Which agent should handle…`) is
a separate Jev request after `turnStart`. That is correct, and it is why
the count looked like "a dozen" plus one.

## Why not one `choice` question?

It would not save a request, since there is already one. And it fits the
question worse:

- **A choice picks exactly one.** A message can need two sources (a dataset
  and a knowledge base), or none. Twelve yes/no questions answer that
  directly. A choice would need a "none" option and could never return two.
- **Its probabilities sum to 1 across options.** Today each source has its
  own probability of yes, which `source-check.md` logs so a higher cut can
  be chosen later. A choice loses that.
- **Agency builds a choice from a literal union type,** fixed at compile
  time, with each option described only by its name
  (`decision-models.md`, "From a type to questions"). The sources are a
  runtime list with descriptions. It would need a new Agency feature.

The one thing a choice would help is overlapping sources drawing several
yeses. That is better handled by raising the yes cut from the logged
probabilities.

## Is this the right fix?

Yes.

- The log should stay as it is. Each `llm()` is a call in the program with
  its own thread, answer and share of the cost, and the log records
  program calls. The `decisionBatch` line already records the request.
- OpenTelemetry's GenAI spans mean "one request to a model". Backends
  count `chat` spans as model calls, so the export is where 12 must become
  1.
- An id is needed. The `decisionBatch` line names arms (`armKeys`), not
  calls, and a block with two groups or two rounds can't be matched to its
  calls by time or parent. I looked for a way to do this in the export
  alone and there is no reliable one.

## Change before building

1. **`requestId` will leak into the thread.** `dispatchDecision` sets
   `rawData: result.value`. Once `result.value` is a `BatchedDecideResult`,
   the id is saved on the reply message, goes into checkpoints, and comes
   back from `lastReply().rawData`, which the docs call "the untyped
   original". Take the id off before building the completion
   (`const { requestId, ...decided } = result.value`), and add a
   `dispatch.test.ts` line that `rawData` has no `requestId`.

2. **Task 1 says something false about `decisionOf`.** "`decisionOf`
   already passes the field through, since it returns the record." It
   returns a new `{ state, questions, answers }` and drops everything else
   (`wireAccessors.ts:79`). The plan's `decisionRequestOf` reads
   `ev.data.decision` itself, so the plan still works. Delete the sentence
   so nobody later reads `decisionOf(ev).request`.

3. **A failed request is the case most worth getting right, and the plan
   leaves it at 12 error spans.** The source check has a 5-second timeout
   and no retries, so a slow Jev is the most likely thing to look for in a
   backend. Then the backend shows 12 failed calls. Putting the id on the
   failure too is small: `sendGroup` has the id, `decisionRequestError`
   already copies `status` onto the thrown error, and the `llmError` line
   could log it as it logs the rest. If you'd rather keep this PR small,
   make it a ticket, not only a line in `otel-export.md`.

4. **Say what a partly failed request exports.** A call whose answer
   fails `answersToValue`, or whose own signal aborts mid-request, logs no
   `promptCompletion`. So a request of 12 can export as one span of 11 plus
   one error span, and the summed tokens are then less than the request
   used. Fine as a known limit, but `agency.decision.calls` should be
   described as "calls that got an answer", and Task 2 needs one test for
   it (three calls share an id, one ends in `error`).

## Smaller notes

- **Input messages.** "The first part's input without its last, then each
  part's last" matches the real log: every call's messages are
  `[state, question]`. It leans on `runPrompt` appending the prompt last.
  A thread that holds only the prompt has one message, which is both state
  and question, so the rule gives no state and N questions. That is
  acceptable, but add it to the fixture's cases or note it.
- **Span time.** First `promptStart` to last `promptCompletion` is 323 ms
  in the log against the batch's own 316 ms. Close enough. No need to read
  the `decisionBatch` line.
- **The summed cost is exact.** `splitCounts` gives the remainder to the
  first call, and the cost shares sum to 1.
- **Segments.** The source check runs before `turnStart`, but
  `turnStartIndexes` starts a turn at the `agentStart` before it, so all
  of a request's calls are in one segment. No change needed.
- **Task 2's fixture** puts `state: "STATE-TEXT"` on `decision`. The real
  field is the array of state messages. Harmless, since the span reads the
  messages, but use the real shape.
- **Stats** still counts 12 decision calls a message. The plan defers it,
  which is fine. It is the same misreading in a second place, so it
  deserves a ticket now.
- **Task 3** needs an agency-lang release. That is unavoidable here: the
  export lives in agency-lang.
