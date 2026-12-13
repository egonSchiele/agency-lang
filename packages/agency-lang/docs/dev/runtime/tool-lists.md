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
| In the catalog only | Declared hidden. The model cannot see or call it |

Agency passes smoltalk every offered tool in `tools` and the catalog in
`hiddenTools`. smoltalk decides how to send them. A model that cannot
switch tools gets `tools` as ordinary tools, and the catalog and every
switch are ignored. Only Anthropic can switch tools today
(`supportsHiddenTools` in smoltalk).

### Reading the catalog

`readHiddenCatalog` in `lib/runtime/hiddenTools.ts` calls the function at
the start of `runToolLoop`, on every entry, a resume included. The result
is never saved.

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

Before each request, `sendRequest` calls `syncShownTools`. It compares the
tools that are on with the offered tools that are in the catalog, and puts
the difference on the last message that can carry it: a user message or a
tool result with no expiry. A message that expires would take its change
with it. The message is replaced with a copy, because threads share
message instances, and a change it already carries is combined with the
new one.

Rules that follow from this:

- **It is safe to run twice.** A request sent again after a guard trip or
  a resume finds the names already on.
- **A request that offers nothing records nothing.** At the round cap, and
  in a call with no `tools:`, a "switch everything off" would stay in the
  thread for the next call to undo.
- **A removed tool switches off by itself.** It leaves the offered list.
- **A dropped carrier is repaired by the next request.** When compaction
  removes the message that switched a tool on, the thread no longer says
  it is on, and the next request switches it on again. A stored list would
  disagree with the provider here.
- **A handoff on the caller's thread changes the switches.** The coder's
  first request switches the coordinator's tools off and its own on, and
  the coordinator's next request switches them back. Neither misses the
  cache on Anthropic.

### The warning

When a thread has a catalog and the call's model cannot use it, the loop
logs one `hiddenToolsUnused` warning per `llm()` call, in a step of its
own so a resume does not log it twice. Without it, the cache miss a
changed tool list causes on such a model has no sign.
