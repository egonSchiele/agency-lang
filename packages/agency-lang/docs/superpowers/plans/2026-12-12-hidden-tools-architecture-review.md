# Architecture review of the hidden tools plan

Reviewed: `2026-12-12-hidden-tools.md` in this folder, against
`../specs/2026-12-12-hidden-tools-design.md`.

The design is unchanged by this review. Five findings change how the plan
builds it. They are listed most important first. Nothing here makes the
goal smaller.

## Findings

### 1. A new message kind touches 38 files. Put the change on an existing message instead

The plan adds a message class, `ToolChangeMessage`, with a new role,
`toolChange`. Agency branches on a message's role in 90 places across 38
files: the logs viewer, compaction, memory, the decision model's state,
the OpenTelemetry export, thread repair, the transcript readers. Perry
does it in 13 files. Each one would have to learn the new role, and any
that is missed either crashes or shows a blank row.

A message can already carry facts about itself. Agency keeps a debug
label and an expiry in a message's `metadata`, and
`lib/runtime/state/messageMetadata.ts` is the one module that reads and
writes them. The doc says this data "stays with the message through every
array edit, checkpoint, and subthread copy."

So the change can ride on the message it follows:

```
user: "start a Linux machine"        ← carries: after me, switch on runOn, startMachine
```

- No new role and no new class. Nothing that reads roles changes.
- A subthread copy and a checkpoint keep it, as they keep a label.
- If compaction drops the message, the change goes with it, and the next
  request adds the tools again. That is the behavior the plan wanted.
- smoltalk's Anthropic client writes the switch message right after any
  message that carries the change.

This needs one decision in smoltalk: whether the change is a field on the
message, or a key in `metadata`. A field is cleaner, because smoltalk has
treated `metadata` as something that never reaches a provider.

**Recommendation:** replace tasks 2.1 and 3.3's entry with a change on the
preceding message.

### 2. Pull request 1 is the riskiest part, and Perry's plan does not need it. Build it last

Perry's Jev check picks packs before the `llm()` call starts. An array
works for that:

```ts
const reply = llm(message, tools: [...coreTools(), ...pickedTools])
```

The function form of `tools:` matters only when the list changes during a
call. Today the one case is `learn`. With hidden tools and an array,
`learn` still works as the handoff it is now, and its second call adds the
learned tool with no cache miss.

Pull request 1 is also where the hard parts are: a function called on a
branch from the loop, two saved lists, and the swap. It changes the tool
loop that every `llm()` call runs through.

| Pull request | Effort | Impact |
|---|---|---|
| 1. `tools:` as a function, `learn` as a plain tool | Large | Medium. Saves one request per `learn`, and removes the `optionsFor` plumbing |
| 2. smoltalk | Medium | Needed for 3 |
| 3. `setHiddenTools` | Medium | High. This is what lets Perry stop sending 47 tools |

**Recommendation:** build 2, then 3, then 1. The owner asked for the
function form, and this keeps it. Only the order changes. Task 1.1, which
moves the list checks into their own file, moves to pull request 3,
because 3 uses it.

### 3. The brains would send every agent turn through the new code

Task 1.4 makes each brain pass a function as `tools:`. From then on,
every turn of `agency agent` and of Perry calls the list function on a
branch after every round, whether or not anything was learned.

**Recommendation:** a brain passes the function only when `settings.learn`
is on, and passes the array otherwise. A problem in the new path then
reaches only chats that have Learn tools enabled.

### 4. Decide in code which models can switch, as smoltalk already does

Task 2.2 adds a field to each model's record in the registry. smoltalk
refreshes that data from a file, and a refreshed record that lacks the
field would turn hidden tools off with no error. The only sign would be a
larger bill.

smoltalk's Anthropic client already has a function of this kind:
`anthropicSupportsStructuredOutput(model)` in
`packages/smoltalk/lib/clients/anthropic.ts:98`, which decides by the
model's name.

**Recommendation:** write `anthropicSupportsToolSwitch(model)` beside it,
and drop the registry field.

### 5. A fallback is silent, so it needs one log line

When a model cannot switch tools, smoltalk sends the tools at the front
and says nothing. A user who expects no cache miss cannot tell.

**Recommendation:** the loop logs one statelog warning per `llm()` call
when a hidden catalog was set and the request did not use it. This
replaces the `toolsChanged` event in task 3.4, which adds less.

## Smaller points

- **`ToolSpec` is not a type that exists.** Task 2.3 uses it. smoltalk's
  tool shape is written inline in `SmolConfig`. Name that shape once and
  use it in both places.
- **Two near-copies of "call a function on a branch".** Task 1.2 calls
  the list function this way, and task 3.4 calls the hidden-tools function
  this way. `runInvokeStep` already does most of it for tools. Write one
  helper for the two new callers.
- **`MessageThread` already has a field named `hidden`.** It marks a
  thread that listings leave out. A field named `hiddenTools` beside it
  reads as related. Name the new field `declaredTools`. The stdlib
  function keeps the name `setHiddenTools`.
- **Cut the type check on interrupts in task 3.5.** It needs a new
  diagnostic and its explanation page, and the runtime error in task 3.4
  already catches the case with a clear message.
- **Seven tests in a new `agency-js` folder for pull request 1** is a lot
  of CI time for a feature one tool uses. Tests 1 and 2 can be one test,
  and so can tests 4 and 5.
- **The router fix does not need to wait.** It is listed under "After
  this plan", and it depends on nothing here. It can be done in Perry now.

## The checklist

**Major features touched.** `llm()`'s `tools` option, the tool loop, and
`MessageThread` in agency-lang. `SmolConfig` and the message types in
smoltalk. All are deliberate. Finding 1 is about the one that reaches too
far. `learnToolFor` and `coordinatorOptions` change shape, which breaks
Perry until Perry is updated, and the plan already records that.

**Effort against impact.** See the table in finding 2. No task is both
large and low in impact once the items under "Smaller points" are cut.

**The 80/20 rule.** Pull requests 2 and 3 alone deliver the cost saving
for Perry. That is finding 2.

**Reusing code.** Findings 1 and 4, and the first three smaller points.

**Reusing concepts.** A user learns two things: `tools:` can be a
function, and `setHiddenTools` is a cost hint. Neither can be merged with
something that exists. `setLlmOptions` keeps defaults for later calls, but
it stores values, and the catalog has to be a function.

**Tying concepts together.** Finding 3 ties every agent turn to the new
path. Finding 4 ties a cost feature to refreshed data.

**Does the plan still meet the goal?** Yes. Every recommendation keeps
both parts of the design. Finding 2 delays the function form and does not
remove it.
