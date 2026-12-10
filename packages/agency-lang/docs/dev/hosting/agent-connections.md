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
| `lib/runtime/connections/avatar.ts` | What both sides check about a picture: its type, read from its bytes, and its hash. |
| `lib/serve/agent/identity.ts` | The identity a handler serves, and the read of its picture file. |
| `lib/runtime/connections/heldConnections.ts` | The connections a run holds, and how a checkpoint's list is merged in. |
| `lib/stdlib/connect.ts` | The helpers `std::connect` calls, each reading the run. |
| `lib/serve/agent/connectionStore.ts` | Where connections are kept. |
| `lib/serve/agent/offeredTools.ts` | The checks on what a `tools` node returned. |
| `lib/serve/agent/agentHandler.ts` | The handler: Connect, List, Describe, Call. |
| `lib/serve/agent/agentChat.ts` | The Chat message. |
| `lib/preprocessors/addOfferedCallNode.ts` | Adds the node a tool another agent called runs in. |
| `lib/serve/agent/pausedCalls.ts` | The calls that paused, the host's callback, and `respondToInterrupts`. |
| `lib/serve/agent/ownerPrompt.ts` | The terminal prompt behind `--interactive`. |
| `lib/serve/agent/replies.ts` | What the handler and its chat part share to build a reply. |
| `lib/serve/agent/createAgentHandler.ts` | Loads a compiled program and builds the handler. Exported from `agency-lang/serve`. |
| `lib/serve/agent/agentServer.ts` | The HTTP listener in front of a handler, `startListener`. Exported from `agency-lang/serve`. |
| `lib/serve/agent/provesName.ts` | Checking a caller's key against a held key or a held hash. |
| `lib/cli/serveAgent.ts` | `agency listen`. |
| `lib/serve/agent/listen.ts` | `listen`: serve a program on 127.0.0.1 and add it to the list of agents on this machine. Exported from `agency-lang/serve`. See `docs/dev/agents/agent-listening.md`. |
| `stdlib/connect.agency` | `std::connect`: `connect`, `tool`, the `Caller` and `Connection` types, and the three effects. |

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

Every message but Connect carries the connection in two headers,
`X-Agency-Connection` and `Authorization: Bearer <secret>`.

**The wire format is its own type.** Two connected agents can run
different versions of agency-lang. Every shape is stated in
`messages.ts`, which imports no runtime type. `toWireTool` and
`fromWireTool` copy fields by name. A field added to a runtime type does
not reach the wire until someone adds it to `wireToolSchema` and to those
two functions. A change to a shape raises `PROTOCOL_VERSION`, which the
Connect reply carries as `agency`.

## Each message is a fresh run

List, Describe, and Call each run the `tools` node, and Call then runs one
function, inside a second run. Each is its own run with its own copy of
every global
(`docs/site/guide/state-isolation.md`). Two callers never share state, and
two calls from one caller do not either.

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

The caller is never sent an interrupt, its data, or a checkpoint.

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
- **`PausedCall.deadline` says when the caller stops waiting:** the time
  its request arrived plus the wait limit, in milliseconds since the Unix
  epoch.
- **`onPausedCallEnded(call, reason)` says a call ended with no answer.**
  The reason is `"callerLeft"` when the caller closed its request, and
  `"deadline"` when the wait limit passed. `call` is the object the host
  was given. It is not called for a call that was answered. A host takes
  down what it showed its owner.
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

A caller waits `CALL_LIMIT_MS`, thirty minutes. Two things take
an entry out, and after either one `respondToInterrupts` runs nothing and
returns `nobodyWaiting`:

- The request's `signal` fires. `agentServer.ts` aborts it when the
  caller's connection closes before the reply is written. An app with its
  own listener passes its own.
- The handler's own limit passes. It is the same number, counted from
  when the request arrived, as the caller's is. A tool that worked for a
  minute before it paused leaves a minute less to answer it. A call that
  pauses after the limit has passed is not kept, and the host is not
  told. So an app that passes no signal still runs nothing for a caller
  that has given up. An open request then gets "The call was not
  approved."

A call that timed out may still have run: the owner can approve just
before the limit, and the tool then finishes after the caller has gone.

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
  call held for its owner is dropped when the caller leaves.
- **Keep a slow reply alive after `onRunStarted`**, as above, or its
  callers stop waiting at five minutes. A listener that does must also
  turn a handler that throws into the 200 failure body, because by then
  its status has gone. `handle` can throw after a run has started: a chat
  turn's save can fail.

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
`std::connect`, sends Connect, and sends List. The address check comes
before the raise, so nobody is asked to approve text that is not an
address. The interrupt's data has the address, the name, and the
callback. It does not have the key, which is a secret, and the data is
shown to whoever answers.

It returns a `Connection`: the address, the connection id, `offered`,
which is the name and description of each tool, `chat`, which says
whether the other agent offers chat, and `agent`, which is who the other
agent says it is, or null. That is plain data. Connecting adds nothing to
a model's context.

A `Connection` in a checkpoint made before `agent` existed has no such
field. Every reader treats a missing one as null (`_avatar` in
`lib/stdlib/connect.ts`).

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
and the arguments, then sends Call. A call waits thirty minutes
(`CALL_LIMIT_MS`). That is one number for every call, so a tool on an
agent that has hung holds its caller that long. A wait past five minutes
depends on the offering side keeping its reply alive: see "A reply that
takes a long time".

A 400 from the other agent, such as an argument of the wrong type, comes
back as a failure with that agent's own text, so a calling model can
correct itself.

If a run is restored to a point before a call returned, it sends the
call again, and the other agent runs the tool again. Describe carries
each tool's `destructive` and `idempotent` markers, which the tool loop
reads as it does for any tool.

### Calling back

`connect` takes an optional `callback`: an address where the caller is
itself open for connections. The offering side stores it and shows it to
its program as `caller.callback`. To call back, that program calls
`connect(caller.callback, ...)`. This is an ordinary connection in the
other direction, with its own `std::connect` on one side and its own
policy check on the other. Nothing else is built for it.
