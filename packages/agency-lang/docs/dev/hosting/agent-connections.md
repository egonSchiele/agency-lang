# Agent connections

One Agency agent can offer tools to another. The offering program marks a
node `public`, and `agency serve agent` or `createAgentHandler` serves it.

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
agency serve agent bmo.agency --port 8700 --policy policy.json --keys keys.json
```

This doc covers the offering side. `agency serve http` is a different
feature with a different trust model: see
`how-hosted-serving-works.md`.

## Where the code lives

| File | What |
| --- | --- |
| `lib/typeChecker/publicNodes.ts` | The checks on a `public` node's name and parameters. |
| `lib/runtime/connections/messages.ts` | The zod schema of every request and reply. Both sides import it. |
| `lib/runtime/connections/wireTool.ts` | The two functions that convert a tool's description to and from its wire shape. |
| `lib/runtime/connections/agentClient.ts` | The requests the calling side sends, and what each reply becomes. |
| `lib/runtime/connections/heldConnections.ts` | The connections a run holds, and how a checkpoint's list is merged in. |
| `lib/stdlib/connect.ts` | The helpers `std::connect` calls, each reading the run. |
| `lib/serve/agent/connectionStore.ts` | Where connections are kept. |
| `lib/serve/agent/offeredTools.ts` | The checks on what a `tools` node returned. |
| `lib/serve/agent/agentHandler.ts` | The handler: Connect, List, Describe, Call. |
| `lib/serve/agent/createAgentHandler.ts` | Loads a compiled program and builds the handler. Exported from `agency-lang/serve`. |
| `lib/serve/agent/agentServer.ts` | The HTTP listener in front of a handler. |
| `lib/cli/serveAgent.ts` | `agency serve agent`. |
| `stdlib/connect.agency` | `std::connect`: the `Caller` type and the three effects. |

## The `public` modifier

`public` goes in front of `node`. Two names have a meaning:

- `public node tools(caller: Caller)` returns the functions this caller
  may use.
- `public node chat(caller: Caller, message: string)` answers a message.

Any other public node, and either of these with other parameters, is a
type error (`AG7009`, `AG7010`).

`public` is a word only in front of `node`. It is not reserved, so a
variable named `public` still compiles.

The compiler writes the names of a module's public nodes into the compiled
file as `__publicNodes`. `createAgentHandler` reads the list from the file
it loads. A host passes no list of its own, so it cannot serve a node that
has no `public` in front.

## The messages

| Message | Route | Reply |
| --- | --- | --- |
| Connect | `POST /connect` | The protocol version, a connection id, and a secret. |
| List | `GET /tools` | Each offered tool's name and description, and whether chat is offered. |
| Describe | `GET /tools/<name>` | One tool's full description. |
| Call | `POST /call/<tool>` | `{ success: true, value }` or `{ success: false, error }`. |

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
function. Each is its own run with its own copy of every global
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
- `address` is where the request came from. An app behind a reverse proxy
  must pass the caller's own address in `AgentRequest.address`.
- `callback` is an address the caller gave, or `null`.

The connection is then checked against the serving policy.

**`std::incomingConnection` is checked as data and never raised.** No run
exists when a Connect message arrives, so there is nowhere to raise an
interrupt. The handler builds a record with that effect name and the
caller as its data, and passes it to `checkPolicyExplicit`. A rule
approves or rejects it by the caller's name, address, or `verified` flag.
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

## Interrupts

Every run the handler starts has the serving policy as its root handler,
through `InvocationOptions.policy`.

- A rule that approves an interrupt settles it. The caller never learns
  it was raised.
- A rule that rejects it makes the tool fail.
- An interrupt nobody answers is rejected.

The caller is never sent an interrupt, its data, or a checkpoint.

**A served function call rejects what nobody answered.** A function
served this way, or by `agency serve http`, runs one time with no node to
pause at. `runExportedFunctionCore` sets `cannotPause` on the run's
context once the module's top-level code has run. `renderVerdict` in
`lib/runtime/interrupts.ts` reads it after the whole handler chain has
run: an approval or a rejection from any handler has already returned by
then, so this changes only the case where nobody answered. The function
gets an ordinary rejection, and its failure has `rejected: true`.

A raise from a module's top-level code happens before the flag is set. It
keeps the error that tells the author to wrap the call in a handler.

The handler reads the `rejected` flag. A rejected call replies "The call
needed an approval that nobody gave." and logs the rejection's own
message, which can name the effect. Any other failure is the tool's own
and is sent as written.

**The `tools` node can pause.** It is a node, so an interrupt nobody
answers there returns a checkpoint. The handler logs the effect, drops
the checkpoint, and replies that the tool list could not be read.
