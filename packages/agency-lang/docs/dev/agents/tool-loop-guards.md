# Tool-loop guards: the round cap, repeated calls, bad arguments, rejected calls, tools not offered, and handoffs beside other calls

Seven refusals in `runPrompt`'s tool loop that stop a model from wasting
rounds: a call past the round cap, a repeated call, arguments that did
not arrive, a markup argument, a
RETRY of an already-rejected call (the first rejected call runs normally
up to its interrupt; only the identical retry is refused), a call to a
tool the request did not offer, and a handoff
call that shares a round with another call. The cap, repeat, argument, markup,
and not-offered helpers live in `lib/runtime/toolLoopGuards.ts`; the rejection
bookkeeping lives in `prompt.ts` itself; the handoff text lives in
`lib/runtime/handoff.ts`. All seven refusals happen before the tool's
`onToolCallStart` hook, so a refused call never runs, never fires hooks,
and never counts toward `MAX_TOOL_FAILURES`. The model sees the refusal
as an ordinary tool message, which is where it reads results.

## The round cap

A round is one model reply that asked for at least one tool call this
loop dispatches. `self.toolCallRound` on the runPrompt frame counts the
rounds that have run; it goes up inside the `nextLlmCall` step, after the
request that follows a round, so a resume after an interrupt in a round
re-enters the same round. The count is per `llm()` call: a block that
calls `llm()` twice gives each call its own count, so `revise` with two
attempts of thirty rounds each is sixty rounds, not thirty.

What the count leaves out: a provider-hosted tool round (a search the
provider ran inside one request) never comes through this loop, so it is
not a round; a validation retry re-sends the same turn and is counted by
`validationRetries` instead. An intrinsic call (`saveDraft`) is handled
inline and does not need a round of its own below the cap, but a round
that calls only `saveDraft` still counts, like any round.

Where the cap comes from. The call's own `llm(..., { maxToolCallRounds })`
and a branch default from `setLlmOptions` (a fork or tool branch inherits
its parent's) are both ceilings: when both are set, the smaller wins. With
neither, `maxToolCallRounds` in `agency.json` applies, which the codegen
bakes into every call (default 10). Two cases decide the rule. The
researcher asks for 30 and the agent sets a branch-wide 50
(`applyToolLimits`): the researcher gets 30. A user runs
`agency agent --max-tool-call-rounds 5` to keep a run cheap, and the
researcher asks for 30: it gets 5, because the branch default is how the
flag and a preset reach every call in the run, and "an explicit flag
always wins" (`resolveMaxToolCallRounds` in the agent) holds only if a
call cannot raise its cap above it. The cost is that a call cannot ask
for more than the branch allows. The per-call value used to ride into the
provider config unread, so the branch default was the only cap. That is
how trace wX5GvrUq ran 43 rounds under a researcher that asked for 30:
43 is under 50 (ADI-46).

The cap allows rounds 0 to cap - 1. The request after the last allowed
round, and every request after it in the call, offers no tools at all,
intrinsic tools included (`toolsOffered` in `toolLoopGuards.ts`), and no
provider-hosted tools (`configOffered` drops `hostedTools`, which travel
in the config). `saveDraft` is not offered there because the next thing
the model writes is the call's answer, which is newer than any draft.
With nothing to call or search, the model can only answer. Anthropic
accepts a request whose history has `tool_use` and `tool_result` blocks
but no `tools` field, so the empty list is safe there. The decision reads
the frame's round counter, so a resumed pass offers what the first pass
offered.

A model that calls a tool it was not offered gets the `tooManyRounds`
verdict for every call in that round, with this message:

> Error: This request's budget of 30 tool rounds is used up, so this
> call was not run. Write your answer now from what you have.

The message is a tool result, so it stays in the thread after the call
returns. It names "this request" because a later `llm()` call on the
same thread starts its own count and offers tools again.

Past the cap, an intrinsic call is refused like any other: no call is
intrinsic there (`partitionIntrinsicCalls`), so every call goes to the
gate. If the next request sends tool calls again, the loop refuses them
too and then ends the `llm()` call with a failure (`loopFailure`):

> The model kept calling tools after its 30 tool rounds were used up.

Without that, a model that kept sending calls would be refused forever.
The check reads the persisted round counter, so a resumed pass decides
the same way. It runs after the round's refusals are written, so the
thread never ends on an unanswered tool call. A draft the model saved
earlier in the call is lost in this case: the `@guarded` decorator hands
back a draft only when a budget trips.

## The round warning

```
llm(question, {
  tools: [search, fetch],
  maxToolCallRounds: 20,
  warnAtRoundsLeft: { remaining: 5, text: "{remaining} of {limit} searches left." }
})
```

`warnAtRoundsLeft` sends the model a user message when few tool rounds
are left. In the example, the model reads "4 of 20 searches left." after
its fifteenth round.

The loop checks for a warning at the round boundary after every round,
in `roundWarningProducer` (`lib/runtime/turnBoundary.ts`). At the
boundary after round r, counted from 0, the model can still get
`limit - (r + 1)` rounds of tool calls run. There are two warnings:

1. The first warning goes out at the first boundary where that number is
   at most `remaining` and more than 1. `remaining` defaults to 3, and 0
   turns this warning off.
2. The final warning goes out at the boundary where 1 round is left,
   when `finalWarning` is true, which is the default.

With a cap of 10 and the defaults, the first warning goes out after
round 6 and the final warning after round 8. A cap of 2 gets only the
final warning, after round 0. The two texts take the placeholders
`{remaining}` and `{limit}`, and any other text in braces is left as
written. The defaults are in `DEFAULT_ROUND_WARNING` in
`lib/runtime/roundWarning.ts`.

Each warning goes out once per `llm()` call. `runnerState.roundWarnings`
records which have gone out, and the producer writes it inside its step,
so a pass resumed after a pause sends neither a second time
(`tests/agency-js/round-warning`).

The warning is a user message labeled `roundWarning` that expires with
the `llm()` call (`docs/dev/runtime/expiring-messages.md`), so a later
call on the same thread never reads a stale count. It is a user message
and not a tool result because a tool result belongs to the tool: a model
that quotes tool output would quote the runtime's words as the tool's.

The option is set on the call or with `setLlmOptions`. The two combine
field by field (`mergeFields` in `lib/runtime/localDefaults.ts`), so a
call that sets only `text` keeps the branch's threshold. It is not a
preset field.

## Repeated calls

Seen in an eval: the Agency writer made 45 identical `typecheck` calls,
each returning "no errors", over four minutes. Nothing changed between
calls, and nothing was going to.

`repeatKey` identifies a call by tool name plus a SHA-256 of the arguments
as canonical JSON. Canonical JSON sorts object keys at every level, so
argument order does not make a new key. Results are compared by digest too,
so the streak record never holds a large argument or result. That matters
because a tool can take a whole source file or return megabytes, and the
record lives on the serialized frame. Hashing is linear in the size, which
the loop already pays to stringify the result for the model.

The loop keeps ONE streak record (`RepeatStreak`: key, result, count),
because only calls in a row count. After every run, `noteRepeat` extends
the streak when the key and the stringified result both match the previous
call, and otherwise starts a new streak of one. So
`readStatus → advanceJob → readStatus` never accumulates, however many
cycles. When the streak reaches `maxRepeatedToolCalls` (default
`DEFAULT_MAX_REPEATED_TOOL_CALLS`, 3), `repeatsBefore` sees the count and
the loop refuses the next identical call:

> Error: this is call 4 to typecheck with exactly these arguments, and
> the previous 3 all returned the same result. It was not run. Say what
> you expected to change, then either call it with different arguments
> or continue without it.

The refusal calls `resetRepeat`, so the call is interrupted every N
identical runs rather than banned: a poll that really is waiting on the
world gets to run again once the model has said so, and a changed result
then starts a fresh streak. The guard applies to every tool regardless of
its `idempotent` or `destructive` markers: the signal is "same input, same
output, asked again, with nothing in between", not the tool's nature.

`saveDraft` gets the same check. The loop runs it inline rather than as a
dispatched call, so it does not pass through the gate: the loop asks
`isRepeatedTooOften` itself, and counts the save in the step that runs it.
The refused save is a copy of the draft already saved, so nothing is lost.
Its count is a streak of its own, `self.intrinsicRepeatStreak`. A model that
saves a draft beside every `read` would otherwise reset the count for `read`
each time, and the repeated `read` would never be refused.

Setting: `llm(..., { maxRepeatedToolCalls: n })` per call,
`setLlmOptions({ maxRepeatedToolCalls: n })` per branch; `0` disables.
The streak lives on the runPrompt frame as `self.repeatStreak`. `noteRepeat`
runs inside the idempotent `invoke` step, so an interrupt and resume does
not count one run twice.

## Arguments that did not arrive

The output limit can cut a reply off while the model writes a tool call.
The call still reaches the loop, with part of its arguments gone. A tool
whose parameters are all optional would then run as if the model had asked
for the defaults.

What arrives depends on the provider. These are real replies from
2026-12-20 to a request for a long `write(path, content)` call with a small
`maxTokens`. Every one had the stop reason `"length"`.

| Provider | What arrives |
|---|---|
| OpenAI Responses | `{}`, with the text in `invalidArguments` |
| Anthropic, streamed | `{}`, with or without `invalidArguments`, or no call |
| Anthropic, not streamed | `{ "path": "story.txt" }`, and nothing says it is cut off |
| Gemini | No call. Whole calls from the same reply are kept. |

`argumentFault` reads two signals:

| The call | Fault | What the model reads |
|---|---|---|
| has `invalidArguments`, and the reply stopped for `"length"` | `cutOff` | the reply reached the output limit, so write shorter arguments |
| came from Anthropic, is the last one of a reply that stopped for `"length"`, and leaves out a parameter | `cutOff` | the same |
| has `invalidArguments`, and the reply stopped for another reason | `unreadable` | the arguments were not a JSON object |

The second signal is for the providers in `SENDS_PARTIAL_OBJECTS` only.
Gemini drops the unfinished call and keeps the ones before it, so its last
call is whole, and a whole call often leaves out an optional parameter:

```
read({ path: "a.txt" })        // whole, leaves out the optional `offset`
write({ path: "b.txt", ... })  // cut off, so Gemini drops it
```

With that rule for every provider, `read` would be refused each round until
the `llm()` call failed. Anthropic sometimes drops the unfinished call too.
Then a whole call of its own can be refused in the same way.

The parameters come from the function's own list, not from its schema,
because an MCP tool's schema is plain JSON Schema. One bound with
`.partial()` does not count, and one the model set to `null` counts as
written.

A call with a fault gets the `badArguments` verdict and does not run. That
includes `saveDraft`, which the loop otherwise runs itself:
`partitionIntrinsicCalls` sends a call with a fault to the gate. When every
call of a round gets the verdict, the round counts towards a limit, and the
third such round in a row ends the `llm()` call with a failure
(`loopFailure`). For `cutOff` the failure names `maxTokens` and is logged as
`replyCutOff`. For `unreadable` it is logged as `droppedToolCall`. Without
the limit, a model that writes the same long file every round would pay for
a whole reply each time until the round cap. The count,
`self.badArgumentRounds`, changes only inside the round's `gateVerdicts`
step, so a resume does not count a round twice.

`invalidArguments` stays on the assistant message, so the text of a cut-off
call is in checkpoints, traces and the statelog, as whole arguments are. It
is not sent back to the model.

## Markup arguments

Claude sometimes emits the closing tag of its own tool-call syntax where an
optional string it meant to leave empty belongs, and the next parameter's
text leaks in:

```
stdin: '</antml name="stdin">\n<parameter name="allowedExecutables">[]'
flags: '</antml name="flags">\n<parameter name="maxResults">50'
```

In two eval runs all twelve occurrences had this shape, always on an
optional string parameter (`stdin`, `flags`), never on the main one.
Running such a call costs a round at best (`grep` rejects the "flags" as
regex flags) and at worst executes with garbage input. `markupArgument`
is deliberately narrow so that data is never mistaken for markup: it
looks only at parameters with a default (`FuncParam.hasDefault`), and only
at a value that IS a closing `</antml…>` tag, either named for that
argument or followed by leaked `<parameter` markup. A required parameter
given a captured transcript, or an XML tool given `<parameter name=` in
the middle of a document, is left alone. (One of the twelve,
`</antml name flallags">50`, a garbled tag with nothing leaked after it,
is not matched and fails the old way.) The refused call gets a message
naming the argument and asking for the call again without it.

## Rejected calls

A rejected interrupt means a handler, policy, or user said no to a tool
call. The tool loop tells rejections apart from failures by the
`rejected` flag the interrupt codegen stamps on the halt failure — both
the handler-reject and the resume-reject template branches set it, so an
interactive `reject("reason")` carries its reason too. A tool that
does `return reject("reason")` itself hands back the raw rejection, and
takes the same path. An MCP tool returns the marked failure itself
(`callToolWithInterrupt` in `lib/stdlib/mcpCallInterrupt.ts`), so Agency
code that calls it directly sees a failure too.

A rejection is not a tool error (`recordRejection` in `prompt.ts`):

- The model sees `Tool call rejected: <reason>`, then a do-not-retry
  instruction on the next line. The reason is the rejecter's text,
  printed as written with no period added, because it may be a question
  or run several lines. No `toolErrorCounts` increment, no `toolError`
  statelog event.
- The reason says who rejected the call. The tool loop cannot know
  this, so whoever writes the reason does. `cliPolicyHandler` writes
  `The user rejected this call and wrote you this message:` above the
  user's text, `The user rejected this call.` when they gave no reason,
  and `A rule in the approval policy rejected this call.` for a rule with
  no `rejectMessage`. Without the first one, a user asking "why are you
  running these commands?" reads to the model like a note from the
  environment. That handler is the only writer that has been given this
  wording. `agency run --interactive` and the `--approve`/`--reject`
  flags go through it, so they are covered. A custom handler's bare
  `reject()` or `with reject` reaches the model as `interrupt rejected`,
  and a TypeScript host that answers an interrupt itself, with
  `reject(reason)` from `interruptResponse.ts` or over the hosted
  `/resume` route, passes the client's text through as written. A host
  that collects a reason from a person must add the prefix itself.
- Code between the interrupt and the tool loop must pass the rejection
  failure on as it came. Rebuilding it with `failure(why)` drops the
  `rejected` flag, and the reason then arrives as a tool error that says
  "You may call this tool again". `safeBash` adds its explanation with
  `_addLine` for this reason (see `docs/dev/stdlib/safe-bash.md`). The
  lint rule AL0004 (`lib/linter/rules/rebuiltFailure.ts`) finds the
  rebuild shape, `return failure(why)` inside `if (x is failure(why))`,
  and its fix returns `x` instead. A lint hint never fails a run, so
  `lib/linter/agencySourcesClean.test.ts` lints the stdlib and the agents
  and fails on any AL0004 finding. The rule cannot tell a rejection from
  any other failure, so it reports every rebuild; returning the failure
  itself is the right move in every case, because it also keeps the
  failure's data and checkpoint.
- An identical retry (same `repeatKey`) is refused before the start
  hook: no invoke, no re-raised interrupt. Checked before the repeat
  guard so the model hears "rejected", not "repeated".
- `retryRejectedCalls: true` lets the model make a rejected call again,
  per call (`llm(..., { retryRejectedCalls: true })`) or per branch
  (`setLlmOptions`). It is off by default. It is for a program that may
  approve a call it rejected earlier in the same `llm()` call: a
  front-end where a person overrules a rejection after the fact, and the
  agent is told to try again. Without it, that retry would never reach
  the program. With it on:
  - a rejected call is not remembered, so an identical retry raises its
    interrupt again and the program decides;
  - the rejection's text is the reason alone (`rejectionReply`). The line
    "the call will not be executed" is left out, since it would be false,
    and the model would read two opposite things once told to retry.

  Two limits still apply. The count of rejections in a row removes a tool
  at `maxToolRejections`. And the repeat guard counts a rejected call as
  it counts any other (`noteRepeat`), so the same call rejected with the
  same words `maxRepeatedToolCalls` times in a row is refused as a
  repeat. A retry that is approved gives a different result and starts
  the count again.
- CONSECUTIVE rejections are counted per tool; at `maxToolRejections`
  (default `MAX_TOOL_REJECTIONS`, 5) the tool joins `removedTools`. A
  successful call resets the count: a narrow policy reject rule brushed
  against during otherwise-approved work never removes the tool, while a
  model rephrasing a refused call with nothing approved in between loses
  it quickly.
- Setting: `llm(..., { maxToolRejections: n })` per call,
  `setLlmOptions({ maxToolRejections: n })` per branch; `0` never removes
  a tool for rejections. The default suits a program where a rejection
  means "stop asking". A front-end with no one to ask answers what it
  can't approve with a rejection that says what to do instead (Perry's
  Keep working): there each rejection is a different call the agent may
  have needed, and five in a row cost it `bash`. Such a program raises
  the limit; the default stays for everyone else.

Both records live on the runPrompt frame, so they survive checkpoint and
resume within one `llm()` call and reset when the next one starts.

The refusal gates decide from state that mutates as parallel siblings
complete, so each call's verdict is computed exactly once, inside its
own step, and persisted in `runnerState`. See "Resume re-runs the code
between steps" in [`promptRunner.md`](promptRunner.md) for the rule and
the incident behind it.

## A tool the request did not offer

A model can call a tool that is not in the request's tool list. The
usual case is a coordinator that shares a conversation with a subagent.
The subagent's calls to `bash` are in the thread, the coordinator has no
`bash`, and after control returns the model tries `bash` again. The loop
has no function for the name, so the gate gives the `unhandled` verdict
and the call does not run. The model gets this message
(`notOfferedMessage`):

> Error: bash is not one of your tools right now, so this call was not
> run. Your tools are: codeAgent, grep, read. If one of them can do this
> work, call it. Otherwise continue without bash.

The list is the names of the tools the round's request offered
(`GateState.offeredTools`). It is there because a model told only that
the call failed takes the tool to be broken. The message used to be
"Error: No handler found for tool call bash". Qwen 3.8 Flash Next read
that as its shell having broken, never handed the work to the coding
subagent, and ended with a build it had not tested.

The message does not say which tool can do the work. The loop knows the
names it offers and does not know that `codeAgent` is the one with
`bash`. Naming it would need a record of which handoff offered each
tool.

When the request offered no tools, the message ends "You have no tools
right now. Write your answer from what you have." That includes the
request at the round cap, which offers none. The gate checks for a
missing function before it checks the cap, so a call to `bash` there
gets this message and not the `tooManyRounds` one. Naming the tools
there would send the model to a call the cap refuses, and a second
refused round fails the `llm()` call (`loopFailure`).

A call to a tool that was removed after repeated failures gets the
`removed` verdict and its own message, before this check.

`llama-server` does not let a model write a name outside the request's
list, so on its own it would never deliver such a call. `agency local
serve` adds the missing names to the request so the call arrives and
gets this message (`withNamesOfMissingTools`, in
`docs/dev/llm/mlx-local-models.md`).

## A handoff beside another call

A `handoff def` continues the caller's conversation
(docs/dev/language/handoff-functions.md), so its body's messages must
come after every tool result in its round. The tool loop runs the other
calls first and the handoff last, in a second batch. Two handoffs in
one round both get the `tooManyHandoffs` verdict, as tool messages, and
the other calls run. Only handoffs that pass every other check count
(`runnableHandoffs`), so this check runs last. The model has no way to
tell which tools are handoffs, so the text names the handoff tools the
round called and tells the model to call one of them again in a new
response.

## Tool failures

A tool call that returns a failure is not refused: it ran. `recordFailure`
in `prompt.ts` decides what the model reads and whether the tool stays.

| The failure | The model reads | The tool |
|---|---|---|
| carries `destructiveRan` | `Error: <text>.` and that the tool can no longer be called | removed at once |
| any other | `Error: <text>.` and a sentence from `TIER_SUFFIX` | removed at the tenth failure in a row (`MAX_TOOL_FAILURES`) |

`toolErrorCounts` holds the count per tool. A successful call to the tool
sets it back to zero, as an approved call does for rejections, so only
failures in a row remove a tool. A count over the whole conversation
would remove a tool that works: `safeBash` fails on every non-zero exit,
so ten failing test runs spread over a hundred calls would cost the
model its shell.

The limit is ten because a model fixing a failing script runs it several
times in a row. In about 1,000 SWE-bench runs with no limit on such
failures, the longest run of failures from one tool was six.

The loop treats every tool the same way. It has no case for what a
particular tool returns.

## A result over the cap

A tool result longer than `maxToolResultChars` is cut at the cap with the
`[tool result truncated]` marker, which counts toward the cap. When the
call sets `spillToolResultsOver`, a result longer than that or than the cap
is not cut: the loop saves the whole text in the run's output store and
sends the model the same preview `safeBash` gives for long command output,
a few lines from each end and the path to read the rest at. A
result from `readSpill` or `grepSpill` itself is already saved, so it is
cut with a marker saying to read a smaller slice. Which tools the call
offers never changes any of this. The rules, the store, and the readers
are in `docs/dev/stdlib/spill.md`.

## A reply cut off by the output limit

A reasoning model spends its reasoning tokens from the same budget as its
reply. When it reasons until the budget runs out, the reply has no text
and no tool calls, and smoltalk reports the stop reason `"length"` for
every provider. That reply looks like a finished model, so without a
check the tool loop would return the empty text as the answer of the
`llm()` call.

After the tool loop has run every tool call, and before it returns or
validates, `decideFinalReplyRetry` in `lib/runtime/llmRetry.ts` looks at the last
reply:

| Last reply | What happens |
|---|---|
| Stop reason `"length"`, no tool calls, no visible text | Retry, up to 2 times, then return a failure |
| Stop reason `"length"`, no tool calls, some visible text | Log one `replyCutOff` warning, and return the reply as before |
| Any other stop reason | Return the reply as before |

"No visible text" means the content is null or empty once trimmed.
Reasoning does not count as text. The check runs before validation, so a
call with an output schema gets the same retry, and validation only sees
a reply that has content.

A retry removes the empty reply from the thread. Several providers refuse
an assistant message with no content and no tool calls, and the reply's
usage and cost were recorded when it arrived. The retry then sends the
request again with a user message, `CUT_OFF_NOTE`, that asks the model to
reason more briefly. The note expires when that request returns, so the
model sees it once and the thread does not keep it.

The limit is the constant `FINAL_REPLY_RETRIES` (2), counted per `llm()`
call, not per round. A retry costs a full request, so a model that always
overruns its budget stops after three requests. When the third reply is
also cut off empty, the call returns a failure that names the output
limit and suggests a lower `reasoningEffort` or a higher `maxTokens`, and
logs an error event with `errorType: "replyCutOff"`. The message does not
say "3 times": the limit is shared with the lost-call retry below, so the
replies before the last may have failed the other way.

The decision and the steps of the retry live in
`lib/runtime/finalReplyRetry.ts`. Its functions are named for the final
reply, not for a cut-off, because they serve the lost-call retry too. The
frame fields (`cutOffAttempt`, `cutOffPending`, `cutOffReason`) and the
step keys (`cutOff.<n>.feedback`) keep their old names, because
checkpoints store them. The validation retry and the cut-off retry
share one helper, `resendRequest` in `prompt.ts`. It runs three durable
steps: a `<prefix>.feedback` step that edits the thread, the guard gate, and the
request step, which advances the attempt counter. The prefix is
`validation.<n>` or `cutOff.<n>`.

A retry can pause at its guard gate, at a debugger stop before the
request, or when a guard trip unwinds the request. Each resumes by
running `runPrompt` again from the top with finished steps skipped, so
nothing the decision reads may be lost on resume:

1. The stop reason is on the frame, `self.lastStopReason`. Each request
   step sets it, so a checkpoint carries it.
2. A prepared retry is on the frame. The `cutOff.<n>.feedback` step
   removes the empty reply and sets `self.cutOffPending = n`, and the
   request step clears it. When it is set, the loop finishes that retry
   without deciding again, because the thread no longer holds the reply
   the decision was about.
3. The note is pushed at the top of the request body and removed in its
   `finally`. A guard trip sends the body again, so every attempt carries
   the note once.
4. The attempt counter, `self.cutOffAttempt`, advances only inside the
   request step, so a resume re-enters the same attempt with the same
   step keys.

No tool runs during a retry, and no handler is pushed or popped.

## A reply whose tool call was lost

A local model server can lose a tool call between the model and the
tool loop. The model writes a call, the server's parser cannot read it,
and the server throws the call away but still reports the stop reason
`tool_calls`. mlx_lm does this in `ToolCallFormatter`: it logs `Failed to
parse tool call` and goes on. smoltalk turns that stop reason into
`"tool_use"`, so the reply arrives with `stopReason: "tool_use"` and no
tool calls. Without a check, the loop treats it like any reply with no
tool calls and returns its text, often an empty string, as the answer.
The model meant to keep working.

This happened in the SWE-bench runs on a local Gemma 4 31B: about 1 model
call in 400, and each one ended the agent's task, because the coder took
the empty reply as its answer. With Qwen3 Coder Next it happened on the
first call of a task. Some replies have text before the lost call
("Let me search for the HTML writer first."), so text does not mean the
reply is finished.

The tool loop only ends on a reply with no tool calls. So when that
reply says it stopped to call a tool, the call was lost, and
`decideFinalReplyRetry` retries it:

| Last reply | What happens |
|---|---|
| Stop reason `"tool_use"`, no tool calls, with or without text, and the request offered tools | Retry, up to 2 times, then return a failure |
| Stop reason `"tool_use"`, no tool calls, and the request offered no tools | Return the reply as before |

A request offers no tools in an `llm()` call that has none, and at the
round cap. There the note would ask the model to call a
tool it does not have, so the reply is the answer, as it was before the
retry existed. Hosted tools do not count: their calls run at the
provider and never reach the tool loop, so none can be lost on the way.
Each request step records on the frame whether it offered any tools,
`self.lastRequestOfferedTools`, so a resumed decision reads the same
answer. A checkpoint from before the field reads as tools offered.

The retry is the cut-off retry with a different note,
`DROPPED_TOOL_CALL_NOTE`, which tells the model its call could not be
read and asks it to call the tool again. Everything else is shared: the
reply is removed from the thread, the note expires when the request
returns, and the limit of 2 counts cut-off retries and lost-call retries
together for one `llm()` call. When the last reply allowed is a lost
call, the call returns a failure that says no tool call arrived and the
server could not read the calls, and logs an error event with
`errorType: "droppedToolCall"`. The error type for each reason comes from
`RETRY_ERROR_TYPE` in `finalReplyRetry.ts`, beside the note and the hook
detail for that reason. The `onLLMRetry`
hook gets the reason `droppedToolCall`.

A retry that pauses has to send the right note when it resumes, and by
then the reply is gone. So the `feedback` step records the reason on the
frame, `self.cutOffReason`, beside `self.cutOffPending`, and the request
step clears both. A checkpoint from before the field has no reason, and
can only hold a cut-off retry, so a missing reason means `cutOff`.

The retry does not fix the parser. A model whose calls the server can
never read still fails, three requests later and with a message that
says why. Fixing a parser belongs in the server
(`docs/dev/llm/upstream-workarounds.md`).

## Tests

- Pure helpers: `lib/runtime/toolLoopGuards.test.ts` (`argumentFault`,
  `loopFailure`, `markupArgument`, `repeatKey`, `noteRepeat`).
- A tool not offered: `lib/runtime/toolLoopGuards.test.ts` checks the
  verdict and both messages, and `lib/runtime/prompt.hiddenTools.test.ts`
  runs the loop with a call to a tool that is only in the hidden catalog.
  `lib/runtime/prompt.toolRounds.test.ts` runs the loop with such a call
  at the cap.
- Arguments that did not arrive: `lib/runtime/prompt.badArguments.test.ts`
  runs the loop with a cut-off call alone, beside a whole one, and three
  rounds in a row, with an MCP-shaped tool, with `saveDraft`, and with a
  whole call from another provider. `tests/agency-js/cut-off-arguments-resume` pauses a whole
  call beside a cut-off one and resumes it.
- The round cap: `lib/runtime/prompt.toolRounds.test.ts` runs the loop
  against a scripted client with a cap of 3 and checks the fourth round
  is refused with the message above, the request after it offers no
  tools and no hosted tools, a second `llm()` call in the same frame
  counts from zero, and the sources of the cap combine as stated. `tests/agency-js/
  max-tool-call-rounds` and `subagent-inherits-tool-rounds` cover the
  branch default through compiled code.
- Handoffs: `tests/agency-js/handoff` scripts a handoff beside other
  calls (`notAlone`, `siblingPause`, `handoffWithDraft`), two handoffs
  in one round (`twoHandoffs`), a guard between the batches
  (`feedbackBeforeHandoff`, `guardStopsHandoff`), and a rejected handoff
  call (`rejectHandoff`).
- Rejected MCP calls: `tests/agency-js/mcp-tool-rejection` checks that the
  model reads the same text as for an Agency function. Its
  `timeLimitRunsOut` node uses up a time limit before the call starts, and
  checks that the call still runs once its handler approves it and that
  the run then pauses for the limit.
- Rejections: `tests/agency-js/tool-rejection` scripts a handler reject
  (reason + identical-retry gate), an interactive reject with a reason,
  five consecutive rejections removing the tool, an approval resetting
  the count, and the parallel replay scenarios: a rejection beside a
  pausing sibling, empty-id providers across rounds, and a fifth
  rejection landing beside a paused call whose approval must still be
  honored (`removalRace`).
- Failures: `tests/agency-js/tool-failures` scripts ten failures in a
  row (the tool is removed and the eleventh call never starts), and nine
  failures, a success, and nine more (the tool stays).
- A cut-off reply: `lib/runtime/prompt.cutOff.test.ts` covers each row
  of the table, three cut-off replies in a row, and a schema call.
  `tests/agency-js/cut-off-retry-resume` pauses a retry at its guard gate
  and in a tool call, resumes it, and trips a guard during the retried
  request.
- A lost tool call: `lib/runtime/prompt.cutOff.test.ts` covers a lost
  call with and without text, after tool rounds, three in a row, the
  limit shared with cut-off retries in both orders (the failure names
  the last reply), the round cap and a call with no tools (the reply is
  the answer), and the hook's reason.
  `tests/agency-js/cut-off-retry-resume` pauses a lost-call retry at its
  guard gate and checks the resumed request carries the lost-call note.
- Real wiring: `tests/agency-js/repeated-tool-calls` scripts five
  identical calls and one garbled one through a fake client and checks
  the tool ran four times (the fourth call was refused and the count
  restarted), the refusal names the call, the garbled call never ran, and
  `maxRepeatedToolCalls: 0` runs all five.
