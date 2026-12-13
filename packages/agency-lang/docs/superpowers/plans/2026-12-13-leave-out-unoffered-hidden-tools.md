# Leave a hidden tool out of a request that does not offer it

## Summary

Today the runtime switches a hidden tool off when a call stops offering it. After a handoff, the caller switches the tool on again, and Anthropic then adds the tool's description to the chat a second time.

This plan changes one rule in the runtime. A request leaves out a hidden tool that it does not offer. The runtime no longer writes a "switch off" into the thread.

- The change is in `lib/runtime/hiddenTools.ts` and one call in `lib/runtime/prompt.ts`.
- smoltalk does not change.
- No Agency syntax or stdlib function changes.
- It needs an agency-lang release before Perry can use it. It can wait for the next release that is going out anyway.

## Background

### Hidden tools

A thread can declare hidden tools with `setHiddenTools`. On an Anthropic model that supports it, a request then has two kinds of tool:

```
tools: [
  codeAgent,                            // an ordinary tool
  showChart  (defer_loading: true),     // a hidden tool
]
messages: [
  "chart my sales",
  <switch on: showChart>,
]
```

The model cannot see `showChart` until a message switches it on. The switch adds the tool's description to the chat at that point. A tool added in the middle of a chat therefore costs no cache miss.

### The switches live on messages

A user message or a tool result can carry a `toolChange`:

```ts
{ added: ["showChart"], removed: [] }
```

Before each request, `syncShownTools` compares two lists. The first is the tools the thread says are on. The second is the tools this call offers that are also in the hidden catalog. It writes the difference onto the last message that can carry it.

### The problem

A handoff function continues its caller's conversation. `codeAgent` is one. Its `llm` call runs on the caller's thread, with its own `tools:`.

Here is a chat with three turns. `showChart` stands for the coordinator's hidden tools.

| Turn | Who answers | What `syncShownTools` writes |
| --- | --- | --- |
| 1 | coordinator | switch `showChart` on |
| 2 | coder | switch `showChart` off, because the coder does not offer it |
| 3 | coordinator | switch `showChart` on |

Switching a tool off gives no context back, because the description stays where it was added. Switching it on again adds the description again. I measured this on `claude-haiku-5-5` with one hidden tool whose description is about 1,400 tokens:

| Switches in the chat | Input tokens |
| --- | --- |
| on | 1,848 |
| on, off | 1,876 |
| on, off, on | 3,274 |
| on, off, on, off, on | 4,715 |

So each handoff followed by a turn for the caller adds the caller's hidden tool descriptions to the chat again. In Perry's Generalist that is 17 tools, about 3,500 tokens each time. They stay until a compaction.

`docs/dev/runtime/tool-lists.md` says of this case that "neither misses the cache". That is true, and it left out this cost.

## The change

A request declares a hidden tool only if one of these is true:

1. The call offers the tool.
2. The thread has never switched the tool on.

A tool that is on in the thread and not offered by this call is left out of the request. smoltalk already drops a name the request does not declare from the switch messages it sends (`changeForDeclared` in its Anthropic client). So the model sees neither the tool nor its description.

The thread is not changed. It still says the tool is on.

Here are the same three turns after the change:

| Turn | Who answers | What the request declares hidden | What is written into the thread |
| --- | --- | --- | --- |
| 1 | coordinator | `showChart` | switch `showChart` on |
| 2 | coder | nothing | nothing |
| 3 | coordinator | `showChart` | nothing, because the thread already says it is on |

### Why rule 2 keeps the tools that were never switched on

Rule 2 keeps the hidden list from being empty.

A hidden list that changes keeps the cache. A hidden list that becomes empty misses it. The spec measured this (`docs/superpowers/specs/2026-12-12-hidden-tools-design.md`):

| Test | Result |
| --- | --- |
| The hidden list grows from 12 tools to 24 between requests | The cache was read in full |
| The hidden list changes to a different 12 tools | The cache was read in full |
| The hidden list goes from 12 tools to none | The cache missed |

The third row misses because smoltalk sends a request with no hidden tools in plain mode, which is a different kind of request.

Without rule 2, a request would declare only the catalog tools its call offers. An agent that has not offered a catalog tool yet would declare none. Its first catalog tool would then move its requests from plain mode to hidden mode, and that request would miss the cache. With rule 2, the tools nobody has switched on stay declared, so the list is not empty.

One case still gives an empty list: every catalog tool is on, and a call offers none of them. That request goes in plain mode. For a handoff this costs nothing extra, because a handoff already reads the chat once.

### What it costs

- **A handoff still reads the chat once.** The callee's ordinary tools and system text differ from the caller's. That is the case today too.
- **Taking a tool away from an agent misses the cache once.** The earlier switch message is sent with one name fewer, so the provider reads the chat again from that message. Before hidden tools, removing a tool cost the same. Adding a tool stays free, and adding is the common case.

### Checked on Anthropic

I sent these requests to `claude-haiku-5-5` by hand, with a system text of about 10,000 tokens and the same hidden tool:

| Request | Read from cache | Written | 
| --- | --- | --- |
| 1. coordinator, switches the tool on | 0 | 11,756 |
| 1b. coordinator, next request | 10,356 | 1,408 |
| 2. coder, tool left out | 0 | 10,279 |
| 3. coordinator, after the coder | 11,764 | 15 |
| 4. coordinator, next request | 11,779 | 6 |

Request 3 reads everything the coordinator sent before the handoff, and the description is in the chat once. With today's rule, the same request wrote 2,843 tokens, which is the description a second time.

Request 2 reads nothing. That is the full read a handoff already costs.

## Code

### `lib/runtime/hiddenTools.ts`

`syncShownTools` only switches tools on. Its docstring changes with it:

```ts
/** Switch on the offered tools that are in the hidden catalog and are
 *  not on yet. It never switches a tool off: a tool the call does not
 *  offer is left out of the request (`declaredHiddenTools`). Returns true
 *  when it changed the thread. Safe to run twice for one request: the
 *  second run finds the names already on. */
export function syncShownTools(
  thread: MessageThread,
  offeredNames: string[],
  catalogNames: string[],
): boolean {
  const shown = shownToolNames(thread);
  const added = offeredNames.filter(
    (name) => catalogNames.includes(name) && !shown.includes(name),
  );
  if (added.length === 0) {
    return false;
  }
  return recordToolChange(thread, { added, removed: [] });
}
```

`nextToolChange` has no other caller, so it is deleted with its tests.

A new function picks the hidden tools a request declares:

```ts
/** The hidden tools this request declares: the catalog without the tools
 *  that are on in the thread and that this request does not offer. */
export function declaredHiddenTools(
  thread: MessageThread,
  offeredNames: string[],
  catalog: Tool[],
): Tool[] {
  const shown = shownToolNames(thread);
  return catalog.filter(
    (tool) => offeredNames.includes(tool.name) || !shown.includes(tool.name),
  );
}
```

`shownToolNames` keeps reading `removed`. A thread saved by 0.56.2 can hold a switch off, and it must still mean off.

The module comment at the top of the file says the loop "makes the thread's switched-on tools match the request". It is rewritten to say the loop switches on the offered catalog tools, and leaves out of the request a tool that is on and not offered.

### `lib/runtime/prompt.ts`

In `sendRequest`, the request gets the declared list. The order of this call and `syncShownTools` does not matter: every tool this request switches on is also offered, and rule 1 keeps every offered tool.

The guard around `syncShownTools` goes away, with its comment about a "switch everything off". `syncShownTools` can no longer switch a tool off, and with no offered names or no catalog it finds nothing to add and returns false.

```ts
const offeredNames = offered.map((tool) => tool.name);
const catalogNames = hiddenCatalog.definitions.map((tool) => tool.name);
if (syncShownTools(messages, offeredNames, catalogNames)) {
  self.messagesJSON = snapshotThread();
}
const result = await _runPrompt({
  run,
  messages,
  tools: offered,
  hiddenTools: declaredHiddenTools(messages, offeredNames, hiddenCatalog.definitions),
  ...
});
```

Nothing else reads the declared list. `hiddenToolNames()` in `std::thread` still returns the whole catalog, so `learn` still refuses a name the catalog holds.

### What does not change

- `toolChange` keeps its `removed` field, in Agency and in smoltalk.
- A request that offers no tools still records nothing.
- A model that cannot switch tools still gets ordinary tools.

## Tests

All are unit tests with the test client. None calls a model.

`lib/runtime/hiddenTools.test.ts`:

1. `syncShownTools` records no change when a tool that is on leaves the offered list.
2. `declaredHiddenTools` keeps a catalog tool that was never switched on.
3. `declaredHiddenTools` keeps a tool that is on and offered.
4. `declaredHiddenTools` leaves out a tool that is on and not offered.
5. `declaredHiddenTools` keeps a tool that an older thread switched on and then off.
6. The `nextToolChange` tests are removed.

`lib/runtime/prompt.hiddenTools.test.ts`:

7. "switches off a catalog tool that leaves the offered list" is rewritten. The second request records no new change and does not declare `runOn`. A third call that offers `runOn` again declares it and records no new change.
8. "switches the caller's tools off for a handoff on its thread, and on again after" is rewritten. The coder's request adds `codeTool`, removes nothing, and does not declare `runOn`. The coordinator's next request records no change, declares `runOn`, and does not declare `codeTool`.

## Live check

After the build, one Agency program on `claude-haiku-5-5` with a hidden tool, a handoff function and three `llm` calls: caller, handoff, caller.

In its first turn the caller calls the hidden tool. The handoff's request then holds a call to a tool that the request does not declare. No earlier check sent exactly that request, so this one shows that Anthropic accepts it.

The pull request reports the cached and written token counts of each request. The third request should read the first from the cache and write only the new messages.

## Docs

`docs/dev/runtime/tool-lists.md`, in "Which tools are on":

- The table of what a request sends gets a row for a tool that is on and not offered.
- The reason for rule 2 goes below the table: a hidden list that changes keeps the cache, and one that becomes empty misses it.
- "A request that offers nothing records nothing" keeps its rule and loses its reason, the "switch everything off" sentence. The new reason: with nothing offered there is nothing to switch on.
- "A removed tool switches off by itself" becomes: a tool that leaves the offered list is left out of the request, and the thread keeps its switch.
- "A handoff on the caller's thread changes the switches" becomes: a handoff's request leaves the caller's tools out, and the caller's next request reads its earlier requests from the cache. The cost of switching a tool on twice goes here, with the measurement, as the reason for the rule.

The docstring of `setHiddenTools` in `stdlib/thread.agency` says nothing about switching off, so it stays as it is.

## Perry

Perry pull request #273 needs one sentence changed in `docs/dev/brains.md`, where it says the switches at a handoff are free. Once Perry uses the release with this change, the cost is gone and the sentence can describe the new rule.

## Not in this plan

A handoff still reads the whole chat once, because the callee's ordinary tools and system text differ from the caller's. Removing that read is a larger change across smoltalk and agency-lang. A GitHub issue describes it.
