# Hidden tools and a changing tool list: implementation plan

**Spec:** `docs/superpowers/specs/2026-12-12-hidden-tools-design.md`, in
this worktree. Read its "Misunderstandings and their corrections" section
before you start. Read `docs/dev/agents/promptRunner.md` in full before you
touch `lib/runtime/prompt.ts`.

**Reviews,** both in this folder:

- `2026-12-12-hidden-tools-architecture-review.md`. Its findings are
  applied, except finding 3. That one asked the brains to pass a function
  only when `learn` is on. The owner then removed the `learn` setting, so
  every brain passes the function form, and every agent turn goes through
  pull request C's code.
- `2026-12-12-hidden-tools-review.md`. All seven findings and its smaller
  points are applied.

**Goal:** an `llm()` call's tools can change while the call runs, and
adding a tool that was declared hidden costs no cache miss on Anthropic.

## One-page summary

Three pull requests, in this order.

| | Repository | What it delivers | Needs |
|---|---|---|---|
| A | smoltalk | A request can carry hidden tools, and a message can say "after me, switch these tools on or off". The Anthropic client sends both. Every other client ignores them | Nothing |
| B | agency-lang | `setHiddenTools`. The loop works out which tools to switch | A, released |
| C | agency-lang | `tools:` accepts a function. A tool can ask which tools its call offers. `learn` becomes an ordinary tool, and the `learn` setting goes away | Nothing |

Pull request C is the riskiest, and Perry's plan does not wait for it, so
it comes last. It does not depend on A or B.

**Releases.** One smoltalk release after A. One agency-lang release after
B and C. The owner makes both.

**The Perry router fix depends on nothing here.** It can be done in Perry
now. See "After this plan".

**Choices that need the owner's yes:**

1. **A switch rides on the message it follows.** A user message or a tool
   result gets one new field. There is no new kind of message. Agency
   branches on a message's role in 38 files, and none of them changes.
2. **The switched-on names are read from the thread's messages.** The spec
   said the thread keeps a list of names. Example: compaction drops the
   message that switched `runOn` on. A stored list would still say `runOn`
   is on, and the provider would disagree. Reading the messages gives the
   right answer, and the next request switches `runOn` on again.
3. **Agency passes smoltalk every offered tool in `tools`, with the hidden
   catalog beside it.** A client with no hidden tools ignores the catalog
   and sends `tools` as it does today.
4. **The loop saves the next round's list beside the current one,** and
   swaps them when the next request succeeds. The reason is under "The
   swap" in pull request C.
5. **`AgentSettings.learn` and `agencyAgent`'s `learn` parameter are
   removed.** Perry sets the first one today, so Perry needs a matching
   change after the release.
6. **The `learn` primer stays a system message that the caller sends.** It
   is the four sentences that tell the model where the stdlib files are.
   Moving it into the tool's description would change behavior that was
   measured.

The four open decisions in the spec still stand. This plan builds them as
the spec recommends.

## How to test, for every pull request here

- Write all the code and all the tests for a pull request first. Then run
  one build and one run of the test files this plan names. Fix failures in
  one batch and rerun only the files that failed.
- Save every test run's output to a file and read the file.
- Do not run the whole Agency test suite. CI runs it on the pull request.
- In agency-lang, run `pnpm run typecheck`, `pnpm run lint:structure`, and
  `pnpm run fmt:ts` on the files you changed, before you push.
- In smoltalk, never run prettier. Run `pnpm install`, then
  `pnpm --filter smoltalk build`, before any test.
- No model calls in CI tests. The live checks in A and B are run by hand,
  once.

## Background: how the code works today

**The tool loop builds its list once.** `runToolLoop` in
`lib/runtime/prompt.ts` reads `args.clientConfig.tools` at line 253. It
checks each entry, drops removed tools, and builds three values:

- `agencyFunctions`: every function in the list. `handlerFor` (line 1206)
  finds the function for a call here.
- `toolFunctions`: the functions that are still offered.
- `tools`: the definitions sent to the provider.

After each round, line 1660 filters removed tools out of the last two.

**The loop resumes by running again from the top.** Each finished step is
skipped, because its key is in `self.runnerState.completedSteps`. The plain
code between steps runs again. So a decision that reads changing state has
to be made inside a step and saved on the frame (`self`), and the code
after the step reads the saved answer. `docs/dev/agents/promptRunner.md`
explains this with the bug that led to the rule.

**A tool runs on a branch.** `pr.parallel` gives each tool call its own
stack, called a branch. When a tool pauses on an interrupt, the checkpoint
made at the `interrupt` line is stored on the branch, and the saved state
uses it. This is how a paused tool's frame survives. A function called
straight from a `pr.step` has no such place, and its frame is lost.

**The loop records what it knows about a running tool call** on that
call's branch stack, with `recordToolCall` in `lib/runtime/fetchCache.ts`.
The tool's body reads the record through `run.toolInvocationStack`.
`endTurn()` finds its tool call through the same slot.

**A message can carry facts about itself.** Agency keeps a debug label and
an expiry in a message's `metadata`. `lib/runtime/state/messageMetadata.ts`
is the one module that reads and writes them. A message's facts stay with
it through a checkpoint, a subthread copy, and compaction.

**smoltalk builds one request per call.** `buildRequest` in
`packages/smoltalk/lib/clients/anthropic.ts` (line 384) joins every system
message into the top-level `system` field, converts the other messages,
converts `config.tools`, and marks cache points. `SmolConfig.tools` is a
list of `{ name, description, schema }`, written inline at
`lib/types.ts:112`.

**Agency turns its request into smoltalk's** in `toSmolConfig`
(`lib/runtime/llmClient.ts`). One request goes out through `_runPrompt` in
`lib/runtime/promptRequest.ts`.

---

# Pull request A: smoltalk

**Worktree:** `/Users/adityabhargava/smoltalk/worktree-hidden-tools`. The
owner bumps the version and edits the changelog.

## What a caller can write

```ts
const prompt = userMessage("Start a Linux machine", {
  toolChange: { added: ["startMachine"], removed: [] },
});

await client.text({
  model: "claude-haiku-5-5",
  messages: [prompt],
  tools: [readTool, startMachineTool],
  hiddenTools: [startMachineTool, runOnTool],
});
```

- `tools` is everything the model may call.
- `hiddenTools` is the catalog of tools declared hidden.
- A tool in both is sent hidden. A message's `toolChange` says which tools
  switch on or off after that message.

On a model that cannot switch tools, the same call sends `readTool` and
`startMachineTool` as ordinary tools and ignores `toolChange`.

## Files

| File | Change |
|---|---|
| `lib/types.ts` | `ToolSpec`, `ToolChange`, `SmolConfig.hiddenTools` |
| `lib/classes/message/UserMessage.ts`, `ToolMessage.ts` | The `toolChange` field |
| `lib/util/hiddenTools.ts` (new) | The shared rules below |
| `lib/clients/anthropic.ts` | Send hidden tools and switches |
| `lib/index.ts` | Export `supportsHiddenTools` and the two types |

No other client changes. A client that does not read `hiddenTools` or
`toolChange` already has the fallback behavior.

## Task A.1: the types and the field

```ts
/** One function the model can call. */
export type ToolSpec = {
  name: string;
  description?: string;
  schema: ZodType;
};

/** Tools that switch on or off after the message that carries this. */
export type ToolChange = {
  added: string[];
  removed: string[];
};
```

`SmolConfig.tools` becomes `ToolSpec[]`, which is the same shape with a
name. `SmolConfig.hiddenTools?: ToolSpec[]` is new.

`UserMessage` and `ToolMessage` get an optional `toolChange` field,
written by `toJSON` and read by `fromJSON`. It is set through the options
argument that `userMessage` and `toolMessage` already take for `name`,
`rawData`, and `metadata`. A message with no change serializes exactly as
it does today.

Each class parses its JSON with a zod schema (`UserMessageJSONSchema` in
`UserMessage.ts:27`), and zod drops a key the schema does not list. Add
`toolChange` to both schemas, or `fromJSON` loses the change with no
error.

Tests: a JSON round trip of each class with and without the field; a
message with no change produces the same JSON as before.

## Task A.2: the shared rules, in `lib/util/hiddenTools.ts`

```ts
/** True when a request with this config can hide tools and switch them.
 *  It reads the provider and the model from the config the way a request
 *  does, so a caller does not work them out itself. */
export function supportsHiddenTools(config: SmolConfig): boolean;

export type PlainToolPlan = { mode: "plain" };
export type HiddenToolPlan = { mode: "hidden"; front: ToolSpec[]; hidden: ToolSpec[] };

/** How to send this request's tools. */
export function planTools(config: SmolConfig, canSwitch: boolean): PlainToolPlan | HiddenToolPlan;

/** The change with every name outside `declared` taken out, or null when
 *  nothing is left. */
export function changeForDeclared(change: ToolChange, declared: string[]): ToolChange | null;
```

**`supportsHiddenTools`** is true for the `anthropic` provider when
`anthropicSupportsToolSwitch(model)` is true, and false otherwise.
`anthropicSupportsToolSwitch` sits beside
`anthropicSupportsStructuredOutput` in `lib/clients/anthropic.ts` and
decides by the model's name, as that function does. It allows Fable and
Mythos 5, 5.1 and 5.2, Opus 4.8, 5 and 5.5, Sonnet 5.5, and Haiku 5.5. It
does not allow Sonnet 5. A name it does not know is not allowed: a wrong
"yes" is a 400 from the provider, and a wrong "no" is one cache miss.

**`planTools`** returns `plain` in each of these cases:

1. `hiddenTools` is missing or empty.
2. `canSwitch` is false.
3. Every tool in `tools` is in the hidden catalog. Anthropic refuses a
   request where every tool is hidden.

Otherwise `front` is the tools in `tools` whose names are not in the
catalog, in their order, and `hidden` is the whole catalog, in its order.

`plain` means: send `tools` as today, and ignore every `toolChange`.

Tests: each of the three `plain` cases; the split; a change that names an
undeclared tool loses that name; a change left empty is null; the model
names above, and Sonnet 5, and an unknown name.

## Task A.3: the Anthropic client

In `buildRequest`, when the plan's mode is `hidden`:

1. **Tools,** in this order: `front`, converted as today; then the hosted
   entries such as web search, which `buildRequest` appends after the
   function tools today; then each hidden tool, converted like a front
   tool, with `defer_loading: true`.
2. **Switches.** A message's `toolChange`, passed through
   `changeForDeclared`, becomes
   `{ role: "system", content: [ … ] }` in `messages`. An added name
   is `{ type: "tool_addition", tool: { type: "tool_reference", name } }`,
   and a removed name is the same with `tool_removal`. The SDK's types do
   not have these blocks yet, so cast.
3. **Where a switch goes.** Anthropic requires it to follow a user
   message. smoltalk merges consecutive user-role messages into one, and a
   tool result is user-role. So the switch goes after the whole run of
   user-role messages that holds its carrier, and before the next
   assistant message.
4. **One switch message for each run.** A run can hold two carriers.
   Example: turn 1's prompt carries "switch on `runOn`", and its request
   fails, so the prompt stays in the thread. Turn 2's prompt carries
   "switch off `runOn`, switch on `listIssues`". The two prompts are
   adjacent user messages. smoltalk applies the changes of one run in
   order and writes one system message with what is left: here, switch on
   `listIssues`. Two switch messages in a row is a request shape nobody
   has tested.
5. **The header.** smoltalk sends no beta header today. Add
   `mid-conversation-tool-changes-2026-07-01` to both
   `messages.create` calls (`anthropic.ts:559` and `:660`), only when the
   plan's mode is `hidden`.
6. **The cache mark.** `applyCacheBreakpoints` marks the last tool. It
   must mark the last tool that is not hidden, because Anthropic refuses a
   cache mark on a hidden tool. With the order in item 1, that is the last
   hosted entry, or the last front tool when there is none.

The top-level `system` field is built as today.

Tests, on the built request:

- Hidden tools carry `defer_loading`, and front tools do not.
- The cache mark is on the last front tool.
- A switch lands after the user message that carries it.
- A carrier followed by a second user-role message: the switch lands
  after both.
- Two carriers in one run, as in item 4: one system message, holding the
  combined change.
- With web search on, the hosted entry sits between the front tools and
  the hidden ones, and carries the cache mark.
- The beta header is sent in `hidden` mode and not in `plain` mode.
- On Sonnet 5 the request equals today's request for the same `tools`.
- With every offered tool in the catalog, the request is `plain`.
- The streaming path builds the same request.

**Two live checks, by hand, with a key.** Record
`cache_read_input_tokens` for each request in the pull request
description.

1. On Haiku 5.5, with a system prompt long enough to be cached, three
   requests: tool hidden; switched on; switched off. The spec's appendix
   has the request shapes and the results to expect: a full read on the
   second and third.
2. On Opus 5.5, four requests with one tool round, and a switch right
   after the tool results. Opus 5.5 always thinks, and its thinking blocks
   are sent back during a tool loop, so the switch sits between them. No
   test so far has sent that shape. `anthropicSupportsToolSwitch` allows
   twelve models and only Haiku 5.5 was tried, and a wrong "yes" is a 400
   on every request of a chat.

## Review focus for pull request A

1. A thread built on Anthropic, then sent to OpenAI. The `toolChange`
   fields are ignored and `tools` is sent whole.
2. A `toolChange` on the first message of a conversation. It follows a
   user message, so it is valid.
3. A `toolChange` on a message that is not user-role. Nothing sets one,
   and the client ignores it.
4. Anthropic models reached through OpenRouter. That is a different
   client, so they use the fallback.
5. `hiddenTools` on a decision call or an embedding call. It is ignored.

---

# Pull request B: `setHiddenTools`

**Needs** the smoltalk release from pull request A. Its first commit bumps
the smoltalk version in `packages/agency-lang/package.json`.

**Worktree:** under `packages/agency-lang/.worktrees/`, on a branch from
`main`. A worktree is a checkout of the whole repository, so work in
`<worktree>/packages/agency-lang`.

## What a user can write

```ts
import { setHiddenTools } from "std::thread"

def catalog(): any[] {
  return [...machineTools(), ...githubTools()]
}

node main(message: string) {
  setHiddenTools(catalog)
  const reply = llm(message, tools: [read, write, ...machineTools()])
  return reply
}
```

`machineTools()` is in both lists, so its tools are sent hidden and
switched on. `githubTools()` is declared and cannot be called.

## Files

| File | Change |
|---|---|
| `package.json` | The smoltalk version |
| `lib/runtime/toolList.ts` (new) | The checks on a tool list, moved out of `prompt.ts` |
| `lib/runtime/hiddenTools.ts` (new) | Which names are on, and the next change |
| `lib/runtime/state/messageThread.ts` | The hidden-tools function on a thread |
| `stdlib/thread.agency`, `lib/stdlib/thread.ts` | `setHiddenTools` |
| `lib/runtime/prompt.ts`, `lib/runtime/promptRequest.ts` | Use the two new files, pass the catalog |
| `lib/runtime/llmClient.ts` | `PromptConfig.hiddenTools`, forwarded by `toSmolConfig` |
| `lib/stdlibCapabilities.test.ts` | List the new stdlib function |
| `docs/dev/runtime/tool-lists.md` (new) | The dev doc |
| `packages/agency-lang/CLAUDE.md` | One index line for the new doc |

## Task B.1: a function reference on a thread

Do this first. It is the one part the spec could not verify.

`MessageThread` gets `hiddenToolsFunction: AgencyFunction | null`, written
by `toJSON`, read by `fromJSON`, copied by `adoptFrom`, and copied to the
child in `newSubthreadChild`. The class already has a field named
`hidden`, which marks a thread that listings leave out, so the new name
says what it holds.

Write the test before the rest of the pull request: a thread with a
hidden-tools function, in a run that pauses on an interrupt, resumed in a
new process, still has the function and can call it. Test a `.partial` of
a function as well, since Perry will bind settings. Task B.2 refuses an
inline block, and its test belongs beside these two.

If a function value does not survive in a thread's JSON, store what
`FunctionRefReviver.serialize` returns and revive it on read. Do not move
the function to another place without asking the owner. The thread is the
agreed home.

## Task B.2: `setHiddenTools`

```ts
export def setHiddenTools(tools: () -> any[]) {
  """
  Declare tools that may be offered later on this thread, so that adding
  one costs no cache miss on a provider that supports hidden tools. It
  offers nothing: a tool can be called only when it is in the `tools` of
  an `llm` call. Pass the function itself, without parentheses.

  @param tools - A function that takes nothing and returns the tools
  """
  _setHiddenTools(tools)
}
```

`_setHiddenTools` in `lib/stdlib/thread.ts` sets the function on the
active thread, creating the thread if there is none. It throws when the
value is not an Agency function, or when the function still has a required
parameter. A second call replaces the first.

**It refuses an inline block.** A parameter of function type also accepts
a block written at the call. A block cannot be kept on a thread. After a
resume in a new process, a saved block comes back as a stub that throws
when called (`reviveMiss` in
`lib/runtime/revivers/functionRefReviver.ts:140`). A block is normally
bound again when the statement that made it runs again, and the statement
that called `setHiddenTools` finished long before. So `_setHiddenTools`
checks the function's name with `isBlockName` from
`lib/runtime/blockNames.ts` and throws, with a message that says to pass a
named function.

The parameter type refuses `setHiddenTools(catalog())`. Add one type
checker test for that call, and read its message. If the message does not
tell the reader to pass the function, say so in the pull request, and the
owner decides whether it needs its own diagnostic.

Tests, in `tests/agency/threads/`: the function is on the active thread;
a second call replaces it; a subthread has its parent's; a new `thread { }`
has none.

## Task B.3: move the list checks into `lib/runtime/toolList.ts`

`prompt.ts` lines 253 to 292 become one function, with no change in
behavior:

```ts
export type CheckedToolList = {
  /** Every function in the list, removed ones included. */
  all: AgencyFunction[];
  /** The functions still offered. */
  offered: AgencyFunction[];
  /** The definitions sent to the provider, one per offered function that has one. */
  definitions: Tool[];
};

export function checkToolList(
  entries: unknown[],
  removedTools: string[],
  draftSchema: unknown,
): CheckedToolList;
```

It throws the same `TypeError` for a value that is not an Agency function,
runs `validateForLLM` on each offered function, builds intrinsic
definitions with `findIntrinsic`, and calls `assertUniqueToolNames`. The
schema size warning stays in `prompt.ts`, because it needs the context and
the logger.

Pull request B uses it for the hidden catalog, and pull request C uses it
for a list function's result.

Tests, in `lib/runtime/toolList.test.ts`: a value that is not a function
throws; a removed tool is in `all` and not in `offered`; two tools of one
name throw.

## Task B.4: which names are on, and the next change

`lib/runtime/hiddenTools.ts`. The loop calls one function, and knows
nothing about how a change is stored.

```ts
/** Make the thread's switched-on tools match this request: the offered
 *  tools that are in the hidden catalog. Returns true when it changed the
 *  thread. */
export function syncShownTools(
  thread: MessageThread,
  offeredNames: string[],
  catalogNames: string[],
): boolean;
```

It is built from three smaller functions in the same file, each tested on
its own:

```ts
/** The names switched on in this thread, read from its messages in order. */
export function shownToolNames(thread: MessageThread): string[];

/** The change that takes the thread from `shown` to `wanted`, or null
 *  when they already match. */
export function nextToolChange(shown: string[], wanted: string[]): ToolChange | null;

/** Put `change` on the last message that can carry one. */
export function recordToolChange(thread: MessageThread, change: ToolChange): void;
```

`recordToolChange` picks the last message that is a user message or a tool
result and has no expiry. A message with an expiry is removed later, and
its change would go with it. The prompt of the current `llm()` call is
always such a message, so one always exists.

The runtime never changes a message in place. So `recordToolChange` builds
a copy from the message's JSON with the field added, using
`smoltalk.messageFromJSON`, and swaps it in with `MessageThread.replaceAt`.
`withMetadata` in `messageMetadata.ts` makes its copy the same way. When
the message already carries a change, the two are combined.

Tests: no changes in the thread gives no names; on then off gives none; a
thread that lost its carrier gets the tools back as `added`; equal lists
give null and `syncShownTools` returns false; the carrier is the last tool
result when a round has just finished; a message with an expiry is passed
over.

## Task B.5: the loop

**Calling the hidden-tools function.** At the top of `runToolLoop`, when
the thread has one, the loop calls it, checks the result with
`checkToolList`, and keeps the catalog in a local value:

```ts
const catalogResult = await invokeOnFreshThreadStore(run, (inner) =>
  hiddenToolsFunction.invoke(inner, callFromOutside({})),
);
```

- The call is not inside a step, so it runs on every entry, a resume
  included. The catalog is never saved.
- It is a plain call, with no branch. A branch is how a paused function's
  frame is kept, and this function may not pause. A branch would also do
  harm here: `runBatch` removes every branch on the frame when a batch
  succeeds (`lib/runtime/runBatch.ts:760`), and on a resume the frame
  holds the branches of paused tool calls.
- A plain call is safe on a resume. The loop's frame is the deepest saved
  frame on its stack, because tool calls keep their frames on branches. So
  the function is given a new frame. If that ever stops being true, the
  frame check throws "Resume desync" and names both functions.
- A result that carries interrupts is an error that names the function and
  says a hidden-tools function cannot pause.
- A name that is in the catalog and belongs to a different function in the
  offered list is the duplicate-name error. Two entries are the same
  function when they have the same registered name and the same module.
  This check lives in `checkToolList`'s caller for the offered list, so
  that pull request C runs it again for every new list.

**Recording the change.** Every request goes through `sendRequest`
(`prompt.ts:565`): the first one, the one after each round, and both kinds
of retry. So the call to `syncShownTools` sits there, once, before the
request is sent. The code is at the end of this section.

This is safe to run twice. A request can be sent again after a guard trip
or a resume, and the second run finds the names already on.

At the round cap the loop offers no tools for one request. A change that
switched everything off would stay in the thread, so the cap skips the
call.

A call that offers no tools at all skips it for the same reason. Example:
a thread has a catalog, and one `llm()` call on it asks for a summary with
no `tools:`. Without the skip, that call records "switch everything off",
and the next call with tools switches everything on again. The request
sends no tools, so nothing reads the thread's record for it. `offeredNames`
being empty is the one condition that covers both cases, so the code is:

```ts
if (offeredNames.length > 0 && syncShownTools(messages, offeredNames, catalogNames)) {
  self.messagesJSON = snapshotThread();
}
```

where `offeredNames` is already empty at the cap.

**Passing the catalog.** `sendRequest` passes the catalog's definitions to
`_runPrompt` as `hiddenTools`, beside `tools`. `PromptConfig` gets
`hiddenTools?: ToolDefinition[]`, and `toSmolConfig` forwards it. A
decision call does not forward it.

**A removed tool.** When the loop removes a tool after repeated failures,
it leaves the offered list, so `wanted` no longer has it, and the next
change switches it off. No extra code.

**One warning when the catalog is not used.** When a thread has a
hidden-tools function and `supportsHiddenTools(config)` is false, the loop
logs one statelog warning for the `llm()` call. `config` is the result of
`toSmolConfig` for the request, which is what smoltalk itself reads the
provider and model from, so the loop does not work them out. The warning
has
`warnType: "hiddenToolsUnused"` and the model's name. It sits in a step of
its own, so a resume does not log it twice. Without it, a cache miss on an
unsupported model has no sign.

Tests, in `lib/runtime/`, with `RecordingClient` extended to record
`hiddenTools` and each request's messages:

1. A tool in both lists: the first request's prompt carries a change that
   adds it, and the second request adds no change.
2. A tool that leaves the offered list: one change that removes it.
3. A tool in the catalog only: a call to it gets the "No handler found"
   notice.
4. A request step that runs twice: one change.
5. A thread whose carrier was dropped: the next request adds the tools
   again.
6. No `setHiddenTools`: the request has no `hiddenTools`, and no message
   has a change.
7. An unsupported model: one warning, and no second one after a resume.

Tests, in `tests/agency-js/hidden-tools/`:

8. A pause in a tool call and a resume in a new process, with a catalog of
   `CATALOG_SIZE` tools. The resume finishes, and the checkpoint is within
   `ALLOWED_GROWTH_BYTES` of the same run with no catalog. Name both
   values at the top of the test: 200 tools, and 10,000 bytes.

Test 8 also shows that calling the hidden-tools function on a resume
leaves a paused tool call's branch alone, because that call has to finish.

## Task B.6: docs

`docs/dev/runtime/tool-lists.md`: what `setHiddenTools` means, the table
of what is sent, how the names that are on are read from the thread, the
fallback and its warning, and the rules in B.5. Mechanism and rules only.
Add the module doc comment in `stdlib/thread.agency`. The stdlib reference
page is generated from it. The user guide under `docs/site` is not edited
by hand.

**One live check, by hand, with a key.** Run the example program at the
top of this pull request against Anthropic, with a system prompt long
enough to be cached, twice in one thread. Read the cached token count of
each request from the statelog. Put the numbers in the pull request
description.

## Review focus for pull request B

1. **Compaction.** `lib/stdlib/agentCompaction.ts` and
   `lib/runtime/memory/compaction.ts` rewrite a thread. Test 5 covers the
   loop. Add one test that runs the agent's compaction on a thread with a
   change in it and then sends a request.
2. **A handoff on the caller's thread with different `tools:`.** The coder
   offers its own tools on the coordinator's thread. Its first request
   switches the coordinator's tools off, and the coordinator's next
   request switches them on again. Add a test that asserts both changes
   and no error.
3. **A model change in the middle of a thread.** Agency sends the same
   values, and smoltalk picks the mode. Add a test that sends one thread
   to two `RecordingClient`s.
4. **A thread that is reopened** with `thread(session:)` or
   `thread(continue:)`. It keeps its hidden-tools function, because the
   function is saved with the thread.
5. **Code that copies or rebuilds messages.** `replaceAt`, `cloneMessages`,
   and `adoptFrom` go through a message's JSON, which carries the field.
   Check `lib/runtime/seedMessages.ts` and `lib/runtime/threadRepair.ts`
   for a place that builds a message by hand from another's parts.

---

# Pull request C: `tools:` as a function, and `learn` as an ordinary tool

**Needs** nothing from A or B. It uses `toolList.ts` from task B.3, so it
comes after B in practice. If it has to come first, task B.3 moves here
unchanged.

## What a user can write

```ts
import { learnTools } from "std::agents/lib/learnTool"
import { getGeneratedTools } from "std::agents/lib/learning"

def myTools(): any[] {
  return [read, ...learnTools(), ...getGeneratedTools()]
}

node main() {
  const reply = llm("What is the weather in Oslo?", tools: myTools)
  return reply
}
```

The model calls `learn`. `learn` records the new tool. After that round
the loop calls `myTools` again, and the next request offers the new tool.

A function with parameters is bound first:
`tools: brainTools.partial(settings: settings)`. The array form is
unchanged.

## Files

| File | Change |
|---|---|
| `lib/runtime/prompt.ts` | Call the list function, save the result, swap lists, record the offered names |
| `lib/runtime/loopFrame.ts` | New saved fields. `toolNames` from the saved list |
| `lib/runtime/branchCall.ts` (new) | Call a function that is not a tool on a branch |
| `lib/runtime/toolCallRecord.ts` (new) | What the loop records for a tool call, moved out of `fetchCache.ts`, with the offered names added |
| `lib/typeChecker/builtins.ts` | `tools` accepts an array or a function |
| `stdlib/thread.agency`, `lib/stdlib/thread.ts` | `offeredToolNames` |
| `stdlib/agents/lib/learnTool.agency` | `learn` as an ordinary tool, and `learnTools` |
| `stdlib/agents/brains/coordinator.agency`, `simple.agency`, `minimal.agency`, `learntest.agency` | Each brain's tools become a list function. No brain builds `learn` |
| `stdlib/agents/brains/settings.agency`, `stdlib/agents/agency.agency` | The `learn` setting and parameter go away |
| `docs/dev/runtime/tool-lists.md`, `docs/dev/agents/promptRunner.md`, `docs/dev/agents/agent-brains.md` | The function form, the new saved records, `learn` |

## Task C.1: the type checker

`lib/typeChecker/builtins.ts:172` types `tools` as `optional(anyArray)`.
It becomes a union of that array and a function that takes nothing and
returns `any[]`. `toolBlockBinding.ts` and `toolElementTypes.ts` already
skip a `tools` value that is not an array literal.

Tests, beside the existing checks on `llm()` options: a function reference
passes, a `.partial(...)` of one passes, a string fails.

## Task C.2: call the list function and save the result

**New saved fields,** set in `initLoopFrame`:

- `self.toolList: AgencyFunction[] | null`. The list the current round's
  request was sent with. Null until the first list exists, and always null
  for the array form.
- `self.nextToolList: AgencyFunction[] | null`. The list for the next
  request, computed after a round. Null when there is none.

Function values on a frame already survive a checkpoint
(`lib/runtime/revivers/functionRefReviver.ts`).

**A list function can pause, so it runs on a branch.** One new file,
`lib/runtime/branchCall.ts`, holds the code that calls a function that is
not a tool this way:

```ts
export type BranchCall = {
  runner: PromptRunner;
  run: Run;
  stack: State;
  key: string;
  fn: AgencyFunction;
};

export type BranchCallValue = { kind: "value"; value: unknown };
export type BranchCallPaused = { kind: "interrupts"; interrupts: Interrupt[] };

/** Call `fn` with no arguments on a branch named `key`, on an empty
 *  thread. */
export async function callOnBranch(call: BranchCall): Promise<BranchCallValue | BranchCallPaused>;
```

1. It runs `runner.parallel(run, key, [fn], () => key, …)` with one child.
   The branch key and the parallel key are the same string, so `runBatch`
   and the body use one branch.
2. The body calls
   `invokeOnFreshThreadStore(branchRun, (inner) => fn.invoke(inner, callFromOutside({})))`.
   It does not use `runAsToolInvocation`, because the function is not a
   tool call.
3. A result that carries interrupts is recorded with
   `stack.setInterruptOnBranch`, as `runInvokeStep` does at
   `prompt.ts:958`, and returned as `interrupts`.
4. No tool hooks fire and no `toolCall` event is logged.

`runBatch` removes every branch on the frame when a batch succeeds
(`lib/runtime/runBatch.ts:760`). So `callOnBranch` may be called only when
the frame has no other live branch. Both call sites below meet that: the
first is before any tool has run, and the second is after every call in
the round has finished. Say so in the function's comment.

Tests, in `lib/runtime/branchCall.test.ts`, with the helpers in
`promptTestHelpers.ts`: a function's value comes back; a function that
calls `llm()` leaves the caller's thread unchanged; a function that raises
an interrupt comes back as `interrupts`, with its checkpoint on the
branch.

**Calling it.** The loop calls `callOnBranch` the way it calls the tool
batch at line 1573: directly, with no `pr.step` around it. A `pr.step`
whose body returns interrupts makes a checkpoint of its own (`bailOut` in
`lib/runtime/promptRunner.ts:324`), and `runBatch` has already made one
for the same pause (`stampSharedCheckpoint`, `lib/runtime/runBatch.ts:748`).
The tool batch avoids that second checkpoint on purpose, and records that
it finished in a saved field, `finishedFirstBatches`.

The list call does the same. The saved fields say whether a call
finished:

- **Before the first request.** After `pushPrompt` and before the first
  request step, when `tools` is a function and `self.toolList` is null.
  Branch key: `toolList.initial`. The list is saved as `self.toolList`.
- **After each round.** Where line 1660 is today, after the `endTurn`
  decision and the round cap check, when `self.nextToolList` is null and
  no failure is recorded. Branch key: `round.${round}.toolList`. The key
  `round.${round}.tools` is already taken by the tool batch. The list is
  saved as `self.nextToolList`. The call is skipped when the next request
  is at the round cap, where no tools are offered.

In both places:

- A result of `interrupts` makes `runToolLoop` return them with
  `shouldRelease = false`, as the tool batch does at line 1578. Nothing is
  saved, so the resume makes the call again, and the list function
  continues from its `interrupt` line.
- A value that is a failure is saved as `self.runnerState.toolListFailure`.
  The loop then runs the `guardGate.final` step and returns the failure.
- A value that is not an array is a `TypeError` that names the function.

**The catalog is read again after each round's list.** Pull request B
reads the hidden catalog once, when the call starts. With a list function
that is not enough. Example: in round 2 the model calls `learn`, which
learns `getWeather`. The new list has `getWeather`, and the catalog read
at the start does not. So `getWeather` goes to the front of the request,
which misses the cache. On the next `llm()` call the catalog does have it,
the tool moves from the front to the hidden list, and the cache misses a
second time.

So right after a round's list call returns a value, the loop calls the
hidden-tools function again, with the plain call from task B.5, and
replaces the catalog it holds. No branch is live at that point, and the
result is not saved, so nothing is added to a checkpoint.

**The swap.** The next request's step body (`nextLlmCall`, line 1678)
sends the request with `nextToolList`. When the request succeeds and
`nextToolList` is set, the same body sets
`self.toolList = self.nextToolList`, clears `nextToolList`, and updates
`self.toolNames`, next to the line that sets `self.toolCallRound`. At the
round cap the list call was skipped, so `nextToolList` is null, and the
current list stays. Swapping in a null there would leave `handlerFor` and
the debugger's tool rows with no tools.

Here is why the two fields exist. Say round 3 finishes, the loop computes
round 4's list, and then the guard gate before the next request pauses the
run. On resume the loop runs again from the top and walks round 3's calls
in plain code, with every step skipped. That code calls `handlerFor` for
each of round 3's calls. If the frame held only round 4's list, a tool
that round 4 dropped would have no handler there. With two fields, round
3's code reads round 3's list until the next request has gone out.

This is state that has to change in a fixed order, which the anti-pattern
catalog warns about. It is kept to one function, `useToolList(list)`,
which sets the three values from Background and is the only place they are
assigned. The first call, the swap, and the entry all go through it.

`useToolList` also runs the checks that depend on the list, because the
list now changes: the filter for removed tools, the schema size warning,
and the duplicate-name check against the hidden catalog from task B.5.

**Entry.** At the top of `runToolLoop`, the function form calls
`useToolList(self.toolList ?? [])`, and the array form calls it with the
array.

**`initLoopFrame`** reads names from the array for the array form, and
leaves `toolNames` to `useToolList` for the function form. Line 25 calls
`tools.map` today and would throw on a function.

Tests, in a new folder `tests/agency-js/tool-list-function/`. Follow
`tests/agency-js/coordinator-learn/` for how a test reads what each
request offered, and `tests/agency-js/learned-call-resume/` for a resume
in a second process.

1. **A list that grows, called once per round.** A tool appends to a
   global list, and the list function counts its calls in another global.
   The model calls the first tool, then the new tool. Assert the second
   request offers the new tool, its call runs, and the count matches the
   number of rounds.
2. **A pause later in the round.** A second tool in round 2 raises an
   interrupt. Save the pause, resume in a new process, and assert the
   count did not rise for round 2.
3. **The list function pauses, and the list function fails.** One program
   with two nodes. In the first, the function raises an interrupt before
   returning: the run pauses, and the resume returns the list and
   finishes. In the second, the function returns a failure: the `llm()`
   call returns that failure.
4. **A tool dropped by the next list while the run is paused between
   rounds.** This is the case "The swap" exists for. Round 1's tool is
   missing from round 2's list, and a `guard` trips at the round boundary.
   Assert the resume finishes with no "No handler found" notice.

Unit tests in `lib/runtime/`, with `RecordingClient`:

- The debugger's tool rows (`lib/debugger/edits/rows.ts`) show the current
  list after a swap, and still show it after a request at the round cap.
- A pause in the list function makes one checkpoint, and logs one
  `checkpointCreated` event.
- With a hidden-tools function that returns the learned tools: a tool
  learned in round 1 is hidden and switched on in round 2's request, and
  the front tools of that request equal round 1's.

Every agent turn goes through this code once the brains pass a function.
So run the brains' existing `agency-js` tests with this pull request's own:
`coordinator-learn`, `learned-call-resume`, `learntest-brain`,
`coordinator-session-tools`, and `restore-loop-after-resume`.

## Task C.3: a tool can ask which tools its call offers

```ts
export def offeredToolNames(): string[] {
  """
  Return the names of the tools offered by the `llm` call that is running
  this tool. Outside a tool call it returns an empty list.
  """
  return _offeredToolNames()
}

export def hiddenToolNames(): string[] {
  """
  Return the names of the tools declared hidden on the thread of the `llm`
  call that is running this tool. Outside a tool call, or with no hidden
  tools, it returns an empty list.
  """
  return _hiddenToolNames()
}
```

The second function exists for one reason today: a tool that adds tools,
such as `learn`, has to refuse a name the catalog already holds.

**Where the names come from.** The loop already records two facts for each
tool call, with `recordToolCall` in `lib/runtime/fetchCache.ts`. That
record is not about fetching, so it moves to its own file,
`lib/runtime/toolCallRecord.ts`, with one more field:

```ts
export type ToolCallRecord = {
  conversation: string[];
  tool: CalledTool;
  /** The names of the tools the call's request offered. */
  offered: string[];
  /** The names in the thread's hidden catalog when the call started. */
  hidden: string[];
};

export type CalledTool = { module: string; registeredName: string };

export function recordToolCall(branchStack: StateStack, record: ToolCallRecord): void;

/** The record of the tool call this code runs in, or null outside one. */
export function currentToolCall(run: Run): ToolCallRecord | null;
```

- The key under which the record is stored keeps its current string, so a
  checkpoint made before this change still restores.
- A record from such a checkpoint has no `offered` and no `hidden`.
  `currentToolCall` fills in an empty list for each.
- `fetchCache.ts` reads the record through `currentToolCall`.
- The loop passes the offered names of the round's list, and the names in
  the catalog it holds, at the one place it calls `recordToolCall`
  (`prompt.ts:836`).
- `_offeredToolNames` in `lib/stdlib/thread.ts` returns
  `currentToolCall(run)?.offered ?? []`, and `_hiddenToolNames` returns
  the `hidden` list the same way.

The names are of the innermost tool call. A tool that a subagent's own
`llm()` call runs sees the subagent's tools.

Tests: `tests/agency/` test with a tool that returns `offeredToolNames()`
and a scripted call to it; the same function called outside a tool gives
an empty list. `lib/runtime/fetchCache.test.ts` keeps passing unchanged.
List the new function in `lib/stdlibCapabilities.test.ts`.

## Task C.4: `learn` as an ordinary tool

`stdlib/agents/lib/learnTool.agency` after the change:

```ts
export def learnPrimer(): string

export def learnTools(): any[] {
  """
  Return the `learn` tool, for a caller to add to its tools. Send
  `learnPrimer()` as a system message with it, so the model knows where
  the tools are.
  """
  return [learnFromFile.rename("learn")]
}

def learnFromFile(file: string, names: string[]): Result<string>
```

- `learnFromFile` loses `handoff`, its three bound parameters, the second
  `llm()` call, and `endTurn()`. It keeps both name checks. The offered
  names come from `offeredToolNames()`.
- It gains a third name check, against `hiddenToolNames()`. Perry's
  catalog holds the learnable stdlib files, which are the files `learn`
  reads. A learned tool is a new function built at run time, so a learned
  `getWeather` and the catalog's `getWeather` are two functions with one
  name. Without this check the learn succeeds, the next round's list fails
  the duplicate-name check, and the whole `llm()` call throws. The refusal
  says the tool already exists and does not need learning.
- Its docstring loses "then continue the user's request with them". The
  module comment loses the paragraph that says a running call cannot gain
  a tool.
- `learnToolFor` and `addLearnPrimer` are deleted.
- `learnTools` follows the functions in `std::agents/lib/toolkits`,
  which each return a list of tools.

**The brains.** Each brain moves its tool list into a named function and
passes it as `tools:`. For the coordinator that is
`coordinatorToolList(turnStart, settings, extraTools)`, bound with
`.partial`. The list still ends with `...getGeneratedTools()`.
`coordinatorOptions` keeps its name and returns
`tools: coordinatorToolList.partial(…)`. `routeFor` reads tool names from
the same function. No brain imports `learnTool.agency`.

**The setting.** `learn` leaves `AgentSettings`
(`stdlib/agents/brains/settings.agency:38`) and `agencyAgent`'s parameters
(`stdlib/agents/agency.agency:151`). A caller that wants `learn` adds
`...learnTools()` to the tools it passes and sends the primer.

**The `learntest` brain** does exactly that: it sends the primer with
`systemMessage(learnPrimer(), expires: "llmCall")` and calls
`minimalBrain` with `learnTools()` added to `extraTools`.

**Perry.** Perry sets the setting today, at
`/Users/adityabhargava/perry/src/agency/turn.agency:110`. Before changing
the signatures, search Perry's `src/agency` for `learnToolFor`,
`addLearnPrimer`, `coordinatorOptions`, `simpleOptions`, `minimalOptions`,
and `learn:`. List each use in the pull request description. Perry's
change after the release: the Learn pack's tools include `learnTools()`,
its rules are `learnPrimer()`, and the `learn:` field goes. Perry has a
tool of its own named `learnTools`, so one of the two needs a different
name in Perry's file.

Tests: update `tests/agency-js/coordinator-learn`,
`tests/agency-js/learned-call-resume`, `tests/agency-js/learntest-brain`,
and `tests/agency/agents/brainCoordinator.agency`. The request count after
a learn drops by one. The learned tool is offered on the request that
follows the learn. A learn of a name that is already offered is refused
before anything is learned, and so is a learn of a name in the hidden
catalog.

## Task C.5: docs

- `docs/dev/runtime/tool-lists.md`: add the function form, the two call
  sites, the two saved fields and the swap, `offeredToolNames`, and the
  static analysis cost from the spec.
- `docs/dev/agents/promptRunner.md`: add `toolList` and `nextToolList` to
  the saved records it lists.
- `docs/dev/agents/agent-brains.md`: rewrite the two sections on `learn`
  ("The learntest brain" and "`learn` on any brain") for the ordinary
  tool.
- `docs/dev/language/handoff-functions.md`: remove `learn` as an example
  of a handoff, if it is one there.
- `docs/dev/stdlib/agency-function-tools.md` covers `learn`'s session
  records. Check it for the handoff.

## Review focus for pull request C

1. A resume between rounds, with a different next list. Test 4.
2. A handoff tool in a list that changes. The round's second batch reads
   `handlerFor`, so it follows the current list. The swap covers it.
3. A list function that returns the same tools in a different order. That
   changes the front of the request and misses the cache. The dev doc
   says to keep the order fixed.
4. `learn` offered with no primer. It still works, and the model has to
   find the files itself. The docstring of `learnTools` tells the caller
   to send the primer.
5. A program compiled before this change that passes `learn: true`. The
   type checker refuses the unknown field. Tell the owner, so the removal
   is in the changelog.

---

# After this plan: Perry

Perry gets its own plan, in its own repository, once B and C are released.
That plan has to cover:

1. **The hidden catalog:** the learnable stdlib files, the user's own
   tools, and the tools of every pack that can be used now. Decide whether
   the Chats pack is in it.
2. **Enabling a pack** adds its tools to the brain's tools and sends the
   pack's rules.
3. **The Learn pack** as tools and rules, from task C.4.
4. **The Jev check for packs,** in the place the Jev router runs: one
   yes/no question per group, a confidence threshold measured on logged
   turns, and how much of the conversation Jev is given.
5. **Subagents on their own threads:** how the researcher and the others
   get a hidden catalog and extra tools.

**The router fix can be done now.** Tell the router which packs the
coordinator has, then replay the turn that failed. It needs nothing from
this plan.

# What this plan does not do

- Hidden tools on OpenAI, Google, or OpenRouter. Each uses the fallback
  until someone adds it to that client and to `supportsHiddenTools`, in
  smoltalk alone.
- A search tool of any kind.
- A compile-time check that a hidden-tools function cannot raise an
  interrupt. The runtime error in B.5 covers it.
- A change to the router's question in agency-lang.
- A fix for the cache miss at the round cap, which exists today
  (Linear ADI-294).
