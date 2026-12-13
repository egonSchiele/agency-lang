# Tool lists and hidden tools

An `llm()` call's `tools:` is the whole truth about what the call offers.
The model can call a tool only if the tool is in that list. Hidden tools,
declared with `setHiddenTools`, change what a request costs and nothing
else.

## The checks every list gets

`checkToolList` in `lib/runtime/toolList.ts` checks a list before any
request carries it:

1. Every entry is an Agency function, or a `TypeError` names what it got.
2. Tools the loop removed after repeated failures or rejections
   (`removedTools`) are left out of what is offered, and kept in `all`. A
   call that started before the removal still finds its handler.
3. `validateForLLM` runs on each offered function.
4. No two definitions share a name (`assertUniqueToolNames`).

The schema size warning stays in `prompt.ts`, because it needs the
context and the logger.

`useToolList` in `runToolLoop` is the only place the loop's three list
values are set: every function in the list (`handlerFor` looks calls up
here), the functions still offered, and the definitions sent. It runs the
checks above, the size warning, and the check against the hidden catalog
below. It runs at entry, after each round (so a tool removed during the
round leaves what is offered), and when a new list comes in.

## `tools:` as a function

```ts
def myTools(): any[] {
  return [read, ...learnTools(), ...getGeneratedTools()]
}

node main() {
  const reply = llm("What is the weather in Oslo?", tools: myTools)
  return reply
}
```

The loop calls the function before the first request and after every
round, so a tool `learn` adds in round 2 is offered from round 3. A
function with parameters is bound first, with `.partial(...)`. The list
form is unchanged.

**The call is on a branch.** The function can raise an interrupt, and a
branch is how a paused function's frame gets into the saved state
(`callOnBranch` in `lib/runtime/branchCall.ts`). The call runs on an
empty thread, so an `llm()` call inside it stays out of the
conversation. It is not wrapped in a step: a step whose body returns
interrupts makes a checkpoint of its own, beside the one `runBatch`
makes for the same pause. The tool batch is called the same way. The
saved list is what says the call finished.

`runBatch` removes every branch on the frame when a batch succeeds, so
the call is made only when no other branch is live: before any tool has
run, and after every call of a round has finished. The other side of the
same rule: no batch may run again while the call's branch is live. So a
round's finished handoff batch is recorded (`finishedHandoffBatches`) and
skipped on a resume, as the first batch is (`finishedFirstBatches`).

**Two saved lists.** `self.toolList` is the list the current round's
request was sent with, and `self.nextToolList` is the next request's,
computed after a round. The request after the round sends the next list
and, once it has gone out, makes it current. The two exist because a
resume walks the current round's calls again, in plain code, and those
calls look up their handlers. Say round 3 finishes, round 4's list is
computed, and the guard gate before the next request pauses the run. On
the resume, round 3's calls must still find round 3's tools, even ones
round 4's list dropped.

At the round cap the next request offers no tools, so no next list is
made, and the current list stays.

**What the function may return.** A list of tools. A failure ends the
`llm()` call with that failure (`runnerState.toolListFailure`). Anything
else is a `TypeError` that names the function.

**Static analysis sees less.** The compiler counts the functions written
in a call's arguments (`functionRefsInArgs` in
`lib/typeChecker/interruptAnalysis.ts`). It does not look at what a
function returns. So `agency policy gen` and the unhandled-effect warning
do not see the tools a list function returns.

**Keep the order fixed.** A list that returns the same tools in another
order changes the front of the request and misses the cache.

**A tool can ask about its call.** `offeredToolNames()` and
`hiddenToolNames()` in `std::thread` return the names the innermost tool
call's request offered and the thread's hidden catalog held. The loop
records both on the call's branch stack (`recordToolCall` in
`lib/runtime/toolCallRecord.ts`). `learn` uses them to refuse a name that
is taken.

## Hidden tools

```ts
def catalog(): any[] {
  return [...machineTools(), ...githubTools()]
}

node main(message: string) {
  setHiddenTools(catalog)
  const reply = llm(message, tools: [read, ...machineTools()])
  return reply
}
```

`setHiddenTools` stores the function on the active thread, as
`MessageThread.hiddenToolsFunction`. A subthread copies it, and
`thread { }` starts with none. The thread is its home because the switch
messages live in the thread: every call on the thread needs the same
hidden tools for them to name.

It takes the function, not the list. A thread is in every checkpoint, and
a function is one small reference, where 500 tools would be hundreds of
kilobytes. `_setHiddenTools` refuses:

- a value that is not a function,
- a function with a required parameter that is not bound,
- an inline block. A saved block comes back from a checkpoint as a stub
  that throws when called (`reviveMiss` in `functionRefReviver.ts`). A
  block is bound again only when the statement that made it runs again,
  and the statement that called `setHiddenTools` finished long before.

### What each request sends

| The tool is | What the provider gets |
|---|---|
| In `tools:`, not in the catalog | At the front, as an ordinary tool |
| In `tools:` and in the catalog | Declared hidden, and switched on by a message |
| In the catalog only, never switched on | Declared hidden. The model cannot see or call it |
| In the catalog only, switched on earlier in the thread | Left out of the request, with its switch |

Agency passes smoltalk every offered tool in `tools`, and the catalog
without the tools of the last row in `hiddenTools`
(`declaredHiddenTools`). smoltalk decides how to send them. A model that cannot
switch tools gets `tools` as ordinary tools, and the catalog and every
switch are ignored. Only Anthropic can switch tools today
(`supportsHiddenTools` in smoltalk).

### Reading the catalog

`readHiddenCatalog` in `lib/runtime/hiddenTools.ts` calls the function at
the start of `runToolLoop`, on every entry, a resume included. When
`tools:` is a function, it is called again before each round's list, so a
tool the round learned is in the catalog and is sent hidden, not at the
front. The result is never saved.

- It is not a step, because nothing is saved to skip it with.
- It is not a branch. `runBatch` removes every branch on the frame when a
  batch succeeds, and on a resume the frame holds the branches of paused
  tool calls.
- A plain call is safe on a resume. Tool calls keep their frames on
  branches, so the loop's frame is the deepest saved frame on its stack,
  and the function is given a new frame.
- The function may not pause. A result with interrupts is an error that
  names the function, and so is a failure or a value that is not a list.
- It runs as a callback body runs (`run.activeCallbacks`). The debugger
  does not stop inside it, and an outside pause waits until it returns.
  A stop there has no step address a resume could come back to, and it
  would come back as an interrupt and fail the call.
- A call with no tools does not read the catalog. It could never use it.
- A catalog tool with the same name as a different offered function is an
  error. Two entries are the same function when they have the same
  registered name and module, so a `.partial()` or `.rename()` of a tool is
  the same tool.

### Which tools are on

The switches ride on messages. A user message or a tool result can carry a
`toolChange` (`{ added, removed }`), which says which hidden tools switch on
or off after it. There is no stored list: `shownToolNames` reads the
changes in the thread in order.

Before each request, `sendRequest` calls `syncShownTools`. It switches on
the offered tools that are in the catalog and are not on yet, by putting
the change on the last message that can carry it: a user message or a
tool result with no expiry. A message that expires would take its change
with it. The message is replaced with a copy, because threads share
message instances, and a change it already carries is combined with the
new one. `syncShownTools` never switches a tool off.

Rules that follow from this:

- **It is safe to run twice.** A request sent again after a guard trip or
  a resume finds the names already on.
- **A request that offers nothing records nothing.** At the round cap, and
  in a call with no `tools:`, there is nothing to switch on.
- **A tool that leaves the offered list is left out of the request.** The
  thread keeps its switch. smoltalk drops a name the request does not
  declare from the switch messages it sends (`changeForDeclared`), so the
  model sees neither the tool nor its description. When the tool is
  offered again it is declared again, and the old switch holds.
- **The tools nobody has switched on stay declared.** This keeps the
  hidden list from being empty. On Haiku 5.5, a hidden list that grows
  from 12 tools to 24, or changes to a different 12, keeps the cache. A
  hidden list that becomes empty misses it, because smoltalk sends a
  request with no hidden tools in plain mode. If every catalog tool is on
  and a call offers none of them, that request does go in plain mode.
- **A dropped carrier is repaired by the next request.** When compaction
  removes the message that switched a tool on, the thread no longer says
  it is on, and the next request switches it on again. A stored list would
  disagree with the provider here.
- **A handoff on the caller's thread leaves the caller's tools out.** The
  coder's request declares only the catalog tools it offers or that are
  not on yet, and switches its own on. The coordinator's next request
  declares its tools again and leaves the coder's out, so it reads its
  earlier requests from the cache. Switching the coordinator's tools off
  and on again instead would add their descriptions to the chat a second
  time: on Haiku 5.5, one hidden tool of about 1,400 tokens cost 1,848
  input tokens switched on, 1,876 switched on and off, and 3,274 switched
  on, off, and on.
- **Taking a tool away misses the cache once.** The earlier switch message
  is sent with one name fewer, so the provider reads the chat again from
  that message. Adding a tool is free.

### The warning

When a thread has a catalog and the call's model cannot use it, the loop
logs one `hiddenToolsUnused` warning per `llm()` call, in a step of its
own so a resume does not log it twice. Without it, the cache miss a
changed tool list causes on such a model has no sign.
