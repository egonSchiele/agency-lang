# Tell a served program which connection it is serving

Written 2026-12-16. Not built.

## The problem

A served program is given the caller on every request:

```ts
public node tools(caller: Caller) { ... }
public node chat(caller: Caller, message: string) { ... }
```

`Caller` has a name, two flags, an address and a callback. It does not
say which connection the request came on.

That matters because each request is its own run, with its own copy of
every global. A chat has the connection's saved conversation to carry
things from one message to the next. A tool has nothing.

A test shows it. This agent was served, and a caller ran `chat`, then
`setModel("sonnet")`, then `chat` again, all on one connection:

```ts
let model: string = "default"

def setModel(name: string): string {
  model = name
  assistantMessage("model-marker:${name}")
  return "model is now ${model}"
}

public node tools(caller: Caller) {
  return [setModel]
}

public node chat(caller: Caller, message: string) {
  return "chat sees model=${model}"
}
```

The second `chat` answered `chat sees model=default`, and its thread did
not hold the tool's marker.

So a tool that should change something for one conversation has to keep
it outside Agency, in a file or in TypeScript. It then needs a name to
keep it under, and it has none. One caller with three conversations open
sends the same name and the same address on all three.

The case that raised it: Perry adds an outside agent to several chats,
each on its own connection. A wrapper around Claude Code wants to offer
`setModel` as a tool, and the model is chosen for one chat.

## The change

`Caller` gains one field:

```ts
export type Caller = {
  name: string;
  verified: boolean;
  sameUser: boolean;
  address: string;
  callback: string | null;
  connection: string
}
```

`connection` is the connection's id, such as `conn-4f1c2a9b03de`. It is
the same on every request of one connection, and it lasts as long as the
connection does, across restarts of the server.

A program binds it into the tools it offers:

```ts
def setModel(connection: string, name: string): string {
  saveModel(connection, name)
  return "Using ${name}."
}

public node tools(caller: Caller) {
  return [setModel.partial(connection: caller.connection)]
}

public node chat(caller: Caller, message: string) {
  const model = savedModel(caller.connection)
  ...
}
```

The caller never sees or sets `connection`: an argument bound with
`.partial` is refused when a caller sends it (`checkedArgs`).

## Why an id, and not saved state

Two other shapes were considered.

- **A tool's run starts from the connection's conversation, as chat
  does.** It would make a tool call part of the chat's history, and two
  requests on one connection would then have to take turns, as two chats
  do.
- **A small store for each connection** (`connectionGet`,
  `connectionSet`). It is more to build, and it decides for the program
  where its state lives.

An id does neither. The program keeps what it likes, where it likes,
under the id. It is also useful for a log line and for a file's name.

## Is the id safe to give out

- **The caller already has it.** Connect returns it, and the caller sends
  it on every request.
- **It is not the secret.** A request needs the id and the secret, and
  the server keeps only a hash of the secret.
- **A served program is the server's own code.** It is given the id of a
  connection to itself.

## Where the code changes

- **`lib/runtime/connections/messages.ts`:** `callerSchema` is strict and
  is what a connection's file stores. It stays as it is. A second type,
  the caller as a node is given it, adds `connection`.
- **`lib/serve/agent/agentHandler.ts`:** `offeredTools` runs the `tools`
  node with `{ caller }`. It is given the connection, and passes the
  caller with the id.
- **`lib/serve/agent/agentChat.ts`:** the two `runNode` calls for chat
  pass `connection.caller`. They pass the caller with the id.
- **One function builds that value,** so the three places cannot differ.
- **`stdlib/connect.agency`:** the `Caller` type and its doc comment.
- **Not changed:** the policy checks (`admits`, `stillWelcome`,
  `scopes.ts`), which read the stored caller. A rule cannot match on a
  connection's id, and should not: the id is made after the connection
  is approved.

Nothing on the wire changes, so `PROTOCOL_VERSION` stays.

**A program written before this keeps working.** Its nodes are given one
more field, which they do not read. A program that declares its own
`Caller` type without the field compiles as before.

## Tests

- `agentHandler`: the `tools` node is given the id of the connection the
  request came on, and two connections from one caller are given
  different ids.
- `agentChat.integration.test.ts`: the `chat` node is given the same id
  on two messages of one connection.
- An Agency test of the pattern above: a tool bound with `.partial`
  keeps a value under the id, a later chat on the same connection reads
  it, and a chat on a second connection does not.
- A caller that sends `connection` as an argument to such a tool is
  refused.

## Docs

- `docs/site/guide/connecting-agents.md`: `Caller` now has six fields.
  Add a short section, "Keeping something for one connection", with the
  example above.
- `docs/dev/hosting/agent-connections.md`, "Each message is a fresh
  run": say that a tool's run does not start from the conversation, and
  point to the id.
