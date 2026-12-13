# A tool list that can change during a call, and hidden tools

Status: design, agreed in conversation with the owner on 2026-12-12. Nothing
is built.

This replaces `2026-12-12-offer-tools-design.md` in this folder. That spec
proposed a function named `offerTools`. The design below does not have it.
Delete the old spec when this one is accepted.

Read "Misunderstandings and their corrections" near the end before you
change anything here. Each item is a wrong idea that came up while this was
designed, and the owner had to correct most of them by hand.

## Words used in this document

- **Tool.** An Agency function that a model can call. Functions and tools
  are the same thing in Agency.
- **`llm()` call.** One call of the `llm` function in Agency code.
- **Request.** One HTTP request to a model provider. One `llm()` call sends
  several requests when the model calls tools.
- **Tool loop.** The code that runs one `llm()` call. It sends a request,
  runs the tools the model asked for, and sends the next request. It lives
  in `lib/runtime/prompt.ts`.
- **Round.** One pass of the tool loop: the model's tool calls, and the
  request that follows them.
- **Thread.** One conversation's list of messages. It is a `MessageThread`
  (`lib/runtime/state/messageThread.ts`). `thread { }` starts an empty one.
  `subthread { }` starts one with a copy of the parent's messages. Each
  `llm()` call appends to the active thread. A thread holds no tools today.
- **Checkpoint.** The saved state of a running program: the call stack, the
  local variables, the global variables, and the threads. A program that
  pauses on an interrupt resumes from its checkpoint.
- **Prompt cache.** A provider keeps the start of a request it has seen
  before and charges much less to read it again. The start has to match
  byte for byte.
- **Jev.** A decision model. It answers yes/no and multiple-choice questions
  in a few hundred milliseconds and writes no text. Perry and `agency agent`
  use it as a router.
- **Perry.** The owner's chat app, at `/Users/adityabhargava/perry`. It runs
  Agency's agents.
- **Tool pack.** A named group of tools in Perry, such as Machines. A pack
  is not a tool.

## The problems

### 1. A model can only call the tools its `llm()` call started with

The tool loop builds the tool list once, at `lib/runtime/prompt.ts:253`,
and sends the same list with every request. Two places suffer from this.

`learn` has to be a handoff. `learnFromFile` in
`stdlib/agents/lib/learnTool.agency` learns new functions, then starts a
second `llm()` call with the longer list, then calls `endTurn()`. That
costs an extra call. Every brain that offers `learn` also has to pass in a
function that builds its options (`optionsFor`), so the second call gets
the same settings.

A subagent cannot reach a tool its caller has. In Perry, the user said "now
run `env | grep GITHUB`". The model had used `runOn` earlier in the chat
and called it again. The loop answered `Error: No handler found for tool
call runOn`, twice.

### 2. Perry sends 47 tools with every request

Perry's Generalist brain sends 47 tool definitions on every call. That is
about 45,000 characters (`/Users/adityabhargava/perry/docs/dev/context-budget.md`).
The doc lists it as over budget with no fix planned. Most of those tools
are not used in most turns.

### 3. Changing the tool list is expensive

A provider reads a request in this order:

```
tools  →  system prompt  →  messages
```

The cache matches from the start. When one tool is added, removed, or
moved, everything after it is read at full price. Anthropic's caching
reference says: "adding, removing, or reordering a tool invalidates the
entire cache." `docs/dev/llm/smoltalk.md` says every provider matches by
exact prefix.

Here is what one change costs on a chat with 100,000 tokens of history, on
Opus 5.5:

| | Price per million tokens | Cost of that request's input |
|---|---|---|
| Cache hit | $0.20 | $0.02 |
| Miss, then written to the cache again | $5.00 | $0.50 |

The miss happens once for each change to the list. It does not repeat on
later requests.

The newest Anthropic and OpenAI models also drop the model's earlier
reasoning after a change to the tools. `docs/dev/llm/smoltalk.md` records
this as an open issue, Linear ADI-294.

So a design that lets the tool list change has to say how it avoids this
cost.

## What providers offer: hidden tools

Anthropic, OpenAI, Google, and OpenRouter each let a request carry tools
that the model cannot see yet.

```json
"tools": [
  { "name": "read",  "description": "...", "input_schema": {} },
  { "name": "runOn", "description": "...", "input_schema": {}, "defer_loading": true }
]
```

`runOn` is in the request. The model does not see it and cannot call it.
Anthropic calls this a deferred tool. This document calls it a hidden tool.

A later message in the conversation switches a hidden tool on:

```json
{ "role": "system", "content": [
  { "type": "tool_addition", "tool": { "type": "tool_reference", "name": "runOn" } }
]}
```

The start of the request did not change, so the cache still matches. A
matching `tool_removal` block switches the tool off again.

### What was measured

Every row below is a real request to Anthropic, on Haiku 5.5, made on
2026-12-12. The scripts were throwaway files in a scratch folder. The
shapes of the requests are in "Appendix: the test requests".

| Test | Result |
|---|---|
| A hidden tool that is never switched on | The model said it has no such tool |
| A switch-on message after the user's message | The model called the tool in its first reply. The cache was read in full |
| The same history on the next request | The tool was still on. The cache was read in full |
| A switch-off message, then a question that needs the tool | The model said the tool is no longer available. The cache was read in full |
| A switch-on message after a tool result, in the middle of a tool loop | The model called the tool in its next reply. The cache was read in full |
| A tool result that names a hidden tool (`tool_reference`) | The model called the tool on the next round |
| The hidden list grows from 12 tools to 24 between requests | The cache was read in full |
| The hidden list changes to a different 12 tools | The cache was read in full |
| The hidden list goes from 12 tools to none | The cache missed |
| The history holds a call to a hidden tool that was never switched on | The request was accepted |

Size and time, with every tool sent as a hidden tool:

| Hidden tools | Request size | Time per request | Input tokens billed |
|---|---|---|---|
| None | 199 bytes | 0.6 to 0.9 s | 568 |
| The 23 files in `learnable-tools.md` (186 tools) | 105 KB | 0.55 to 0.67 s | 661 |
| Every exported stdlib function (1,408 tools) | 3.7 MB | 1.5 to 2.0 s | 661 |

What these show:

- A hidden tool takes no context. Having any hidden tools at all costs 93
  input tokens, whatever their number.
- The learnable set adds no time that could be measured. The whole stdlib
  adds about one second to every request, and most of those 1,408 functions
  are helpers nobody would offer to a model.
- Loading all 121 compiled stdlib modules took 1.5 seconds in one process.
- The provider keeps nothing between requests. Every request carries every
  hidden tool's full definition.

### Which providers have it

| Provider | Hidden tools | A message that switches a tool on |
|---|---|---|
| Anthropic | Stable, on every current model and platform | Yes. Beta header `mid-conversation-tool-changes-2026-07-01`. Not on Sonnet 5. Not on Microsoft Foundry |
| OpenAI | gpt-5.4 and later, Responses API only | The docs mention an `additional_tools` input item. Not tried |
| Google | Preview, Interactions API, Gemini 3.6 and later | Unknown |
| OpenRouter | Beta. Its page says it works "on any model and any provider" | Its page describes none |
| Local models | No | No |

Two things differ on OpenAI and Google. A hidden function's name and
description stay visible to the model, and only its parameters are hidden.
So hidden tools cost some context there. The Google row comes from Google's
announcement post and from secondary coverage, because no official
reference page was found.

smoltalk supports both of OpenAI's APIs (owner, 2026-12-12).

## The design

### The rule everything else follows

**The `tools:` argument of an `llm()` call is the whole truth about what
that call offers.** The model can call a tool only if the tool is in that
list for that call. Nothing else offers a tool.

The design has two parts. Each stands on its own.

1. `tools:` accepts a function, and the loop asks it for the list again
   after every round.
2. `setHiddenTools` tells the runtime which tools may turn up in `tools:`
   later, so the runtime can add them without a cache miss.

### Part 1: `tools:` accepts a function

Today:

```ts
const reply = llm(prompt, tools: [read, write, learn])
```

New:

```ts
def brainTools(settings: AgentSettings, extraTools: any[]): any[] {
  return [...coordinatorTools(settings), ...extraTools, ...getGeneratedTools()]
}

const reply = llm(prompt, tools: brainTools.partial(settings: settings, extraTools: extraTools))
```

The array form stays and behaves as it does today.

Agency has no lambdas, so the list function is a named `def`. Settings are
bound with `.partial(...)`.

**When the loop calls the function.** It calls it at two points:

1. Before the first request, where `prompt.ts:253` reads the array today.
2. After each round's tool calls have all finished, before the next
   request, where `prompt.ts:1660` filters removed tools today.

So if `learn` records a new tool during round 2, the function returns a
longer list for round 3.

**How the loop calls it.** It calls it the way it calls a tool: on a branch
stack, through `pr.parallel` with one child. A plain `pr.step` would lose
state when the list function pauses on an interrupt. Here is why:

1. A compiled function saves its checkpoint at the `interrupt` line, then
   releases its frame as it returns (`lib/backends/typescriptBuilder.ts:2701`).
2. `pr.step` then makes a second checkpoint and replaces the first
   (`bailOut` in `lib/runtime/promptRunner.ts`). By then the function's
   frame is gone.
3. A branch keeps the first checkpoint, and the saved state uses it
   (`lib/runtime/state/stateStack.ts:307`). Tool calls already pause and
   resume this way (`docs/dev/runtime/concurrent-interrupts.md`, "the leaf
   checkpoint").

**The loop saves the result on its own frame.** A step's return value does
not survive a resume (`docs/dev/agents/promptRunner.md`), so the list goes
into the loop's saved locals. Function values in a frame already survive a
checkpoint. Tools built by `learn` do too: `FunctionRefReviver`
(`lib/runtime/revivers/functionRefReviver.ts`) saves and restores the
`created` field.

Because the list is saved, a resume never calls the list function again
for a round that already has its list. A list function that read a file
does not read it again.

**A round's calls use the list their request was sent with.** `handlerFor`
at `prompt.ts:1206` already looks tools up in a list that does not change
during a round, for this reason. The saved list plays that part. The next
list is computed only after every call in the round has finished.

**The list function runs on an empty thread,** as a tool does
(`invokeOnFreshThreadStore` in `lib/runtime/toolInvocation.ts`). Otherwise
an `llm()` call inside it would write into the conversation between a tool
call and its result, and providers reject that.

**An interrupt inside the list function works.** The caller's handlers are
all consulted, because the branch is a child of the `llm()` call's stack.
If no handler answers, the run pauses. The resume continues the list
function from its `interrupt` line.

**The same checks run on every new list** as run today at the start:
`validateForLLM`, unique names, and the schema size warning
(`prompt.ts:266-291`). The size warning already fires once per tool name.

**A tool the loop removed stays removed.** The loop removes a tool after
repeated failures or rejections (`removedTools`). That filter applies to
whatever the list function returns.

### Part 2: `setHiddenTools`

```ts
import { setHiddenTools } from "std::thread"

def perryCatalog(): any[] {
  return [...machineTools(), ...githubTools(), ...weatherTools(), ...getGeneratedTools()]
}

setHiddenTools(perryCatalog)
```

**What it means.** "These tools may turn up in `tools:` on this thread
later. Declare them to the provider now." It changes cost and nothing else.
A hidden tool that is not in `tools:` cannot be called.

**It takes the function, without parentheses.**

```ts
setHiddenTools(perryCatalog())   // wrong: hands over 500 tools
setHiddenTools(perryCatalog)     // right: hands over one function
```

With the parentheses, the runtime would have to keep all 500 function
references, and they would go into every checkpoint. A saved function
reference holds its name, its module, and its whole description
(`serialize` in `functionRefReviver.ts`), so 500 of them is hundreds of
kilobytes. A trace saves a checkpoint at every step. The compiler would
also save the list a second time, because it moves a call inside an
argument onto its own line and stores the result in the frame
(`docs/dev/compiler/hoist-calls.md`). The type checker should refuse the
array form.

**It belongs to the thread.** Every `llm()` call on that thread declares
the same hidden tools. This is the right home because the switch-on
messages live in the thread's history. A coder that works on the
coordinator's thread then always has the tools those messages name. A
subthread copies its parent's messages, so it copies the hidden-tools
function too.

**The runtime calls the function when an `llm()` call starts, again after
a resume, and again after each round when `tools:` is a function.** The
call after each round matters for a tool learned in the middle of a call:
without it the catalog would not hold the new tool, and the tool would go
to the front of the request. The result is kept in memory and is never
saved. A list that is not saved cannot pause partway, so the hidden-tools
function may not raise an interrupt. The runtime refuses a result that
carries one. The plan leaves out a compile-time check for this.

**It must be a named function.** A block written at the call cannot be
kept on a thread, because a saved block does not survive a resume in a
new process.

**Calling it again replaces the function.** Calling it after the thread
already has messages is fine: the measurements above show that a changed
hidden list keeps the cache.

**Names are unique across the visible and hidden lists.** A hidden tool
and a different visible tool with the same name is an error, raised where
duplicate names are raised today.

### What the runtime sends

For each request, the runtime has two lists: what `tools:` gave, and what
the thread's hidden-tools function gave. It sorts each tool by name:

| The tool is | What goes to the provider |
|---|---|
| In `tools:`, not in the hidden list | At the front of the request, as today |
| In `tools:` and in the hidden list | Declared hidden, and switched on by a message in the conversation |
| In the hidden list only | Declared hidden. The model cannot see it or call it |

**The thread keeps the names that are switched on.** Before each request,
the runtime compares that list with the second row of the table. For each
difference it appends one entry to the thread: these tools on, these tools
off. Then it updates the list of names. The entry stays in the thread, so
later requests send the same history and the cache keeps matching.

Example. The thread has `runOn` switched on. A later `llm()` call on the
same thread leaves `runOn` out of `tools:`. The runtime appends an entry
that switches `runOn` off. The model can no longer call it.

**The entry is in Agency's own format.** smoltalk writes it in each
provider's form. A Perry user can change models in the middle of a chat,
and the next provider has to be able to read the thread.

**On a provider without hidden tools,** smoltalk ignores the entries and
puts every tool from `tools:` at the front. A change to the list is then a
plain change, with one cache miss. The owner accepted that cost
(2026-12-12). A local model pays in time, because it reads the whole prompt
again.

The same Agency code runs on every provider. Nothing in the program
branches on the provider.

**A tool the loop removes** is switched off the same way, when it is a
hidden tool. Today a removal changes the front list and misses the cache.

### What the design leaves out, on purpose

- **No function that "shows" or "offers" a tool outside `tools:`.** An
  earlier draft had `showTools`. It was a second, hidden way to offer
  tools, and the owner rejected it.
- **No search tool.** The runtime adds no tool that lets the model search
  the hidden list, on any provider. The provider's own search tool is not
  sent either. A program that wants the model to ask for tools writes an
  ordinary tool that changes what its list function returns.
- **A call to a hidden tool that is not in `tools:` is refused,** as any
  call to an unknown tool is today.
- **A thread does not offer tools.** `setHiddenTools` is on the thread, and
  it only declares.

## Worked examples

### 1. A harness adds a pack before the call

This is the owner's example, and it is the shape Perry would use.

```ts
let pickedTools: any[] = []

def llmTools(): any[] {
  return [...coreTools(), ...pickedTools]
}

node main(message: string) {
  setHiddenTools(perryCatalog)
  const picked = pickPacks(message)
  for (pack in picked) {
    pickedTools = [...pickedTools, ...packTools(pack)]
  }
  const reply = llm(message, tools: llmTools)
  return reply
}
```

`pickPacks` asks Jev and answers `["machines"]`. `packTools("machines")`
returns `runOn`, `startMachine`, and the rest. `perryCatalog` returns them
too.

The first request on Anthropic:

```
tools:     the core tools           at the front
           runOn, startMachine, …   hidden
messages:  user: "start a Linux machine and install postgres on it"
           entry: switch on runOn, startMachine, …
```

The model can call `startMachine` in its first reply. On the next turn
`pickedTools` still holds the pack, the names are already on, and no entry
is added.

### 2. `learn` as a plain tool

```ts
def learnFromFile(file: string, names: string[]): Result<string> {
  """
  Gain new tools from an Agency file. Find the file and the names of its
  exported functions first, with grep or the list of learnable tools.

  @param file - The path of the Agency file, as grep or the list printed it
  @param names - The exported functions to learn, at least one
  """
  const source = _learnSource(file, getAgentCwd())?
  const learned = learnSessionTools(source, names, "", offeredNames())?
  return success("Learned ${learned.join(", ")}. You can call them now.")
}
```

`learnSessionTools` records the tools in the module's global, as it does
today. The brain's list function already ends with `...getGeneratedTools()`,
so the list for the next round holds them.

The second `llm()` call, `endTurn()`, and the `optionsFor` plumbing all go.
`learn` still needs the names already in use, to refuse a clash before it
learns. `offeredNames()` above stands for that: the brain binds its own
list function into `learn` with `.partial`, and `learn` calls it for the
names.

If the hidden-tools function also includes `getGeneratedTools()`, the new
tool is hidden and switched on, and the cache holds. This works because
the runtime calls the hidden-tools function again after each round. If the
function does not include the learned tools, the new tool goes to the
front, with one miss.

`learn` also refuses a name that is already in the hidden catalog. A
learned tool is a new function, so it would clash with the catalog's tool
of the same name.

### 3. A pause in the middle of a round

1. Round 3's request went out with five tools. The loop saved that list.
2. The model calls `deploy`, and `deploy` raises an interrupt that no
   handler answers. The run pauses.
3. The user approves an hour later, in another process.
4. The loop starts again from the top and skips the steps it finished. It
   reads the saved list for round 3. It does not call the list function.
5. `deploy` continues from its `interrupt` line.
6. After round 3, the loop calls the list function for round 4.

### 4. The same program on a local model

`setHiddenTools` sends nothing. The request carries the core tools and the
picked pack's tools at the front. When the picked packs change on a later
turn, the front list changes, and the model reads the whole prompt again.

## Changes in smoltalk

smoltalk is the library every model request goes through
(`/Users/adityabhargava/smoltalk`). It needs these, in its own plan:

1. **A second tool list on a request,** for hidden tools.
2. **A thread entry that says "these tools on, these off",** kept in the
   message history and sent back unchanged.
3. **A fact for each model in the registry:** whether it has hidden tools,
   and whether it has a message that switches one on.
4. **The Anthropic client** marks hidden tools `defer_loading`, sends the
   beta header, and writes each entry as a `role: "system"` message in
   `messages[]` holding `tool_addition` or `tool_removal` blocks. Today the
   client joins every system message into the top-level `system` field
   (`packages/smoltalk/lib/clients/anthropic.ts:392-399`), so this entry
   needs a path that leaves it in place. Anthropic requires the message to
   follow a user message, and to be last or followed by an assistant
   message. A tool result is a user message, so the place after a round's
   tool results is valid, and the test above confirms it.
5. **The fallback:** a client with no hidden tools puts every offered tool
   at the front and drops the entries.
6. **Edge cases to handle:**
   - Anthropic refuses a request where every tool is hidden. When nothing
     is at the front, send the switched-on tools at the front instead.
   - An entry that names a tool this request does not declare has to be
     left out. Anthropic answers a reference to a missing tool with a 400.
   - Going from some hidden tools to none misses the cache once.
   - The cache mark goes on the last front tool. Anthropic refuses a cache
     mark on a hidden tool.

OpenAI, Google, and OpenRouter can follow Anthropic. Until each has a
message that switches a tool on, it uses the fallback.

## Changes in Agency

- `stdlib/thread.agency`: `setHiddenTools`, with its docstring.
- `lib/stdlib/thread.ts`: its backing function.
- `lib/runtime/state/messageThread.ts`: the hidden-tools function and the
  switched-on names on a thread, saved and restored, and copied to a
  subthread.
- `lib/runtime/prompt.ts`: the list function's two call sites, the saved
  list, the comparison with the hidden list, and the entries.
- `lib/runtime/loopFrame.ts`: the saved list. `initLoopFrame` calls
  `tools.map` at line 25 to save names for the debugger, which throws when
  `tools` is a function. The saved names come from the saved list and are
  updated each round.
- `lib/runtime/llmClient.ts`: pass both lists to smoltalk (`toSmolConfig`).
- `lib/typeChecker/builtins.ts:172`: `tools` is typed as an array today. It
  also accepts a function that returns one.
- The type checker: refuse an array passed to `setHiddenTools`, and refuse
  a hidden-tools function that can raise an interrupt.
- `stdlib/agents/lib/learnTool.agency`: `learn` as a plain tool, and the
  brains that offer it.
- The deterministic test client: it has to treat a switched-on hidden tool
  as offered, so tests behave the same as a real provider.
- Statelog: one event per entry, with the names switched on and off.
- Docs: the guide page that covers tools, and a new dev doc for this
  feature with a line in the index in `packages/agency-lang/CLAUDE.md`.

### One cost of the function form

Static analysis sees less.

```ts
llm(prompt, tools: [read, write])   // the compiler knows this can raise std::read and std::write
llm(prompt, tools: myTools)         // the compiler sees only what myTools raises in its own body
```

`functionRefsInArgs` in `lib/typeChecker/interruptAnalysis.ts` counts
functions written inside a call's arguments. It does not look at what a
function returns. So `agency policy gen` and the unhandled-effect warning
miss `read` and `write` in the second form.

The brains already have this gap, because they build their lists inside
`coordinatorOptions` and `simpleOptions`. A program that passes a plain
array keeps full analysis.

## How Perry would use this

This section is context. It is separate work in Perry's repository.

**The hidden list.** The learnable stdlib files, the user's own tools, and
the tools of every pack that can be used now. `packUnavailable` in
`src/agency/packs.agency` already says which packs cannot. Whether the
Chats pack belongs in the list is open: `docs/dev/brains.md` calls it
"something to turn on, not a default".

**What enabling a pack means.** Its tools go into the list that `tools:`
returns. Nothing else. A pack is a group of tools.

**A Jev check for packs.** Before the brain runs, in the same place as the
Jev router, Perry asks Jev which groups would help with the user's message.

- Ask about groups, one yes/no question each: the 13 packs and the 23
  learnable files, about 50 in all. Agency sends up to 64 questions in one
  request (`lib/runtime/decision/collector.ts:21`). Asking about 186 single
  tools would take three requests.
- Each question carries the group's one-line description. The router doc
  found that bare names made Jev overconfident.
- A group is added only above a confidence threshold. The router uses 0.7,
  chosen from 60 logged turns. This threshold needs the same measurement.
- The latest message alone may not be enough. "now run `env | grep
  GITHUB`" does not say where. Sending the last two user messages and the
  last reply as text is one option. Tool results stay out, because a
  decision call can go to a different provider.
- On a provider without hidden tools, removing a pack costs a second miss,
  so a pack that was added stays for the chat.

**The router.** The router tells Jev what the coordinator can do by naming
its tools, and it reads the first 30 names (`MAX_TOOL_NAMES` in
`stdlib/agents/brains/coordinator/router.agency`). Perry's Generalist has
47 tools, and `src/agency/brainTools.agency` puts most packs after the
30th name. Machines is twelfth of thirteen packs. So Jev likely never saw
`runOn`, and it sent the message to the coder, whose description says
"running commands". The log of that turn was not read, so this cause is
likely and not confirmed.

The owner wants the router told which tools or packs the coordinator has.
The router doc says not to reword its question without measuring again.
Replaying the failed turn is the test.

**Things a pack carries besides tools.** A pack can have rules text
(`MACHINES_RULES`) and setup (Memory pushes its index). When a pack's tools
are added in the middle of a chat, its rules have to be sent too.

**Subagents on their own threads.** A subagent called as an ordinary tool
starts on an empty thread, so the main thread's hidden tools do not reach
it. The coder works on the coordinator's thread and is covered. The coder
also has a slot for extra tools, `settings.coderTools`
(`stdlib/agents/brains/coordinator/code.agency:112`). The researcher has no
such slot.

## Misunderstandings and their corrections

Each of these was said during the design conversation and was wrong. They
are here so that nobody has to work through them again.

1. **Wrong:** "After a resume, the list function reads its file again, so
   the list can differ." **Right:** a resume skips every statement that
   finished and reads its result back from the saved frame. A function that
   read a file has the text already.

2. **Wrong:** "A tool that removes a tool in the same round can leave an
   approved call with no tool to run." **Right:** the loop saves each
   round's list on its frame. A round's calls use the list their request
   was sent with.

3. **Wrong:** "The list function must not raise an interrupt." **Right:**
   it can. The loop has to call it on a branch, as it calls a tool, because
   that is how a paused function's frame gets into the saved state. A plain
   step would lose it. The hidden-tools function is the one that may not
   raise an interrupt, and the reason is that its result is never saved.

4. **Wrong:** an option named C, "A on top, B underneath". It meant the
   function form of `tools:` plus a helper, and `learn` with
   `getGeneratedTools()` is already that pair. It was never a separate
   option.

5. **Wrong:** the first spec's `offerTools`, a function that lets a tool
   add tools to the call that called it. It could only add, only from
   inside a tool, and it needed a second function to keep tools for the
   next turn. **Right:** `tools:` takes a function, and what the function
   returns is the list.

6. **Wrong:** "Searching 500 tools with Jev means about 20 more calls for
   each message." **Right:** ask about groups. About 50 packs and files fit
   in one request, which costs about $0.0001.

7. **Wrong:** the first spec's "adding at the end keeps every later
   request cacheable", which treated a list change as cheap. **Right:**
   every change to the visible list is one full cache miss, on every
   provider.

8. **Wrong:** "There is no way to change the tools in the middle of a
   conversation." **Right:** hidden tools and the switch messages do
   exactly that, and they were found only after the owner asked.

9. **Wrong:** reading "$5 versus $0.20" as the cost of a request.
   **Right:** those are prices per million tokens. On a 100,000-token chat
   a miss costs $0.50 and a hit costs $0.02.

10. **Wrong:** "`setHiddenTools` sends the tools to the provider once, and
    Agency then has to remember them." **Right:** the provider keeps
    nothing. Every request carries every hidden tool. Agency calls the
    hidden-tools function to get them.

11. **Wrong:** "A function like `setHiddenTools` has to keep its value, so
    the checkpoint gets huge." **Right:** that is true only when it is
    given the list. Given the function, it keeps one small reference.

12. **Wrong:** "Hidden tools should be an argument of `llm()`, because a
    thread holds no tools." **Right:** the thread is the better home. The
    switch messages live in the thread, so every call on the thread needs
    the same hidden tools.

13. **Wrong:** a function named `showTools` that switches a hidden tool on.
    It made tools callable that were not in `tools:`. **Right:** showing a
    tool and offering a tool are the same thing, and `tools:` is the only
    place a tool is offered. The runtime works out the switch messages from
    `tools:` and the hidden list. The program does nothing special.

14. **Wrong:** "If the model calls a hidden tool by name, run it and switch
    it on." **Right:** a tool that is not in `tools:` is not offered. The
    call is refused, as today.

15. **Wrong:** "On a provider with no hidden tools, Agency supplies its own
    search tool." **Right:** there is no search in this design, on any
    provider. On such a provider the tool goes to the front of the list.

16. **Wrong:** "The function form of `tools:` is separate work, and nothing
    in Perry's plan needs it." **Right:** it is how a tool that `learn`
    adds reaches the model in the middle of a call, and how the harness
    adds a pack.

17. **Wrong:** "Hidden tools work for every provider, local models
    included." **Right:** `setHiddenTools` is safe to call on every
    provider. Local models have no hidden tools and always use the
    fallback.

18. **Wrong:** "Google and OpenRouter do not support this." **Right:** both
    do, in preview or beta. See the provider table.

19. **Wrong:** "Give the turn's packs to whichever agent takes the turn",
    said without its cost. **Right:** with plain lists that is one cache
    miss for each agent whose list changes. With hidden tools it is none.

20. **Wrong:** "The tool list should change only at the start of a turn,
    and a pack is never removed, to bound the cost." **Right:** those were
    rules for plain lists. With hidden tools the list can change at any
    round, and a tool can be switched off, with no miss. The rules still
    describe good behavior on a provider with no hidden tools.

## Not verified

- **A function reference on a thread surviving a checkpoint.** The facts a
  thread carries today are plain values (`toJSON` in `messageThread.ts`).
- **Switching on with OpenAI, Google, or OpenRouter.** Only Anthropic was
  tested.
- **Other Anthropic models.** Every test ran on Haiku 5.5.
- **A switch entry that names a tool the request does not declare.** The
  400 is known for `tool_reference` in a tool result. It was not tried for
  `tool_addition`.
- **The loop calling a function that is not a tool on a branch.** Tool
  calls pause and resume that way today. No test does it for another kind
  of function.
- **Time and size from a slow connection.** The timings came from one
  machine.
- **Smaller caches.** Anthropic's cache has a minimum size, and the test
  prompt was 11,600 tokens.

## Decisions that are mine and still need the owner's yes

1. **A list function that returns a failure ends the `llm()` call with
   that failure.** A rejected interrupt inside it is a failure too. The
   other choice is to keep the previous round's list.
2. **The first request also uses the switch message** for a tool that is
   in both lists, so the front of the request never depends on which
   hidden tools are in use.
3. **`setHiddenTools` lives in `std::thread`.**
4. **Calling `setHiddenTools` again replaces the function.** It does not
   add to it.

## Tests

- A list function whose result grows after a round: the next request
  carries the new tool, and the model's call to it runs.
- The same with an interrupt later in the round, saved and resumed in a
  new process: the round's list is the saved one, and the list function is
  not called again for that round.
- A list function that raises an interrupt: the run pauses, and the resume
  continues the function from that line.
- A list with a duplicate name, a value that is not a function, and a
  function the model cannot call: each refused as today.
- `setHiddenTools` given an array: a type error.
- A hidden-tools function that can raise an interrupt: a type error.
- A tool in both lists: sent hidden, with one switch-on entry, and no
  second entry on the next request.
- A tool that leaves `tools:`: one switch-off entry.
- A tool in the hidden list only: a call to it is refused.
- A subthread: it has its parent's hidden tools.
- A checkpoint taken during a call with 200 hidden tools: its size is
  close to one taken with none.
- A client with no hidden tools: every offered tool is at the front, and
  no entry is sent.
- `learn` as a plain tool: the learned tool is callable in the same
  `llm()` call.
- Against a real provider, where a key is present: the cache is read in
  full across a switch-on.

## Appendix: the test requests

These are the shapes that produced the table under "What was measured".
Each used `claude-haiku-5-5` and the `2023-06-01` API version.

The tools in every test:

```json
[
  { "name": "ping", "description": "Reply to a ping.",
    "input_schema": { "type": "object", "properties": {} } },
  { "name": "get_weather", "description": "Get the current weather for a city.",
    "input_schema": { "type": "object", "properties": { "city": { "type": "string" } },
                      "required": ["city"] },
    "defer_loading": true }
]
```

Switch on, with the header `anthropic-beta: mid-conversation-tool-changes-2026-07-01`:

```json
"messages": [
  { "role": "user", "content": "What is the weather in Paris right now?" },
  { "role": "system", "content": [
    { "type": "tool_addition", "tool": { "type": "tool_reference", "name": "get_weather" } } ] }
]
```

Switch off: the same message with `tool_removal` in place of
`tool_addition`, after a later user message.

Switch on in the middle of a tool loop: the same `tool_addition` message,
placed after the user message that holds a `tool_result`.

Switch on from a tool result, with no beta header:

```json
{ "role": "user", "content": [
  { "type": "tool_result", "tool_use_id": "toolu_…",
    "content": [ { "type": "tool_reference", "tool_name": "get_weather" } ] } ] }
```

The cache tests used a system prompt of about 11,600 tokens with a cache
mark on it, and read `usage.cache_read_input_tokens` from each reply.

The size test built a definition for every exported function in the
compiled stdlib and sent them all with `defer_loading: true`, beside
Anthropic's `tool_search_tool_bm25_20251119` tool.

## Sources

- Tool search tool, Anthropic: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- Tool use with prompt caching, Anthropic: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
- Tool search, OpenAI: https://developers.openai.com/api/docs/guides/tools-tool-search.md
- Tool search, OpenRouter: https://openrouter.ai/docs/guides/features/server-tools/tool-search.md
- Introducing Tool Retrieval in the Gemini API, Google: https://blog.google/innovation-and-ai/technology/developers-tools/gemini-api-tool-retrieval/
