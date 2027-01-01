# Agent connections

One Agency agent can offer tools to another. The offering program marks a
node `public`, and `agency listen` or `createAgentHandler` serves it.

```agency
import { Caller } from "std::connect"

def greet(name: string): string {
  return "Hello, " + name
}

public node tools(caller: Caller) {
  if (caller.verified && caller.name == "perry") {
    return [greet]
  }
  return []
}
```

```
agency listen bmo.agency --port 8700 --policy policy.json --keys keys.json
```

Another program connects to it and uses what it offers:

```agency
import { connect, tool } from "std::connect"

node main() {
  const bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry")?
  const greet = tool(bmo, "greet")?
  return greet(name: "Ada")
}
```

The first half of this doc covers the offering side, and "The calling
side" covers `connect` and `tool`. `agency serve http` is a different
feature with a different trust model: see `how-hosted-serving-works.md`.

## Where the code lives

| File | What |
| --- | --- |
| `lib/typeChecker/publicNodes.ts` | The checks on a `public` node's name and parameters. |
| `lib/runtime/connections/messages.ts` | The zod schema of every request and reply. Both sides import it. |
| `lib/runtime/connections/wireTool.ts` | The two functions that convert a tool's description to and from its wire shape. |
| `lib/runtime/connections/agentClient.ts` | The requests the calling side sends, and what each reply becomes. |
| `lib/runtime/connections/replyLimit.ts` | What ends a request that has not finished: a total limit, or a limit on silence. |
| `lib/runtime/connections/avatar.ts` | What both sides check about a picture: its type, read from its bytes, and its hash. |
| `lib/serve/agent/identity.ts` | The identity a handler serves, and the read of its picture file. |
| `lib/runtime/connections/heldConnections.ts` | The connections a run holds, and how a checkpoint's list is merged in. |
| `lib/runtime/connections/streamLines.ts` | Reads a reply that is a stream: the lines of a body, and what each line is. |
| `lib/runtime/connections/remoteRun.ts` | `runRemote`: a call over a connection that holds `parent`, run as `run()` runs a child. |
| `lib/stdlib/connect.ts` | The helpers `std::connect` calls, each reading the run. |
| `lib/serve/agent/connectionStore.ts` | Where connections are kept. |
| `lib/serve/agent/offeredTools.ts` | The checks on what a `tools` node returned. |
| `lib/serve/agent/agentHandler.ts` | The handler: Connect, List, Describe, Call. |
| `lib/serve/agent/agentChat.ts` | The Chat message. |
| `lib/preprocessors/addOfferedCallNode.ts` | Adds the node a tool another agent called runs in. |
| `lib/serve/agent/pausedCalls.ts` | The calls that paused, the host's callback, and `respondToInterrupts`. |
| `lib/serve/agent/scopes.ts` | `holdsScope`, and the run that raises a caller's request for a scope. |
| `lib/serve/agent/callerChannel.ts` | The `ParentChannel` of a served run whose caller is its parent: lines out, decisions in. |
| `lib/serve/agent/callerPauses.ts` | The options such a run is given, where its pause is stored, and `POST /answers`. |
| `lib/serve/agent/callerRoutes.ts` | The three routes of a caller that is a parent: scopes, decisions, answers. |
| `lib/serve/agent/callerToolPauses.ts` | A pause that asks the caller for a tool it lends: sorting it, storing it, and the two caller-tool routes. |
| `lib/stdlib/callerTools.ts` | The helpers behind `callerTools` and `callerTool`: describing a lent function, checking a request, building the callable. |
| `lib/runtime/connections/checkedArgs.ts` | The check both sides make on arguments another agent sent for a function. |
| `lib/serve/agent/keptAliveReply.ts` | The keep-alive beat, and the lines of a reply that is a stream. |
| `lib/serve/agent/ownerPrompt.ts` | The terminal prompt behind `--interactive`. |
| `lib/serve/agent/replies.ts` | What the handler and its chat part share to build a reply. |
| `lib/serve/agent/createAgentHandler.ts` | Loads a compiled program and builds the handler. Exported from `agency-lang/serve`. |
| `lib/serve/agent/agentServer.ts` | The HTTP listener in front of a handler, `startListener`. Exported from `agency-lang/serve`. |
| `lib/serve/agent/provesName.ts` | Checking a caller's key against a held key or a held hash. |
| `lib/cli/serveAgent.ts` | `agency listen`. |
| `lib/serve/agent/listen.ts` | `listen`: serve a program on 127.0.0.1 and add it to the list of agents on this machine. Exported from `agency-lang/serve`. See `docs/dev/agents/agent-listening.md`. |
| `stdlib/connect.agency` | `std::connect`: `connect`, `tool`, the `Caller` and `Connection` types, `callerTool`, and the six effects. |

## The `public` modifier

`public` goes in front of `node`. Two names have a meaning:

- `public node tools(caller: Caller)` returns the functions this caller
  may use.
- `public node chat(caller: Caller, message: string)` answers a message.

Any other public node, and either of these with other parameters, is
refused (`AG7009`, `AG7010`). The check reads only the tree, so every
compile runs it, with the type checker on or off
(`publicNodeRefusals` in `lib/typeChecker/publicNodes.ts`). What a program
offers must not depend on a setting.

The parameter check compares type names. It accepts any type the program
calls `Caller`, including one the program declared itself.

`public` is a word only in front of `node`. It is not reserved, so a
variable named `public` still compiles.

The compiler writes the names of a module's public nodes into the compiled
file as `__publicNodes`. `createAgentHandler` reads the list from the file
it loads. A host passes no list of its own, so it cannot serve a node that
has no `public` in front.

## The messages

| Message | Route | Reply |
| --- | --- | --- |
| Connect | `POST /connect` | The protocol version, a connection id, a secret, and optionally who the agent is. |
| Check | `GET /connection` | `{ connected: true }`, or the 401 every message gets for a connection that is not accepted. |
| Avatar | `GET /avatar` | The bytes of the agent's picture, or a 404 when it has none. |
| List | `GET /tools` | Each offered tool's name and description, and whether chat is offered. |
| Describe | `GET /tools/<name>` | One tool's full description. |
| Call | `POST /call/<tool>` | `{ success: true, value }` or `{ success: false, error }`. |
| Chat | `POST /chat` | The same shape as Call's reply. |
| Scopes | `POST /scopes` | `{ scopes }`: the scopes the connection now holds. |
| Decision | `POST /decisions` | 204, or a 404 when no run of the connection waits for it. |
| Answers | `POST /answers` | A stream, carrying on from where the run paused. |
| Caller tools | `POST /caller-tools` | 204. The descriptions of the tools the caller lends. |
| Caller tool answers | `POST /caller-tool-answers` | The same shape as Call's reply. |

Every message but Connect carries the connection in two headers,
`X-Agency-Connection` and `Authorization: Bearer <secret>`.

Scopes, Decision and Answers are for a caller that is the parent of the
runs it starts.
For such a caller the reply to Call and Chat is a stream of lines, and not
the one JSON value above. See "Scopes" and "A caller as the parent".

The last two are for a caller that lends tools. For such a caller, the
reply to Call, Chat and Caller tool answers can be a request in place of
a result: `{ callerTools: { call, requests } }`. See "Caller tools".

**The wire format is its own type.** Two connected agents can run
different versions of agency-lang. Every shape is stated in
`messages.ts`, which imports no runtime type. `toWireTool` and
`fromWireTool` copy fields by name. A field added to a runtime type does
not reach the wire until someone adds it to `wireToolSchema` and to those
two functions.

`PROTOCOL_VERSION`, which the Connect reply carries as `agency`, is raised
for a change an older agent would misread. It is not raised for a new
route or a new optional field. Identities, scopes and caller tools were
each added that way: an older agent answers a route it does not have with
a 404, and the calling side reads that as "does not support this".

## Each message is a fresh run

List, Describe, and Call each run the `tools` node, and Call then runs one
function, inside a second run. Each is its own run with its own copy of
every global
(`docs/site/guide/state-isolation.md`). Two callers never share state, and
two calls from one caller do not either.

**A tool's run does not start from the conversation.** Only Chat is given
the connection's saved messages. So a tool that sets a global, or adds a
message to its thread, changes nothing a later Chat sees. What a program
keeps for one conversation it keeps outside the run, under the
connection's id, which its nodes are given as `caller.connection` (see
"Connections"). `std::store` is the place for it, and
`agentStore.integration.test.ts` runs the guide's example.

Describe and Call run `tools` again and look the tool up in what it
returned. A caller can only describe or run what the node offers it at
that moment. A function the program has, and `tools` did not return for
this caller, gets the same 404 as a name that does not exist.

A node's result is copied on its way out (`createReturnObject` in
`lib/runtime/utils.ts`), and each function in it is rebuilt from the
process's registry. So the handler holds real functions, though not the
same objects the node returned. Arguments bound with `.partial(...)`
survive the copy.

`checkOffered` refuses a list that is not an array, that holds something
other than a function, that has two functions with one name, or that has
a function named `chat`. The caller gets one fixed sentence, and the
reason goes to the handler's logger.

## Connections

Connect builds a `Caller`:

- `name` is what the caller said.
- `verified` is true when the serving side holds a key for that name and
  the caller sent it. The lookup uses `Object.hasOwn`, because the caller
  picks the name and `keys["constructor"]` is a function.
  The serving side holds a key in `keys`, or a hash of one in `keyHashes`.
  See "Keys and key hashes".
- `sameUser` is true when the caller sent the list key: the key in the
  program's entry in `<agency home>/agents/`, which `listen` writes. The
  name is still what the caller said, and `verified` stays false. A
  program that is not in the list has no list key, so its callers are
  never `sameUser`. See `docs/dev/agents/agent-listening.md`.
- `address` is where the request came from. An app behind a reverse proxy
  must pass the caller's own address in `AgentRequest.address`.
- `callback` is an address the caller gave, or `null`.

**A node is given one field more: `connection`,** the connection's id.
`servedCaller` in `connectionStore.ts` adds it, and is the only place that
builds the caller a node gets (`ServedCaller` in `messages.ts`), so the
`tools` node and the `chat` node are never given different ones. The
stored caller has no `connection`, and neither does the record a policy
rule is checked against: a caller exists before its connection does, and
`callerSchema` is strict.

The connection is then checked against the serving policy.

**`std::incomingConnection` is checked as data and never raised.** No run
exists when a Connect message arrives, so there is nowhere to raise an
interrupt. The handler builds a record with that effect name and the
caller as its data, and passes it to `checkPolicyExplicit`. A rule
approves or rejects it by the caller's name, address, `verified` flag, or
`sameUser` flag.
No `handle` block ever sees it. With no matching rule the connection is
refused.

A `"*"` rule matches this check, as it matches any effect. A serving
policy of `{ "*": [{ "action": "approve" }] }` approves a connection from
anyone. The handler does not special-case this.

Each connection is one file,
`<agency home>/connections/<id>/connection.json`, in a folder made with
`privateDir`. It holds the caller, the time, the chat so far, and a
SHA-256 hash of the secret. The secret itself is returned once, in the
Connect reply, and is not kept. A copy of the folder does not let its
reader use a connection.

An id is `conn-` and twelve hex digits. `isConnectionId` is checked
before an id becomes a path. An unknown id, a wrong secret, and a request
with no headers all get the same 401.

**A connection is checked again on every message.** A connection outlives
the server that made it, and the keys and the policy can change in
between. `stillWelcome` in `agentHandler.ts` refuses a connection that
would not be made today:

- A caller let in by a key is refused once that key is removed or
  changed. The connection stores a hash of the key that let it in: the
  key held for its name, or the list key (`keyStillHolds` in
  `provesName.ts`).
- A `sameUser` caller is refused once its name gets a key of its own.
- A caller the policy no longer approves is refused.

Both get the same 401, and the caller has to connect again.

Nothing removes a connection's folder, and a connection has no age limit.
Under a policy that approves broadly, each Connect adds one.

### Who the agent is

Connect's reply can say who accepted the connection:

```ts
{ agency: 1, id, secret, agent: { name, description, avatar } }
// avatar: { type: "image/png" | "image/jpeg", bytes, hash } | null
```

A host gives the identity to `createAgentHandler` or `listen` as
`identity: { name, description, avatarFile }`. `agency listen` builds it
from `--name`, `--description` and `--avatar <file>`. `listen` fills in
what is left out from the list's own name and description.
`agency agent --listen` goes through `listen`, so it says its list name
and description, and has no picture.

- **With no identity, the reply has no `agent` field.** It is then what an
  agent built before identities sends, byte for byte. `PROTOCOL_VERSION`
  did not change: a caller does not check the reply strictly, so an older
  one ignores the field.
- **A bad identity never fails a connection.** `connectReplySchema` reads
  an `agent` that does not fit, such as a name over 64 characters, as
  absent (`.catch(undefined)`). The caller then gets `connection.agent ==
  null`.
- **The limits count characters, not UTF-16 units:** 64 for the name and
  200 for the description. An emoji counts as one, as it does in a list
  entry's description (`entryDescription`), so a description the list
  accepts is never refused here.
- **The picture is read once, when the handler is made.** A file that is
  over 262,144 bytes, or is not a PNG or a JPEG, stops the handler from
  being made, with the reason. A file changed later changes nothing.
- **The type comes from the file's first bytes** (`imageTypeOf` in
  `avatar.ts`), never from its name. An SVG can carry scripts, and one
  named `bmo.png` must not be served.
- **`GET /avatar` is answered from the connection alone,** as Check is. It
  runs no node. It needs the connection's id and secret, so only a caller
  the policy approved can fetch the picture.
- **`listen` sets the name after the handler is made.** The list gives a
  second copy the name `bmo-2`, and that is known only once the port is.
  So the handler reads `config.identity` at every Connect, and
  `startListening` replaces the name on the object it passed. It does
  that only when the host gave no name of its own.
- **`AgentReply` has an optional `bytes`.** A listener of an app's own
  that serves a picture must send `bytes.data` with `bytes.type` as the
  `Content-Type`. One that ignores the field sends `null` as JSON.

### Keys and key hashes

`createAgentHandler` takes each known caller's key in `keys`, by name. A
host that makes keys for its users would then store every key as plain
text, and anyone who could read that store could connect as the caller.
So it can pass `keyHashes` in place of `keys`:

```ts
import { createAgentHandler, hashKey } from "agency-lang/serve";

const keyHashes = { perry: hashKey(key) };   // the host keeps only this
const agent = await createAgentHandler(compiledPath, { policy, keyHashes });
```

- **Both are compared as hashes** (`lib/serve/agent/provesName.ts`).
  `provesName` hashes the key the caller sent and compares it, in constant
  time, with `heldKeyHash`: the hash of the held key, or the held hash
  itself. It returns which key matched, `{ by: "name", keyHash }` or
  `{ by: "list", keyHash }`, or null. Connect stores that `keyHash`, so
  `stillWelcome` works the same for a held key, a held hash, and the list
  key.
- **The list key never proves a name that has a key of its own.** A
  Connect that sends the list key under such a name gets a 403, whatever
  the policy says (`misusesListKey`).
- **`hashKey` is a plain SHA-256 with no salt.** That protects a long
  random key and nothing shorter. A host makes the key itself and never
  stores the hash of one a person typed.
- **The handler holds the host's own two objects.** They are read at every
  Connect and on every message. A host adds a caller by adding an entry,
  and ends a caller's connections by removing one, with no new handler.
- **Two checks run when the handler is made, and not again.** Every value
  in `keyHashes` must be 64 lowercase hex digits, which is what `hashKey`
  writes. A host that stored the key itself there would verify nobody,
  with nothing to say why, and every rule on `verified` would stop
  matching. And no name may be in both objects. An entry added later is
  not checked, and a name later added to both uses its key.
- **`agency listen --keys` reads plain keys.** Its file is written by a
  person, who has the keys anyway.

### Writing rules for `std::incomingConnection`

Three things about how a policy rule matches a caller:

- A pattern is a string, so a rule on a flag is `"verified": "true"` or
  `"sameUser": "true"`.
  A policy file with `true` fails validation. A policy object an app
  passes to `createAgentHandler` is not validated, and a boolean there
  never matches.
- A server bound to `::` sees an IPv4 caller as `::ffff:10.0.0.2`. A rule
  on `address: "10.0.0.2"` does not match it.
- A name is what the caller said, and patterns are case-sensitive. A rule
  that rejects `mallory` does not stop `Mallory`. Approve the callers you
  know by `verified` and name, and reject the rest.

## Interrupts

Every run the handler starts has the serving policy as its root handler,
through `InvocationOptions.policy`.

- A rule that approves an interrupt settles it. The caller never learns
  it was raised.
- A rule that rejects it makes the tool fail.
- An interrupt that no handler and no rule settles goes to the agent's
  owner, when the host can ask them. See "Asking the owner". With nobody
  to ask, it is rejected.

A caller that holds no scope is never sent an interrupt, its data, or a
checkpoint. A caller that holds the `parent` scope is sent the interrupts
its own runs raise, and answers them in the owner's place. It is never
sent a checkpoint either. See "A caller as the parent".

## Scopes

A scope is a permission a caller holds on one connection. There is one,
`parent`: the caller is the parent of the runs it starts, as a program is
of a `run()` it calls. The request and the reply hold a list, so a
narrower scope can be added later.

```
POST /scopes    { scopes: ["parent"] }
            →   { scopes: ["parent"] }     or     { scopes: [] }
```

The reply names what the connection holds from then on. Asking again
replaces it, and a request for `{ scopes: [] }` gives the scope up.

### Who can hold one

**Only a caller whose identity is proven:** one that is `verified` or
`sameUser`. `createScopeRequests` in `scopes.ts` answers any other caller
with `{ scopes: [] }` before a rule or a person sees the request.

**`holdsScope(connection, scope)` is the one way a scope is read.** It is
true when the stored connection has the scope and its caller is still
`verified` or `sameUser`. So a scope written into `connection.json` by
hand does nothing for a caller that proved no name. Every route below
calls it when a request arrives, and not only when a run starts.

A grant is data on the connection: `scopes` in `connection.json`, which a
connection stored before scopes reads as none. It ends when the
connection does: when the key is removed or changed, or the policy stops
approving the caller. A caller that connects again asks again.

### Who decides

**The request is raised as an interrupt, `std::connectionScope`,** in a
run of the served program. Its data is the caller's `name`, `verified`,
`sameUser` and `address`, and the `scope`. Then the usual three things
can answer it:

- **A rule in the serving policy.** This suits an agent in a container.

  ```json
  {
    "std::connectionScope": [
      { "match": { "scope": "parent", "name": "perry", "verified": "true" }, "action": "approve" }
    ]
  }
  ```

- **The owner,** when no rule answers and the host can ask: the prompt of
  `agency listen --interactive`, or `onUnansweredInterrupts`, which is
  told `call: { type: "scopes" }`. The caller's request stays open
  meanwhile, as a call's does.
- **Nobody.** Then it is rejected, and the caller holds nothing.
  `agency listen` adds no rule for it, not even for the same user.

Easy to miss:

- **A `"*"` rule does not grant a scope.** An approve-all policy approves
  what the agent does. It does not hand the agent to a caller. The run
  that raises the request is given the serving policy without its `"*"`
  rules (`withoutStarRules`), so only a rule under
  `std::connectionScope` grants, or the owner.
- **The effect and the function that raises it are in the prelude,**
  `stdlib/index.agency`, beside `_invokeOffered`. A served program need
  not load `std::connect`, and a run paused in a module that is not
  loaded cannot resume. `createAgentHandlerWith` reads the function,
  `_grantScopes`, from the compiled program's `__toolRegistry` under the
  key `stdlib/index.agency:_grantScopes`, with no import. The handler
  runs it inside `__callOffered`, as it runs a tool, so a pause is an
  ordinary pause and goes through `pausedCalls.settle`.
- **The registry belongs to the process, not to the compiled file.** So a
  program compiled before scopes still has `_grantScopes` once it loads
  the new standard library, and needs no recompile. Without the function
  the route answers 404, which a caller reads as nothing granted.
- **The request's run never has a parent.** Otherwise a caller that holds
  the scope and asks again would answer its own request. The `tools` node
  never has one either: it runs for List and Describe as well as Call,
  and it decides what a caller is offered.
- **Asking clears what the connection held before the question is
  raised.** A request that nobody answers in time is told `{ scopes: [] }`,
  and that has to be true.
- **The owner's prompt is asked about one scope at a time.** Each is a
  pause of its own with a decider of its own, so an "always" answer
  covers nothing later. A lasting grant is a rule the owner writes.
- **An unknown scope is dropped before anything runs.** It is never
  granted, and nobody is asked about it.
- **The serving log records it:** who asked, for what, and what was
  granted.

## A caller as the parent

A run started over a connection that holds `parent` has that caller as
its parent. Everything a `run()` child sends its parent process, the run
sends its caller, in the same messages
(`docs/dev/runtime/subprocess-ipc.md`, "A run's parent"). The run keeps
its own policy, budget and locks. Only three things go to the caller: an
interrupt, a callback, and spend.

**Two things must both be true, or nothing changes:** the connection
holds the scope, and the listener passed `writeLine` in its
`AgentRequest`. `createCallerParents` in `callerPauses.ts` returns null
otherwise, and the call is answered byte for byte as it was before
scopes: one JSON value, the owner asked about a pause, a wait in memory
until the owner answers or the caller hangs up, and a rejected chat turn
dropped.

### The stream

The reply to Call, Chat and Answers is then
`Content-Type: application/x-ndjson`: one JSON value on each line. The
keep-alive space is still sent, so a reader skips a line that is only
white space.

| Line | Shape | Ends the reply |
| --- | --- | --- |
| `interrupt` | `{ type, interruptId, interrupt: { effect, message, data, origin, expectsValue?, alwaysScope?, from? } }` | No |
| `callback` | `{ type, name, data }` | No |
| `invocationUsage` | `{ type, cost?, tokens?, unpricedCallCount?, entry?, provider?, attributionLost? }` | No |
| `invocationUsageIncomplete` | `{ type }` | No |
| `interrupted` | `{ type, interrupts: [{ type, interruptId, runId, effect, message, data, origin, expectsValue?, alwaysScope?, from? }] }` | Yes |
| `result` | `{ type, reply }`, where `reply` is Call's reply | Yes |

These are `IpcInterruptMessage`, `IpcCallbackMessage`,
`IpcInvocationUsageMessage`, `IpcInvocationUsageIncompleteMessage` and
`IpcInterruptedMessage` without its checkpoint. `messages.ts` states each
in full as a zod schema, and `messages.test.ts` has a type test that
fails to compile when one stops agreeing with the runtime's type.

**`alwaysScope` is the fields the agent's effect declares with `@always`.**
It is on both lines, so an app that shows the paused interrupt offers the
same "always approve when" as a handler that is asked during the call. The
caller reads a malformed one as missing, and the call carries on. What the
caller accepts in it is in '"Always" for another agent' in
`docs/dev/agents/approval-policies.md`.

**A value that is undefined is missing from the line.** JSON leaves out a
key whose value is undefined, and `z.unknown()` refuses an object that
lacks the key. A plain `approve()` has no value, a raise may have no data,
and a tool may return nothing. So every such value in `messages.ts` is
read with `anyValue`, which takes a missing key as undefined. A test that
hands a schema an object it built, with no trip through JSON, does not
see the difference.

A request may carry two headers:

- **`x-agency-callbacks`:** the callback names the caller has, with
  commas between them. Only those are written. Without the header every
  callback but `onLog` is, and with an empty one none is. `onLog` is each
  line of the run's log, so it is written only to a caller that names it.
  A caller that has a parent of its own names every callback when someone
  above it wants the log, and otherwise sends no header
  (`callbacksToAskFor`).
- **`x-agency-trace`:** the caller's trace id, which is its run id. The
  served run's id starts with it: `<caller's trace id>-<10 characters of
  the run's own>` (`servedRunId` in `messages.ts`). That id is the run's
  `InvocationOptions.traceId`.

  - **Read both sides as one trace by the start of the id.** The served
    run's events have a `trace_id` that starts with the caller's and is
    11 characters longer (`isServedRunOf`). They are not under the
    caller's trace id itself. `isServedUnder` also takes a run that such
    a run started. Both are exported from `agency-lang/logs`.
  - **The run does not take the caller's id as it is.** One caller run
    sends the same id on every call, and a model that calls two of this
    agent's tools in one round makes two runs at once in this process.
    A run's trace file (`<traceDir>/<runId>.agencytrace`) and its kept
    log writer (`writerForRun`) are found by run id, so two runs with
    one id would write one file. A `run()` child can share its parent's
    id because each child is a process of its own.
  - **The runtime has no trace id apart from the run id.** A checkpoint
    saves one id, a resume is given one id, and the statelog client is
    made with it. That is why the caller's id is in the run id, and is
    not kept beside it.
  - **A resume keeps the id the run started with.** `POST /answers`
    carries the header too, and the id made from it is ignored, as
    every `traceId` given to a resume is.
  - **A value that cannot be used is ignored,** and the run gets a fresh
    id. That is any value not of the shape the runtime mints,
    `[A-Za-z0-9_-]{1,64}`, and one longer than 53 characters, which
    would make a run id longer than 64. So is the header of a connection
    that holds no scope: the id becomes part of a file name here.

### How a run is given its caller

The handler builds the options for each call. For a parent they are the
serving policy and three more (`createCallerParents`):

- `parent`: the channel `callerChannel.ts` makes for this one run. Its
  `send` writes a line. Its `onMessage` hears the decisions for this
  run's interrupts.
- `signal`: aborted when the caller's request closes. A caller that drops
  its call stops the run, as a parent process that goes away stops its
  child. The run stops where `abortSignal` stops one: at its next model
  call, sleep, fetch or other step that takes the signal. A loop of
  plain statements runs to its end.
- `traceId`: the run's id, made from the header above.

**They are given again on every resume,** as the policy is. A checkpoint
holds none of them. `OfferedRun.invocation` carries them to
`pausedCalls`.

### Decisions

```
POST /decisions   { interruptId, outcome }   →   204
```

`outcome` is a `HandlerChainOutcome`: `approved` or `rejected` with a
value, `propagated`, or `noResponse`. It is what the caller's own handler
chain said, never a verdict. The run merges it with its own chain's
outcome (`mergeChainOutcomes`), by the table for a child process:

| The agent's chain | The caller's chain | Outcome |
| --- | --- | --- |
| reject | (never asked) | rejected |
| any | reject | rejected |
| propagate | approve / no response | goes to the caller's user |
| any | propagate | goes to the caller's user |
| approve | no response | approved |
| no response | approve | approved |
| no response | no response | goes to the caller's user |

- **An interrupt the agent's own handlers or policy reject is never
  sent.** The serving policy is still the inner part of the chain, and a
  reject there is final.
- **Only the connection that made the call may decide.** The waits are
  kept by connection id first, and then by interrupt id. A decision from
  another connection, or for an interrupt that is not waiting, is a 404
  with "This agent is no longer waiting for that answer." The run still
  waits.
- **A decision that does not come is a rejection, once the caller has
  gone.** No time ends the wait. It ends when the request's signal aborts,
  which is why `AgentRequest.signal` is required. It also ends when the
  request is over (`close` in `callerChannel.ts`): an interrupt that
  still waits then, or that the run sends afterwards, is rejected with
  "The caller did not answer." Nothing sends one that late today. The
  rule is there so that code which keeps working after its node returns
  can never wait forever.
- **The owner is not asked about such a run.** By granting the scope they
  handed that to the caller.

### A paused run

"Goes to the caller's user" means the run pauses, as any Agency run does
when nobody settled an interrupt. For a run with a parent
(`keepForCaller` in `callerPauses.ts`):

1. The run is written to
   `<agency home>/connections/<id>/paused/<pausedAt>-<tool|chat>-<interruptId>.json`:
   what was called, and the interrupts as the run returned them,
   checkpoint and all. The file store uses checkpoint I/O for the shared
   checkpoint, so an encryption key on the store's host protects it on disk.
2. The reply ends with an `interrupted` line. It holds the fields
   `serializedInterruptSchema` names and no others
   (`withoutCheckpoints`). The checkpoint holds this agent's
   conversation, and it never leaves.
3. Nothing is kept in memory, there is no deadline, and
   `onUnansweredInterrupts` is not called.

The caller answers later:

```
POST /answers   { answers: [{ interruptId, response }] }   →   the stream, carrying on
```

`response` is `{ type: "approve", value? }` or `{ type: "reject", value? }`,
the shape `agency attach` uses. The handler resumes the run with the new
request's `parent`, `signal` and trace, and the reply is a stream that
ends with `result` or with `interrupted` again.

- **The answers must name every interrupt of the run exactly once,** in
  any order. Otherwise the reply is a 400 and the run stays stored.
- **Only the connection that made the call can answer.** A paused run is
  looked up in the folder of the connection the request names, so
  another connection's answer finds nothing and gets the 404 above.
- **A run is answered once.** `takePausedRun` renames the file to
  `taken-<when>-<random>` before it reads it. Of two answers for one
  run, the second finds no file to rename.
- **A `taken-` file can be left behind.** A process that dies between
  the rename and the remove leaves one, and it holds a checkpoint.
  Nothing resumes from it. `removePausedRuns` with no `only` deletes
  every one. `savePausedRun` deletes those taken more than a minute ago:
  a younger one may belong to a take that is still reading it, and
  deleting that would lose a run whose answer just arrived.
- **It works after a restart.** Nothing about a paused run is in memory,
  so a handler made later on the same store resumes it.
- **A rejection resumes the run,** for a tool and for chat. The run's own
  code sees the failure, and a model is told its tool was rejected and
  carries on. Without a parent, a rejected chat turn is dropped.
- **A checkpoint cannot resume once the program's compiled code has
  changed.** The answer then ends with `{ success: false, error: "This
  agent was updated while the call waited, so it cannot carry on. Ask
  again." }`, and the run is not put back. The handler tells this failure
  by the error's name, `CheckpointCodeChangedError`: the compiled program
  has its own copy of the runtime's classes.
- **File names carry what the store needs to list.** A file holds a
  checkpoint and can be large. Counting, finding the oldest and finding a
  chat turn read only the folder.

Where a paused run is removed:

- When it is answered.
- When one more than the limit is stored on its connection. A connection
  keeps a hundred (`PAUSED_RUN_LIMIT`) unless the host gives
  `pausedRunLimit` to `createAgentHandler`, `listen` or
  `fileConnectionStore`. One more takes the place of the oldest, whose
  answer then gets the 404. Each paused run is a file that holds a
  checkpoint, so the limit is also a limit on disk. A refusal in place of
  the eviction would let a caller that crashed fill its connection for
  good, since nothing else removes its runs.
- When the next Chat arrives on its connection, for a paused chat turn.
  See "Chat".
- When a request finds that its connection is no longer welcome. That
  removes every paused run of the connection, since nobody could answer
  them. Nothing ends a connection by itself, so a connection nobody uses
  again keeps its paused runs.

### Limits on the stream

A callback crosses whole, and a model call's can be megabytes.

- **A line is at most 8 MiB** (`STREAM_LINE_MAX_BYTES`). A larger
  `callback` line is dropped and logged. A larger `interrupt`,
  `interrupted` or `result` line ends the call with `{ type: "result",
  reply: { success: false, error: "The agent's reply was too large to
  send." } }`. For an `interrupt` line the run is stopped first. A pause
  whose `interrupted` line is too large is not stored: its caller could
  never learn the ids to answer.
- **A `callback` line is dropped while more than 16 MiB of the reply is
  written and not yet sent** (`UNSENT_MAX_BYTES`). A caller that reads
  slowly loses events, and the server's memory stays bounded. The
  listener reports the number as `AgentRequest.unsentBytes`. An `onLog`
  line is dropped past 8 MiB (`UNSENT_LOG_MAX_BYTES`), so the log is lost
  before the events a caller shows.
- **`from` is cut to `{ name, via }`** on an `interrupt` line and an
  `interrupted` line. A served run that is itself a caller has an
  interrupt's whole source, and its groups, addresses and connection ids
  are never sent on. Both lines go through their schema, which keeps the
  fields it names and no others.
- **An `error` message writes nothing.** The runtime sends one on the
  channel when an interrupt cannot be serialized, and has already
  rejected that interrupt in the run. The handler logs it.

## Asking the owner

### A tool runs inside a node

A function run from outside a node cannot pause, because a checkpoint
names the node to restart. So the compiler adds one node to every file
that has `public node tools` (`lib/preprocessors/addOfferedCallNode.ts`):

```agency
node __callOffered(tool: any, args: any) {
  return _invokeOffered(tool, args)
}
```

The handler runs a tool another agent called with
`program.runNode("__callOffered", { tool, args })`. An interrupt nobody
settled then pauses the run the ordinary way, and the node returns its
interrupts with their checkpoint.

- The node is built as a tree. The parser refuses every name that starts
  with `__` (`docs/dev/language/reserved-names.md`), so text would not
  parse, and no program can define this node itself.
- `_invokeOffered` is a prelude function in `stdlib/index.agency`, as
  `_guard` is for the guard construct. It calls a function value with its
  arguments given by name.
- **A program may not bind `_invokeOffered` or `_guard`.** A `def`, a
  global, a type, or an import of either name at the top of a file would
  be what the compiler's code calls. Keeping the prelude import does not
  stop it: esbuild drops an import that a declaration of the same name
  replaces. So both compile paths refuse such a program with AG4002
  (`compilerHelperRefusals` in `lib/typeChecker/compilerHelperNames.ts`),
  with the type checker on or off.
- The pass runs right after `liftCallbackBlocks`, in both places that
  runs: `lib/compiler/prepareProgram.ts` and `lib/compiler/buildSession.ts`.
- The node is not exported and is not in `__publicNodes`.
- The compiled file exports `__offeredCallNode` when the node was added.
  `createAgentHandler` refuses a file without it and says to recompile.

### The host is told, and answers later

```ts
const agent = await createAgentHandler("dist/agent/agent.js", {
  policy,
  onUnansweredInterrupts: async ({ caller, call, interrupts }) => {
    await showCard({ caller, call, interrupts });
  },
});

// when the person answers:
await agent.respondToInterrupts(interrupts, [approve()]);
```

This is the way any TypeScript host answers an interrupt: the run stops,
its interrupts come back as data, and the host resumes it
(`docs/site/guide/interrupts-from-typescript.md`). The handler started the
run, so the callback is how the host learns that it stopped. The callback
decides nothing and returns nothing the handler reads.

`lib/serve/agent/pausedCalls.ts` keeps one entry for each paused call,
keyed by the first interrupt's id. The entry holds the interrupts the run
returned, the function that answers the caller's open request, and the
request's signal.

- **The handler does not wait for the callback.** It stores the entry and
  then calls. `respondToInterrupts` returns `pausedAgain` as soon as a
  second pause is stored. A host whose callback answers one paused call at
  a time would otherwise wait on itself: the second callback for the first
  to end, the first for `respondToInterrupts`, and `respondToInterrupts`
  for the second.
- **A resume starts from what the entry holds.** The host's array only
  finds the entry. A host that stored the interrupts and read them back
  passes a different array, and that array is not what gets resumed. The
  entry's objects are the ones the callback was given, so a host that
  edits those in place does change what is resumed.
- **A call that pauses after its caller left is not kept.** The host is
  not told, and nothing is resumed.
- **`onPausedCallEnded(call, reason)` says a call ended with no answer.**
  The reason is `"callerLeft"`: the caller closed its request. `call` is
  the object the host was given. It is not called for a call that was
  answered. A host takes down what it showed its owner.
- **A reply that cannot be built still answers the caller.** A chat turn's
  save can fail after its resume. The caller then gets a 500, and the
  connection's "one Chat at a time" mark is released.
- **An entry is taken out before its resume starts.** A second answer to
  the same interrupts finds nothing and returns `nobodyWaiting`.
- **The policy is passed again on every resume.** A checkpoint holds no
  handlers, so a resume without it would run the rest of the call under no
  policy.
- **A callback that fails is no callback.** One that throws, or whose
  promise rejects, is logged, and the interrupts are rejected.
- **With no callback, the handler resumes with a rejection for each
  interrupt.** The raise site gets an ordinary rejection, and the tool's
  own code can carry on past it.

### When the caller stops waiting

A paused call has no time limit. It waits for the owner for as long as
its caller waits, and the caller has no limit on a call's total time
(see "A call"). One thing takes an entry out other than an answer: the
request's `signal` fires. `agentServer.ts` aborts it when the caller's
connection closes before the reply is written. An app with its own
listener passes its own, and `AgentRequest.signal` is required for that
reason: with no signal, nothing would ever end the wait. After the signal
fires, `respondToInterrupts` runs nothing and returns `nobodyWaiting`,
and `onPausedCallEnded` is told `"callerLeft"`. A call that pauses after
its caller left is not kept, and the host is not told.

A call whose caller left may still have run: the owner can approve just
before the caller hangs up, and the tool then finishes after nobody is
waiting for it.

Agency bounds work with guards. A caller that wants to wait less wraps
the call in a guard of its own, and an agent that wants to bound the work
it does for others gives its served node a guard, as `served.agency`
does for `agency agent --listen`.

### `agency listen --interactive`

`lib/serve/agent/ownerPrompt.ts` is a callback that prompts at the
terminal with the prompt `agency run --interactive` shows.

- Paused calls come from different runs, so the run's own lock does not
  cover them. The callback keeps one promise chain, and each paused call
  waits for the one before it.
- Before a queued prompt is shown, the callback checks `isWaiting`, and
  skips a call whose caller has left.
- Each paused call gets a decider of its own. An "always" answer covers
  that call's interrupts and no other caller's.
- **The caller's name is shown as data.** The caller chose it, so
  `callerLabel` replaces its control characters, quotes it, and says
  whether a key proved it: `"perry" (verified) called the tool
  getWorkouts.` A caller that sent the list key is
  `"perry" (same user, not verified)`. The log lines in `pausedCalls.ts` use the same label.
- The prompt's message can hold a caller's argument, when a tool builds
  its message from one. `formatInterruptPrompt` replaces the message's
  control characters for every prompt, so no message can move the cursor
  or redraw the question.
- With no terminal, the flag is refused at startup.

### What does not ask the owner

- **The `tools` node.** It is a node, so an interrupt nobody answers there
  returns a checkpoint. The handler logs the effect, drops the checkpoint,
  and replies that the tool list could not be read. This node runs for
  List and Describe as well as Call, and it exists to pick tools from the
  caller's name.
- **An incoming connection.** The serving policy alone decides it.

## A function run from outside a node

**It rejects what nobody answered.** This covers every host that calls an
exported function: `agency serve http`, `agency serve mcp`, and an app
that calls a module's `__invokeFunction`. This server no longer does,
because it calls a tool inside a node. Such a call runs one time with no
node to pause at.
`runExportedFunctionCore` sets `cannotPause` on the run's context once the
module's top-level code has run. `renderVerdict` in
`lib/runtime/interrupts.ts` reads it after the whole handler chain has
run: an approval or a rejection from any handler has already returned by
then, so this changes only the case where nobody answered. The raise site
gets an ordinary rejection, its failure has `rejected: true`, and the
function's own code can carry on past it, as it can past any rejection.

**The rule holds across a subprocess.** A tool can run code in a child
process, as a learned tool does and as `run()` does. The child's raise
that its own chain did not settle is sent to this process, which reports
its chain's outcome for the child to merge
(`docs/dev/runtime/subprocess-ipc.md`). "No answer" from both sides would
make the child pause and hand its interrupts back, and a run that cannot
pause has nowhere to put them. So `handleInterruptMessage` in
`lib/runtime/ipc.ts` reports a rejection for what a `cannotPause` run's
chain left unsettled (`outcomeForRunThatCannotPause`). A rejection from
the parent is final in the child, so the child rejects at the raise.

A raise from a module's top-level code happens before the flag is set. It
keeps the error that tells the author to wrap the call in a handler.

## What a caller is sent

A caller's arguments are checked before a tool runs (`checkedArgs`). An
alias is renamed to its parameter. A name the tool does not take is
refused, and that includes an argument the program bound with
`.partial(...)`. The values are checked against the tool's own schema. A
refusal is a 400 that names the argument, so a calling model can correct
itself.

A call's reply is one of these:

| What happened | Reply |
| --- | --- |
| The tool returned a value | `{ success: true, value }` |
| The tool's interrupt was rejected: by a rule, by the owner, or because nobody could be asked or answered in time | `{ success: false, error: "The call was not approved." }` |
| The tool returned a failure | `{ success: false, error }` with the failure's message |

The handler tells the second row from the third by the failure's
`rejected` flag. It logs the rejection's own message, which can name the
effect.

**An exception's message reaches the caller.** When a tool's body throws,
the runtime turns the exception into a failure. That failure has the same
fields as one the tool returned with `failure("no workouts")`, so the
handler cannot tell them apart, and it sends the message. An exception
can hold a file path or another service's reply. A tool that can throw
text a caller should not see has to catch it and return its own failure.

A tool that catches a rejection and builds a new failure from its text
sends that text too.

## The listener

`agency serve http` refuses to listen on a non-loopback address with no
API key. `startListener` has no server-wide key: each connection has a
secret of its own, and the serving policy decides Connect.

**The `Host` check is always on.** `agency serve http` skips it on a
non-loopback address, because its API key stops DNS rebinding there. This
server has no such key, and Connect takes no credential. A web page that
someone on the network opens can point its own domain at this server's
address. The page could then send Connect and read the reply, which
carries the new connection's secret. A rule that approves by `address`
does not stop it, because the request comes from the reader's own
machine.

The page's requests carry the page's domain as `Host`. A caller that was
given this agent's address carries that address. So a request must name
one of these (`agentAllowedHosts`):

- the bound address;
- a name given with `--allowed-host`, such as a Tailscale name;
- for a loopback address, the loopback names.

`--host 0.0.0.0` names no host, so it is refused at startup unless at
least one `--allowed-host` is given.

The check answers a refused request with 403, as the serving policy's
refusal of Connect does. The two bodies differ, and the policy's carries
`DECLINED_ERROR` from `messages.ts`. `connect` reports "declined" only for
that body. For any other 403 it says the agent does not answer to the
name the caller used, so the owner adds the name and does not go looking
in the policy file.

### A reply that takes a long time

Node's built-in `fetch` gives up on a reply whose headers take 300
seconds to arrive, and again when its body is silent for 300 seconds. A
tool that waits for its owner, or an agent that works for ten minutes,
takes longer. Measured on Node 25.1: a reply held for 330 seconds failed
at 301 seconds with `UND_ERR_HEADERS_TIMEOUT`.

So `startListener` keeps a slow reply alive (`keptAliveReply.ts`):

1. The handler calls `request.onRunStarted()` when a tool or a chat turn
   starts to run. A request that is refused never calls it.
2. From then on, every 20 seconds, the server sends a space. The first
   one is preceded by the response's headers, with status 200.
3. When the reply is ready it is written after the spaces. A space before
   JSON is still JSON, so `response.json()` on the calling side reads it
   as it would have. The same 330-second reply sent this way was read
   correctly.

Two rules follow from sending the status before the result is known:

- **Every reply after a run has started is a 200.** A tool's result, a
  chat's, and "The call was not approved." already were. A reply that
  could not be built is `{ success: false, error: "The agent could not
  answer." }` with a 200, where it was a 500.
- **A reply that is ready before the first space is sent as it is**, with
  its own status and no spaces. So a request that is refused keeps its
  401, 404, 400, or 409.

If the handler throws, or returns another status, after the headers have
gone, the caller gets that same failure body and the reason goes to the
log.

The caller relies on the beat. A call, an answer and a scope request
have no limit on their total time. The caller fails one only when its
body brings no byte for `SILENCE_LIMIT_MS`, 90 seconds
(`replyLimit.ts`), which is four missed beats: an agent that died, or a
network that dropped. The clock starts when the headers arrive and
starts again with every chunk read, a space included. Before the headers
the wait is the platform's, 300 seconds on Node. The failure is "The
agent at `…` stopped answering.", on the plain path and the streamed
one. A reply whose connection drops after its headers arrived, as when
the agent's process is killed, fails at once with "The agent at `…`
stopped before its reply was whole.", on both paths too. "Could not
reach an agent" is kept for a request that got no headers at all. The
handshake requests (Connect, List, Describe, Check, a decision) keep a
total limit of 30 seconds instead: a request has one limit or the other,
never neither. An agent that is alive and stuck still beats, so nothing
here ends its call. The caller's own guard does, as it does for any
stuck tool.

### What a listener of an app's own must do

An app that calls `createAgentHandler` needs a listener. It can start the
one `agency listen` uses, which `agency-lang/serve` exports:

```ts
startListener({ handler: agent.handle, port: 8700, allowedHosts, logger });
```

An app that passes requests to `agent.handle` from a server of its own has
to do what that listener does:

- **Check the `Host` header**, as above.
- **Pass `signal`**, aborted when the caller's connection closes, so a
  call held for its owner is dropped when the caller leaves. It is
  required: nothing else ends that wait.
- **Keep a slow reply alive after `onRunStarted`**, as above, or its
  callers stop waiting: at 90 seconds of silence once the headers have
  gone, and at five minutes before. A listener that does must also
  turn a handler that throws into the 200 failure body, because by then
  its status has gone. `handle` can throw after a run has started: a chat
  turn's save can fail.
- **Send a 204 with no body.** `POST /decisions` answers
  `{ status: 204, body: null }`.

To let a caller be the parent of its runs, a listener does four more
things. One that does none of them still works: no run it starts has a
parent, and every reply is as it was before scopes.

- **Pass `writeLine`.** It writes one line of a stream: the value as
  JSON, then a newline. The handler calls it only for a caller that
  holds the scope.
- **Send `Content-Type: application/x-ndjson` for a stream.** The handler
  calls `onRunStarted("stream")` when the reply will be one, so headers
  sent early for the keep-alive name the right type. A reply with
  `stream: true` is the stream's last line: write `body` as one more
  line and end the response.
- **End a stream that fails with a `result` line.** When `handle` throws,
  or returns a reply without `stream: true`, after a line was written,
  the last line is `{ type: "result", reply: { success: false, error:
  "The agent could not answer." } }`.
- **Pass `unsentBytes`, `callbacks` and `trace`:** how much of the reply
  is written and not yet sent, and the `x-agency-callbacks` and
  `x-agency-trace` headers as they were sent.

### Behind a proxy

An agent often runs where its caller cannot reach the port directly: a
cloud sandbox, a tunnel, a reverse proxy. The caller then talks to the
proxy. Nothing in this code knows a proxy is there, so each part below
behaves in a way that is easy to get wrong. The user guide's "Behind a
proxy or in a hosted sandbox" gives owners the short version.

**The `Host` check reads `Host` and nothing else.** `isHostAllowed`
(`lib/serve/http/security.ts`) compares `req.headers.host`, port
stripped, with the allowed names. It never reads `X-Forwarded-Host`. A
proxy may replace `Host`: Daytona's sends `localhost:8700`, and puts the
name the caller used in `X-Forwarded-Host`. The owner then passes
`--allowed-host localhost`, and the check passes every request the proxy
forwards. That is expected: the proxy's own access control takes over the
job the check does against DNS rebinding. Reading `X-Forwarded-Host`
instead would undo the check. A web page cannot set `Host`, but it can
set `X-Forwarded-Host`, so a page that rebinds a name to this agent could
send whatever name the check allows. (`curl` can set `Host` too, but the
check is not there to stop `curl`: it stops a page in someone's
browser.)

**A refused `Host` names itself.** Behind a proxy that rewrites `Host`,
the name to allow is not the one in the caller's address, and nothing
else tells the owner what it is. So the 403 carries it, port removed, as
`{"error":"Forbidden host","host":"localhost"}`, and the request's log
line ends `: host "localhost" is not allowed`. `connectRefusal`
(`lib/runtime/connections/agentClient.ts`) puts that name in its
message, and falls back to the address's own name for an agent that
sends none. The name is the other side's text: the server replaces
control characters and cuts it to 100 characters (`refusedHostName` in
`security.ts`), and the client uses it only when it looks like a host
name, because a model may read the message.

**`connect` sends only Agency's headers.** `headersFor` and
`parentHeaders` in `agentClient.ts` send `Content-Type`, the connection
headers and the parent headers. `connect` takes no headers of the
caller's. So a proxy that wants a token in a header cannot be reached.
The address has to carry everything: Daytona's signed preview URL puts
its token in the host name, and works. Its plain preview URL, which wants
`X-Daytona-Preview-Token`, does not.

**`caller.address` is the proxy's.** `agentServer.ts` sets it from
`req.socket.remoteAddress`, so a serving rule on `address` cannot tell
callers behind one proxy apart. See "Connections".

**A stream needs a proxy that passes lines on.** A proxy that buffers a
reply until it ends makes the caller's callbacks fire only at the end,
and undoes the keep-alive of "A reply that takes a long time", so a call
over 300 seconds fails. A proxy that caps a request's total time ends a
call that runs longer, and nothing on either side can fix that. A proxy
that buffers a few bytes before passing them on can hold back spaces for
long enough to trip the caller's 90-second silence limit. Measured
through Daytona's proxy:
lines arrived about 0.35 seconds after they were written, and a reply
held 340 seconds came through whole. On 2026-12-12, two calls of 1,860
seconds (31 minutes) each came through too: a plain call, and a call over
`parent` whose tool raised a `std::write` 31 minutes in. The caller's
decision for that write reached the agent, and the write ran.

**`from.address` is the address string the caller connected to.** An
"always" answer to a remote interrupt saves a rule with it. A proxy's
address may not last: a signed URL expires, and a new sandbox has a new
host name. The saved rule then never matches again. A `from.group` rule
does not depend on the address.

## Chat

```agency
public node chat(caller: Caller, message: string) {
  return llm(message, tools: offered(caller))
}
```

The offering side keeps each connection's conversation in the
connection's file, and the caller sends only the new message. The Chat
request's schema is strict, so a request that carries any other field,
such as earlier messages, is refused. A caller has no way to change what
was said before.

For each Chat, `agentChat.ts`:

1. Runs the `chat` node with `InvocationOptions.messages` set to the
   saved conversation. `runNodeCore` puts those on the run's first thread,
   where `agency run --messages` puts its seed. When the option is set,
   the process's own `--messages` seed is not read, so a served process
   never puts its own seed into a caller's conversation.
2. Reads the first thread back from the node result's `messages`
   (`firstThreadMessages` in `lib/runtime/seedMessages.ts`) and saves it
   without its system messages (`withoutSystemMessages` in
   `agentChat.ts`). Each turn's run adds its own system prompt, and a
   prompt that holds the time differs every turn. Saved, every turn
   would add one more.

So in a served `chat` node the thread is not new after the first message,
and the system prompt is not saved. A node must add its prompt on every
turn with `ensureSystemMessage`. A prompt added only when `threadIsNew()`
is missing from the second message on. `agentChat.integration.test.ts`
pins both.

A `chat` node can read its own run's usage with `getModelCosts`,
`getCost` and `getTokens` from `std::thread`, for a host that records
what each message cost.

A turn is saved only when it finished. A `chat` node that returns a
failure leaves the conversation as it was.

A `chat` node that pauses on an interrupt nobody settled waits for the
owner, as a tool does ("Asking the owner"), with `call: { type: "chat" }`.
Two things differ from a tool:

- The connection keeps its "one Chat at a time" mark while the turn
  waits, because the turn has not finished. Another Chat on it gets the
  409 below.
- A turn that is not approved is dropped and never resumed, so the
  conversation stays as it was. That covers a rejection from the owner
  and the case with nobody to ask. An approved turn is saved from the
  resumed run's result.

A turn whose caller is its parent differs in three ways ("A caller as
the parent"):

- A pause is stored and ends the reply, so the "one Chat at a time" mark
  is released while the turn waits. Nothing in memory could keep it: the
  answer can come after a restart.
- **The next Chat takes the place of a paused chat turn.** The paused
  turn's checkpoint holds the conversation as it was. Resumed after a
  later turn was saved, it would save over that turn. So every Chat
  first removes the connection's paused chat turn, and the old turn's
  answer then gets the 404 for an answer nobody waits for.
- A rejected turn resumes. The model is told the tool was rejected, and
  the turn it then finishes is saved. A resumed turn takes the "one Chat
  at a time" mark while it runs, so a Chat sent meanwhile gets the 409.

The conversation is the run's first thread and nothing else. A `chat`
node that calls `llm` inside a `thread` block of its own keeps no memory
between messages, and nothing reports that.

**One Chat runs at a time on a connection.** A Chat reads the saved
conversation, runs, and saves. Two that overlapped would both read the
same history, and the second save would erase the first one's turn. A
model can cause that by calling the chat tool twice in one reply. A
second Chat on a connection that is still answering gets a 409. Other
connections are not held up.

A caller reaches chat under the tool name `chat`. Describe answers that
name with a fixed description that takes one `message`, and
`checkOffered` refuses a `tools` list with a function named `chat`.

## The calling side

`connect` and `tool` are in `stdlib/connect.agency`. So are `chat`, and
the functions that read the list of agents on this machine
(`listAgents`, `connectByName`, `askAgent`), which
`docs/dev/agents/agent-listening.md` covers. The requests are in
`lib/runtime/connections/agentClient.ts`, as functions that take a
`fetch` and a signal, so their tests script the network with no run.
`lib/stdlib/connect.ts` gives them the run's network and signal.

Nothing on this side throws for a bad reply. The other agent wrote it, so
a reply that is not the expected shape becomes a failure with one
sentence. A cancel of the run is different: it throws, as cancelled work
does everywhere.

### `connect`

`connect` checks that the address is an `http` or `https` URL, raises
its interrupt, sends Connect, and sends List. The address check comes
before the raise, so nobody is asked to approve text that is not an
address. The interrupt's data does not have the key, which is a secret,
and the data is shown to whoever answers.

**Which interrupt it raises** depends on `scopes` and `groups`
(`askToConnect` in `stdlib/connect.agency`):

| The call | The effect | Its data | Its `@always` pins |
| --- | --- | --- | --- |
| Both lists empty | `std::connect` | address, name, callback | `address` |
| A scope or a group | `std::connectWithScopes` | address, name, callback, scopes, groups | `address`, `scopes`, `groups` |

- **Why two effects.** `groups` is what a `from.group` rule matches, and
  `parent` brings the other agent's interrupts here. Were both in
  `std::connect`, a rule saved for a plain connect to an address, such as
  `{ "match": { "address": "http://mini:8700" }, "action": "approve" }`,
  would also approve a connect to it with any group. A model given
  `connect` as a tool could then label any agent into a trusted group
  with nobody asked. Pinning more fields in `@always` would not cover a
  rule that was already saved. A second effect does: nothing written for
  `std::connect` matches it.
- **A plain connect's data has no `scopes` and no `groups` key,** as
  before either existed. So a handler or a rule that reads the data of
  `std::connect` never sees one.
- **The lists are pinned whole,** item by item and in order
  (`fieldPattern` in `interruptPromptOptions.ts`). A rule saved for
  `scopes: ["parent"], groups: ["daytona"]` does not match a connect
  with another group, with two groups, or with none.
- **Neither effect is in an effect set.**
- **What approves on the program's behalf.** `askAgent`'s handler
  approves `std::connectWithScopes` only for the address of the agent it
  is asking, and only when the interrupt's scopes and groups are the ones
  `askAgent` was given. Those are meant to be bound with `.partial`, as
  the `talktest` brain binds them to empty lists. A host's own handler
  that approves `std::connect` by name does not approve the new effect.

It returns a `Connection`: the address, the connection id, `offered`,
which is the name and description of each tool, `chat`, which says
whether the other agent offers chat, `agent`, which is who the other
agent says it is, or null, and `scopes` and `groups`. That is plain data.
Connecting adds nothing to a model's context.

A `Connection` in a checkpoint made before `agent`, `scopes` or `groups`
existed has no such field. Every reader treats a missing `agent` as null
(`_avatar` in `lib/stdlib/connect.ts`). Nothing in the runtime reads
`scopes` or `groups` from the value: it reads its own record.

**Scopes.** With a non-empty `scopes`, `connect` sends `POST /scopes`
after List (`_requestScopes`, and `requestScopes` in `agentClient.ts`).

- **`connect` does not fail when the scope is refused.** The connection
  is made either way, and the program reads `connection.scopes`. A
  request that fails, as when the other agent stops answering, also
  leaves a connection with no scope, and the reason goes to the log.
- **A 404 grants nothing.** An agent built before scopes has no such
  route.
- **Only what was asked for is taken from the reply,** and only a scope
  in `KNOWN_SCOPES`. An agent cannot hand a caller a scope it did not ask
  for.
- **The request has no total limit, as a call has none.** The other
  agent's owner may be the one who answers. It has the same silence
  limit: see "A reply that takes a long time".
- **The grant is kept on the held connection.** That record decides how
  a call is sent. `scopes` on the `Connection` value is a copy for the
  program to read.
- **A browser asks for none.** See "A call over `parent`".

**Groups.** `groups` are the caller's own labels for the agent, such as
`["daytona"]`. They are kept on the held connection and never sent: no
request carries them. They become `from.groups` on every interrupt that
arrives over the connection, which is what a `from.group` rule in the
caller's policy matches (`docs/dev/agents/approval-policies.md`).

`askAgent` takes `scopes` and `groups` too, and a model that could set
`groups` could give any agent a label the user's policy approves. So a
program binds both with `.partial`, as it binds `callerName`. The
`talktest` brain binds them to empty lists.

A reply whose `agency` number is above `PROTOCOL_VERSION` is refused.

**A key is not sent over plain HTTP to another machine.** `connect` fails
before it raises when the address is `http://`, a key is given, and the
host is not `127.0.0.1`, `[::1]` or `localhost` (`keyOverHttpProblem` in
`agentClient.ts`). `allowHttp: true` is the one way past it, for a network
that is itself private and encrypted, as a Tailscale network is.

- The check is before the interrupt, like the address check. Otherwise
  approving `std::connect` would be what sent the key in the clear.
- `openConnection` makes the same check again, just before it sends. So
  a caller of `_connect` other than `connect` cannot skip it. Such a
  caller passes `allowHttp` on, or leaves it false.
- There are no other exceptions. `127.0.0.2`, `0.0.0.0` and a private
  address such as `192.168.1.20` all need the flag.
- A connection with no key is not checked. Nothing secret is sent.
- `connectByName` and `askAgent` read their address from the list of
  agents, which is always `http://127.0.0.1:<port>`, so they pass no flag.
- The check is in `connect` in `stdlib/connect.agency`, not in
  `openConnection`. TypeScript that calls `openConnection` itself is not
  checked.

### `getAvatar`

`getAvatar(connection)` sends `GET /avatar` and returns
`{ type, base64 }`. It raises no effect, as `checkConnection` raises
none: it runs nothing on the other agent, and the connection was
approved.

The other agent sent both the picture and what Connect said about it, so
`fetchAvatar` in `agentClient.ts` treats the bytes as untrusted:

- **It stops reading at 262,145 bytes** and fails (`bodyOfAtMost`). A
  larger body is never held, whatever `Content-Length` says.
- **The type is read from the bytes,** with the same `imageTypeOf` the
  offering side uses, and must be the type Connect named. The reply's
  `Content-Type` header is not read.
- **The SHA-256 must match `connection.agent.avatar.hash`.** That shows
  the bytes are the ones the agent described when it connected. It does
  not show they are safe: the same agent wrote the hash.

The expected type and hash come from the `Connection` value, which is in
the checkpoint and can be edited there. That is harmless here: an edit
can only make a fetch fail, or accept bytes that still passed the size
and type checks.

### The connections a run holds

The connection's secret is kept on the run, in `heldConnections` on the
`RuntimeContext`, and not on the `Connection` value, which Agency code
sees. A held connection is three strings: the id, the address, and the
secret. It holds no tool descriptions.

It can hold three more things, each left out when it is empty: the
`scopes` the other agent granted, the caller's `groups` for the agent,
and the agent's `name` from its identity. A connection with none of them
is saved exactly as it was before scopes, and one from an older
checkpoint reads as no scope, no group and no name. `hasScope` and
`sourceOfConnection` in `heldConnections.ts` are how the three are read.

The list is saved in every checkpoint and listed in `checkpointSchema`,
for the reasons `heldJobs` is (`docs/dev/stdlib/jobs.md`): every branch of
a run shares the context, and a resume in another process needs the list
back. A front-end that runs each turn of a session as a resumed run would
otherwise lose every connection at the end of a turn.

On a restore, `mergeHeldConnections` keeps every connection the run holds
and adds the checkpoint's. For a connection in both, the run's own entry
stays. An entry whose id is not a connection id is dropped.

A resume in a new execution starts with an empty list, so every entry it
holds then comes from the checkpoint. "The run's own entry stays" applies
only to a `restore()` inside one execution.

A `run()` subprocess has a list of its own, which starts empty. A
`Connection` passed into one cannot be used there, and a connection
opened inside one is gone when the child ends.

**The secret is in every checkpoint.** That means it is in:

- the checkpoint on every interrupt handed to a TypeScript caller;
- every step of a trace file, when tracing is on
  (`docs/dev/runtime/trace.md`);
- what a program served with `agency serve http` sends its own callers.

A job's token is stored the same way, but it only works on the machine
that has the job. A connection's secret works from any machine that can
reach the other agent. Treat a trace or a checkpoint of a run that
connected as a file that holds a password.

**The address shown is the address used.** `tool` and `_callAgentTool`
take only the connection's id from the `Connection` value and from a
tool's bound arguments. The address in the `std::agentCall` interrupt and
the address the request goes to both come from the held record. A run
that does not hold the connection gets a failure. So a person approving a
call sees where it will go.

This does not make the address tamper-proof. The held record is in the
checkpoint too. Someone who edits it there moves a resumed run's requests,
and the secret with them, to another address. They already had the secret
from the same file. A signed checkpoint
(`docs/dev/runtime/checkpoint-integrity.md`) refuses the edit.

**A redirect is a failure.** Every request is sent with `redirect:
"error"`. Following one would let the other agent send a request, with
the connection's id in its headers, to an address nobody approved.

**An address is a host and a port.** `connect` refuses an address with a
path, a query, or a fragment. Every message goes to a fixed route, so a
path would be dropped, and the address a person approved would not be
where the requests went.

### `checkConnection`

When the offering side stops accepting a connection, every later message
fails with one sentence, and Agency code sees only the sentence. A tool
that returned a failure looks the same. `checkConnection(connection)`
tells the two apart, so a program knows when to connect again.

```agency
if (isFailure(week) && checkConnection(bmo) == "refused") {
  bmo = connect(address, name: "perry", key: key)?
}
```

It sends Check and returns one of three strings (`connectionStatus` in
`agentClient.ts`):

| Answer | When |
| --- | --- |
| `accepted` | The reply is a 200 with `{ connected: true }`. |
| `refused` | The reply is a 401, or this run does not hold the connection. |
| `unreachable` | Nothing answered in time, or the reply was anything else. |

- **Three answers, not a yes or no.** An agent that cannot be reached has
  not refused the connection, and connecting again would not help. A
  boolean named for "connected" would have to call that case true, and
  code that read it as "the agent is there" would be wrong.
- **Check runs nothing on the offering side.** The handler answers it
  from `connectionOf` alone: the stored connection, its secret, and
  `stillWelcome`. List would give the same 401, but it runs the `tools`
  node first, which can be slow or call a model, and a `tools` node
  slower than the handshake limit would read as unreachable.
- **It raises no effect,** as `tool` raises none. It reads from an
  address the run already connected to.

### `tool`

`tool(connection, name)` sends Describe for the one name and builds a
callable with `createTool`, the builder `learn` uses. The callable's body
is `_callAgentTool` from `std::connect` with the connection's id and the
tool's name bound. `tool` raises no effect: it reads a description, as
`connect` did for the list.

The description is the other agent's, so it is checked before a tool is
built from it:

- It must pass `wireToolSchema`.
- Its name must be the name the program asked for. An agent asked for
  `getWorkouts` cannot hand back a tool named `read`.
- Its name must be one a tool may have (`toolNameProblem` in
  `lib/runtime/createdTool.ts`, the rule `learn` applies).
- No two parameters may share a name.
- A schema `createTool` refuses becomes a failure.

A created callable carries its own description into a checkpoint and is
rebuilt from it, so a tool survives a pause, including one inside an
`llm` call.

**A tool's description is text the other agent wrote.** A tool's result
reaches a model as a tool result. A description goes into the model's
tool list when the program passes the tool to `llm`, which is a place
models tend to follow instructions. The checks above cover the name and
the schema. They do not cover what the description says, and it has no
length limit.

### A call

Each call raises `std::agentCall` with the held address, the tool's name,
and the arguments, then sends Call. A call has no limit on its total
time: it waits as long as the other agent works and its owner takes to
answer. It fails when the reply brings no byte for 90 seconds
(`SILENCE_LIMIT_MS`), which needs the offering side to keep its reply
alive: see "A reply that takes a long time". An agent that is alive and
stuck keeps beating, so a caller that wants to wait less wraps the call
in a guard.

A 400 from the other agent, such as an argument of the wrong type, comes
back as a failure with that agent's own text, so a calling model can
correct itself.

If a run is restored to a point before a call returned, it sends the
call again, and the other agent runs the tool again. Describe carries
each tool's `destructive` and `idempotent` markers, which the tool loop
reads as it does for any tool.

### A call over `parent`

`_sendAgentCall` in `lib/stdlib/connect.ts` reads the held connection.
With no `parent` scope it calls `callTool`, as above. With the scope it
calls `runRemote` in `remoteRun.ts`, and the call is run the way `run()`
runs a child process:

| What the other agent's run does | What happens in the calling run |
| --- | --- |
| Raises an interrupt its own chain did not reject | The caller's handler chain runs, and its outcome is sent with `POST /decisions` |
| Fires a lifecycle event | The caller's registered callbacks fire |
| Pays for a model call | The spend counts against the caller's guards and its `getCost()` |
| Pauses on an interrupt nobody settled | The interrupt surfaces to the caller's user, and the call resumes on the answer |

`runRemote` is a `runBatch` adopter with one child, modelled on `_runFor`
in `ipc.ts` (`docs/dev/runtime/runBatch.md`). Nothing in it decides what
an interrupt, a callback or a usage line means. It hands each line to
`handleChildSessionMessage`, the function `run()` uses for a child
process's messages (`docs/dev/runtime/subprocess-ipc.md`, "A run's
parent").

**It needs no code from the compiler.** `_sendAgentCall` is a plain
TypeScript function that `_callAgentTool` calls. It takes `currentRun()`
on its first line, before any `await`, and that run has what `_runFor`
uses:

- `run.stack` is the local slice `runBatch` needs.
- `run.stack.lastFrame()` is `_callAgentTool`'s frame, which keeps the
  pause.
- `run.callsite` is the checkpoint's location.

The call site already halts on a returned `Interrupt[]`, as every call
site does, and leaves its step not done. So a resume calls
`_sendAgentCall` again with the same arguments.

**The session.** `follow` builds one `ChildSession` for each reply:

- `source` is `sourceOfConnection(held)`: the address the caller
  connected to, its own groups, the connection's id, and the agent's
  name, or the address when it gave none. The shared handler stamps it on
  every interrupt as `from`. No line is rewritten.
- `sendDecision` posts to `/decisions` and is not waited for
  (`deliverDecision` in `remoteRun.ts`).
- `abort` drops the request and ends the call with the error. A cost
  guard that trips on the agent's spend gets here, and so does a callback
  that cancels, and so does a decision the other agent did not take.

**A decision the other agent did not take.** `sendDecision` in
`agentClient.ts` returns whether the reply was a 204. On anything else,
which is no answer, a 404, or any other status, `deliverDecision` sends
it once more. When that fails too it calls `abort`, and the call fails
with "The agent at … could not be told this program's answer to its
interrupt."

- **Why.** The other run waits for the decision until the call ends,
  with no time limit. One lost request would leave the call waiting
  until a person stopped it, with this side reading the stream all the
  while and nothing to say why.
- **Each try waits at most 30 seconds,** so the call fails within about
  a minute.
- **Nothing is done for a call that has ended or been cancelled.** No
  run waits for the decision then.
- **A known edge.** When the first request reaches the other agent and
  only its reply is lost, the second gets a 404, because the run has
  its answer and no longer waits. The call fails though the decision
  arrived. The other run is stopped when the request is dropped, so
  nothing carries on unseen.

Each line is handed over as it arrives and is not awaited. An interrupt's
chain can take as long as a handler does, and the lines behind it must
not wait for it.

**What a line says of its own origin is not trusted.** The schema keeps
only `name` and `via` of a line's `from`, and `sourceOfChildInterrupt`
adds those names to the session's `via`. So an agent that writes its own
server and claims another address, a group of the caller's, or another
connection changes nothing a rule matches. Its claimed name shows up in
`via`.

**A pause.** On an `interrupted` line:

1. The ids are checked (`pauseProblem`). The caller keeps the other
   agent's ids, and a resume answers by id. Two interrupts with one id
   would make the whole batch impossible to answer, the caller's own
   interrupts included. An id the caller already has an answer for would
   be given that answer with nobody asked. Either fails the call.
2. The frame keeps the ids and effects, in order, under
   `__remote_call_state_0`. The paused run itself stays with the other
   agent.
3. The interrupts are returned with their own id, effect, message and
   data, the caller's run id, and `from`. `runBatch` stamps the caller's
   checkpoint on each.

On re-entry the frame holds a pause, so `runSegment` sends
`POST /answers` in place of the call. It collects the responses with
`collectSubprocessResponses`, the rule a paused `run()` child follows:
every interrupt answered, in the saved order. The saved pause is cleared
when the call ends, however it ends.

An answer the other agent has no run for fails the call with "The agent
at … is no longer waiting for that answer. Ask again." That covers a run
that was answered already, one a later pause displaced, a chat turn the
next Chat replaced, and a connection that is no longer welcome.

**The two headers.** A call and an answer send:

- `x-agency-trace`: the caller's run id. The other agent's run takes an
  id that starts with it, `<caller's run id>-<10 characters>`, so a
  reader finds that run's events from the caller's id
  (`isServedRunOf` in `messages.ts`). The caller sends the same value on
  every call of one run, and each call's run still has an id of its own.
  See "`x-agency-trace`" under "A caller as the parent".
- `x-agency-callbacks`: the callbacks the caller would fire
  (`callbacksToAskFor`). It is the walk a forwarded event's fire makes:
  global hooks, callbacks on the run's whole stack, top-level ones, and
  the one TypeScript passed. A callback that cannot cross (`onStream`,
  `onOAuthRequired`, `onCheckpoint`) is never named. A run that has a
  parent of its own sends no header, which asks for every event: it
  passes each one on, whatever it listens for itself.

**Reading the stream** is in `agentClient.ts` (`openCall`, `openAnswers`)
and `streamLines.ts`. The other agent wrote every byte:

| What arrives | What the caller does |
| --- | --- |
| A line of only white space | Skips it. It keeps the reply alive. |
| A line longer than 8 MiB | Stops reading and fails the call. It never holds more of a line than that. |
| A `callback` or usage line it cannot read, or a kind it does not know | Skips it. |
| An `interrupt` line it cannot read, whose `interruptId` it can | Sends a rejection to `/decisions`. The other run waits on that interrupt, and skipping the line would leave it waiting until the request closed. |
| An `interrupt` line with no id it can read | Fails the call. |
| A `result` or `interrupted` line it cannot read | Fails the call. |
| A reply that ends with neither | Fails the call. |
| A plain JSON reply | Reads it as a call with no lines. An agent built before scopes, and one that gave this connection none, answer this way. |

`OpenCall.lines` reads the body as it is asked for the next line, so a
caller that is slow to act on lines slows the read. The silence limit
counts from the last chunk read, not the last one that arrived, so a
caller that waits on one line for 90 seconds fails the call while the
agent is still beating. `follow` in `remoteRun.ts` hands each line on
without waiting for it, so nothing does this today. `OpenCall.end`
settles once `lines` has been read to its end.

Easy to miss:

- **The handlers are reached through `#platform`.** They are in `ipc.ts`,
  which is Node-only, and `std::connect` is in a browser bundle of the
  runtime (`scripts/lint-browser-reach.mjs` fails on the import).
  `childSessions()` returns them on Node and null in a browser. A program
  in a browser therefore asks for no scope: `_requestScopes` returns none
  without sending anything, so its calls are answered as they were before
  scopes.
- **The batch shares the caller's globals with its branch**
  (`shareGlobals: true`). The handler chain for the agent's interrupt
  runs under the branch's run. With a copy of the globals, what a handler
  wrote to one would be gone when the call returned. `_runFor` passes
  nothing here, so a handler that answers a `run()` child's interrupt
  writes to a copy.
- **A surfaced interrupt has the caller's run id,** not the other
  agent's. A resume reads the run to carry on from it.
- **Each reply has the silence limit and no total limit,** as a plain
  call does. A paused run does not hold a request open: the reply ended
  when the run paused.
- **A forwarded event's callbacks are not waited for.** `follow` waits
  one turn of the event loop after the last line, so the callbacks for
  the lines that came with it have run when the call returns. A callback
  that itself waits on something may finish later.

`tests/agency-js/connection-parent` serves one program over HTTP on a
loopback port and calls it from another. It has the cases
`tests/agency/subprocess` has for a child process, under the same names,
and the ones only a connection has.

### Calling back

`connect` takes an optional `callback`: an address where the caller is
itself open for connections. The offering side stores it and shows it to
its program as `caller.callback`. To call back, that program calls
`connect(caller.callback, ...)`. This is an ordinary connection in the
other direction, with its own `std::connect` on one side and its own
policy check on the other. Nothing else is built for it.

## Caller tools

A caller can lend the agent functions of its own, for the length of a
call. The guide's example: a chat app calls PixelPool, an agent that
draws, and lends it `showWidget`, so PixelPool can put a picture in the
right chat window.

```agency
// The calling side.
const pixelPool = connect(address, callerTools: [showWidget.partial(chatId: currentChat)])?

// The serving side.
public node tools(caller: Caller) {
  const showWidget = callerTool(caller, "showWidget")?
  return [draw.partial(show: showWidget)]
}
```

This is the opposite direction from everything above. The agent's code
calls a function that runs in the caller's program.

### The round trip

```
POST /caller-tools          { tools: [ a tool's description + `returns` ] }      →  204
POST /call/draw             { args }
                            →  { callerTools: { call, requests: [{ id, tool, args }] } }
POST /caller-tool-answers   { call, answers: [{ id, result }] }
                            →  the next request, or { success: true, value }
```

1. `connect` posts the descriptions after Connect and before List, so
   the agent's `tools` node already has `caller.tools` when it runs.
2. The caller calls `draw`. The agent's code calls `show(...)`, which is
   a function `callerTool` built. Its body is `_callCallerTool` in
   `stdlib/connect.agency`:

   ```agency
   const answer = raise std::callerTool("Ask the caller to run ${toolName}?", {
     tool: toolName,
     args: args
   })
   return _callerToolResult(toolName, returns, answer)
   ```

3. Nobody on the agent's side answers that raise, so the run pauses, as
   it does for any interrupt nobody settled. `pausedCalls.ts` sees the
   effect, stores the pause beside the connection, and ends the reply
   with the request.
4. The caller runs its function and posts the result. The agent takes
   the stored pause and resumes it with
   `approve({ ok: true, value })`, so `raise` returns the result.
5. The reply to that post is the next request, or the tool's value.

A `result` is `{ ok: true, value }` or `{ ok: false, error, rejected }`.

### Key decisions

- **The proxy is plain Agency code, and the pause is an ordinary
  interrupt.** No interrupt is raised from TypeScript. Agency's own
  interrupts are the tested path, and this feature adds nothing to how a
  run pauses or resumes.
- **The serving policy decides, by the ordinary rules.** A handler or a
  rule that approves `std::callerTool` answers in the caller's place.
  The raise then returns `true`, which is not a result, and
  `_callerToolResult` returns a failure that names the fix:
  `{ "std::callerTool": [{ "action": "propagate" }] }`. The matcher tries
  a rule for the effect before a `"*"` rule, so that rule works beside
  an approve-all. A policy with no `"*"` rule needs nothing. A rejection
  is a rejection, and the caller is not asked.
- **A pause is recognised by its effect, and only when this program's
  own code raised it.** `sortPause` sends an interrupt to the caller
  when its effect is `std::callerTool`, its run serves a tool or a chat
  turn of a connection that registered tools, and it has neither of two
  marks:
  - `from`: another agent raised it, or an agent a child process called.
  - `fromChildProcess`: a child process this program started handed it
    back. A child's own raise has no `from` (`sourceOfChildInterrupt`
    returns none for it), so it would read as the program's own.
    `surfacedFromChildProcess` in `lib/runtime/ipc.ts` writes this mark
    on every copy it makes, last, so the child cannot leave it off.
    Policy rules read `from` and not this mark.

  Sending either on would let that program run the caller's tools, which
  the caller lent to this program only. An agent that runs model-written
  code in a child process would hand that code every function its
  callers lend. Both go to the owner like any other interrupt. Lending a
  tool to a child process on purpose is not built.
- **The name is checked on the serving side, and everything is checked
  again on the calling side.** A program can raise `std::callerTool` by
  hand with any name. A name the connection did not register is answered
  at once with a failure, and nothing is sent. The calling side then
  looks the name up among the functions it holds for that connection and
  checks the arguments with `checkedArgs`, which is the check the
  serving side makes on a tool it offers. A bound argument cannot be
  set.
- **The functions never leave the caller.** They are kept on the run's
  held connection (`HeldConnection.callerTools`), and a `Connection`
  value has none. In a checkpoint each is a function reference, so
  `restoreState` runs the held connections through `reviveNative`.
  Before caller tools nothing in that list needed reviving. A reference
  the reviver cannot rebuild is not run: `_callerToolFor` takes only a
  function the runtime built.
- **The caller's loop is Agency code.** `_callAgentTool` runs each
  round's requests in a `fork` with `shared: true`, then posts the
  answers. So a lent function that raises an interrupt pauses the
  caller's run in the ordinary way, and a resume carries on inside the
  same round. The step counters keep a finished round from running
  again.
- **A lent function runs once for each request id.** The loop keeps the
  call id from the first asking reply and the id of every request the
  call has made, in its own frame. `_checkCallerToolRound` checks each
  round before the `fork`: the same call id, no id seen before, no call
  id or request id over 128 characters (`CALLER_TOOL_ID_MAX_CHARS`), and
  at most 1,000 requests in all. The call id is checked for length on the
  first round too, where it can only equal itself: it goes in every
  answer, so an 8 MB one would leave no answer that fits.
  A round that fails runs nothing, its valid requests included, and the
  call fails. The check and the assignment of the new list are one
  statement, so a resume inside the fork skips it and does not check the
  round against itself. The list is not on the held connection, because
  two calls can run at once and use the same ids. Rejecting an earlier id
  is safe because the serving side's request id is the interrupt id, a
  new nanoid for each raise, and the server answers every interrupt of a
  pause together. `asksPastTheLimit` in the agency-js fixture sends 1,000
  real ids through the check.
- **A lent function runs in a `thread {}` of its own.** A fork's branch
  starts with a copy of the caller's conversation. The other agent
  picks which function runs and with what arguments, so an `llm()` call
  inside the function must not see that conversation.
- **A lent function shares the caller's globals** (`shared: true`). A
  fork's branch otherwise gets a copy, and what the function wrote would
  be gone when the call returned.
- **The owner is asked first.** One pause can hold a request for the
  caller and an interrupt of the agent's own. `askCaller` asks the owner
  about the others by the rules for any pause, while the caller's
  request stays open. It then stores the pause with the owner's answers
  (`settled`) and replies with the caller's requests. So one party at a
  time changes the stored pause, and a chat turn the owner rejects is
  dropped before the caller runs anything for it.
- **A run that waits on its caller is a stored paused run,** in the same
  folder as a parent's. `StoredPausedRun.callerTools` marks it, and each
  kind has its own route: `/answers` never takes one of these, and
  `/caller-tool-answers` never takes a parent's.
- **Answers are checked before the run is taken.** They must name the
  call's id and each waiting request exactly once. Answers that cannot
  be used get a 400 or a 404 and leave the run stored.
- **A connection has caller tools or the `parent` scope, never both.**
  A parent's pause goes to the caller as interrupts, and a caller-tool
  pause as requests. One pause cannot yet hold both. `/caller-tools`
  refuses a connection that holds the scope, `/scopes` grants nothing to
  one that lends tools, and `connect` refuses both arguments together.
  The store checks too, in `saveScopes` and `saveCallerTools`, where the
  read and the write are one step. A scope request can wait on the owner
  for a long time, and a caller could register tools meanwhile. The
  owner's late approval then grants nothing.
- **Tools are registered once per connection.** A second
  `/caller-tools` gets a 409. A paused run was offered tools built from
  the first list.
- **Lending raises its own effect.** `connect` with `callerTools` raises
  `std::connectWithCallerTools`, which pins the address, the groups and
  the names. A rule saved for a plain connect does not approve it.
  `connectByName` takes `callerTools` too and passes them to `connect`
  through `connectTo`, so it makes the same checks and raises the same
  effect. `askAgent` lends nothing.
- **Every def now has a return schema, exported or not.** A lent
  function can be private, and its description carries `returns`. This
  changed the generated code of every file with a private def that
  declares a return type, so a checkpoint paused in such a file before
  the change does not resume after it. See
  `docs/dev/runtime/checkpoint-code-fingerprints.md`.

### `callerTool` with schemas

`callerTool(caller, name)` builds a callable from whatever the caller
described. That suits a model, which reads the description.
`callerTool(caller, name, schema(Args), schema(Returns))` is for code. It
fails unless the caller's `inputSchema` and `returns` are the given
shapes, and `_callerToolResult` checks each returned value against the
return schema. `sameSchema` compares two JSON Schemas after dropping
descriptions, the dialect line, key order, a yes-or-no
`additionalProperties`, and `default`. It is an exact match and not
subtyping.

Those words are dropped only where they are a schema's own keywords.
`comparable` walks the schema by a table of the keywords that hold
schemas: dictionaries such as `properties`, lists such as `anyOf`, and
single schemas such as `items`. The keys of a dictionary are property
names and are all kept, so `{ title: string }` never matches
`{ title: number }`. Everything else, `const` and `enum` included, is
data: its keys are sorted and nothing is dropped. A keyword missing from
the table keeps its descriptions, which can only make two equal shapes
differ. `enum` order counts. Every copy is built with
`Object.fromEntries`: assigned to `{}`, a key named `__proto__` sets the
copy's prototype and is lost, and a schema from the wire can have one.

`default` is dropped because the two kinds of schema write an optional
value differently. `schema(T)` writes `"default": null` on an optional
property, and a function's schema writes none for an optional argument.
Kept, no type could match a function that has one. A function
`def counted(key: string, times: number = 1)` matches
`{ key: string; times?: number }`.

### Limits

| Limit | Value | Where |
| --- | --- | --- |
| Tools one connection registers | 64 | `CALLER_TOOLS_MAX` |
| One tool's description, as JSON | 16,384 characters | `CALLER_TOOL_MAX_CHARS` |
| Requests in one reply | 64 | `CALLER_TOOL_BATCH_MAX` |
| Requests in one call | 1,000 | `CALLER_TOOL_CALL_MAX` |
| One round's answers, as JSON | 8 MB | `CALLER_TOOL_ANSWERS_MAX_BYTES` |
| One call id or request id | 128 characters | `CALLER_TOOL_ID_MAX_CHARS` |

A request past a limit is answered with a failure on the serving side.

The calling side checks too. It checks before each round runs, so a
round that would pass 1,000, or that has an id that is too long or used
before, runs no function, and the call fails.

The answers of a round go in one request, and the listener takes 10 MB
(`MAX_BODY_BYTES`). It closes the connection on more, which the calling
side would read as an agent it cannot reach. So `answersThatFit` measures
the whole body as it is posted, `{ call, answers }` as UTF-8 JSON, and
while it is over 8 MB replaces the answer whose shorter form saves the
most bytes. A value becomes "The tool returned a value that is too large
to send.", and a failure "The tool failed with a message that is too
large to send." Ids and `rejected` flags are kept. The function has run
by then. The serving run carries on with a failure its code can read. If
every answer is one sentence and the body is still too large, nothing is
sent and the call fails. With ids of at most 128 characters that cannot
happen at 8 MB.

### Subtleties

- **The descriptions are the caller's text.** `caller.tools` goes to the
  agent's program, and from there often to a model. A caller can write
  anything in a description.
- **`Caller` is a value the program can change.** `callerTool` reads
  `caller.tools`, so a program can build a callable for a name the
  caller never sent. That gains nothing: the serving side sends a
  request only for a name the stored connection registered.
- **A failure must not be passed to `_callerToolAnswer`.** A failure
  given to a function as an argument skips that function's call. So
  `runCallerTool` answers a failure itself, with `_callerToolRefused`.
- **A rejected interrupt in a lent function sends one fixed sentence.**
  The rejection's own message can name what was rejected.
- **A chat turn that waits on its caller is not saved.** The next Chat
  on the connection removes it, as it removes any paused chat turn, and
  the late answer gets a 404.
- **A caller that never answers leaves its paused run stored,** until a
  newer one takes its place or the connection is refused.
- **Nothing is sent twice.** When the reply to an answer is lost, the
  call fails. The agent's run may have carried on.

`tests/agency-js/connection-caller-tools` serves one program over HTTP
and calls it from another.
`lib/serve/agent/agentCallerTools.integration.test.ts` plays the caller
by hand, for the refusals.
