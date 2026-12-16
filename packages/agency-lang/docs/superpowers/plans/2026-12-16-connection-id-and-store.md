# A connection's id, and a small data store

Written 2026-12-16. Not built.

Two additions that do not depend on each other:

1. `Caller` says which connection a request came on.
2. `std::store` keeps JSON under a key, in a folder.

Together they let a served program keep something for one conversation.
The store is just as useful with no connection at all: a web server can
keep each user's data under the user's id.

## The problem

Each request to a served program is its own run, with its own copy of
every global. A chat carries on from one message to the next only because
Agency saves the conversation for the connection. A tool has nothing.

A test shows it. This agent was served, and a caller ran `chat`, then
`setModel("sonnet")`, then `chat` again, all on one connection:

```ts
let model: string = "default"

def setModel(name: string): string {
  model = name
  return "model is now ${model}"
}

public node tools(caller: Caller) {
  return [setModel]
}

public node chat(caller: Caller, message: string) {
  return "chat sees model=${model}"
}
```

The second `chat` answered `chat sees model=default`.

That is how runs should behave, and this plan does not change it. A
variable that carried over between requests would also break at an
interrupt: a run paused for an answer would hold an old copy, and would
write it over newer changes when it resumed.

So what a program wants to keep goes outside the run, as it would on a
web server that keeps each user's data in a database. Two things are
missing for that:

- **A name to keep it under.** `Caller` has a name and an address. One
  caller with three conversations open sends the same two on all three.
- **A simple place to keep it.** Today a program writes its own file
  handling, or keeps the data in TypeScript.

The case that raised it: Perry adds an outside agent to several chats,
each on its own connection. A wrapper around Claude Code wants to offer
`setModel` as a tool, and the model is chosen for one chat.

## What a program writes

```ts
import { Caller } from "std::connect"
import { readData, updateData } from "std::store"

static const STORE = "~/.my-agent/connections"

def setModel(connection: string, name: string): string {
  updateData(STORE, connection) as data {
    data.model = name
    return data
  }
  return "Using ${name}."
}

public node tools(caller: Caller) {
  return [setModel.partial(connection: caller.connection)]
}

public node chat(caller: Caller, message: string) {
  const data = readData(STORE, caller.connection) catch {}
  const model = data.model ?? "default"
  ...
}
```

The serving policy approves the store once:

```json
{
  "std::storeRead": [{ "match": { "store": "/Users/me/.my-agent/connections" }, "action": "approve" }],
  "std::storeWrite": [{ "match": { "store": "/Users/me/.my-agent/connections" }, "action": "approve" }]
}
```

This snippet has not been compiled. The build checks its syntax first, as
the package's `CLAUDE.md` asks.

## Part 1: the connection's id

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

**The field is `connection`, not `id`.** `caller.id` reads as the
caller's own id, and one caller has a different one on each connection.

**A tool gets it by partial application.** The `tools` node binds it, as
above. The caller never sees or sets a bound argument: `checkedArgs`
refuses one a caller sends. That matters here. A tool that took the id
as an ordinary parameter would let a caller name another conversation's
id and change that conversation's data.

**There is no function that returns the current connection.** It would
have to find the connection from inside any function a served run calls,
which means carrying it on the run. Binding uses what the language
already has.

### Is the id safe to give out

- **The caller already has it.** Connect returns it, and the caller sends
  it on every request.
- **It is not the secret.** A request needs the id and the secret, and
  the server keeps only a hash of the secret.
- **A served program is the server's own code.** It is given the id of a
  connection to itself.

### Where the code changes

- **`lib/runtime/connections/messages.ts`:** `callerSchema` is strict,
  and it is what a connection's file stores. It stays as it is. A second
  type, the caller as a node is given it, adds `connection`.
- **`lib/serve/agent/agentHandler.ts`:** `offeredTools` runs the `tools`
  node with `{ caller }`. It is given the connection and passes the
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
more field, which they do not read.

## Part 2: `std::store`

A store is a folder. Each key is one JSON file in it.

```ts
import { readData, writeData, updateData, removeData } from "std::store"
```

| Function | What it does |
| --- | --- |
| `readData(store, key)` | The object kept under the key, or `{}` when there is none |
| `writeData(store, key, data)` | Replaces what is kept under the key |
| `updateData(store, key) as data { ... }` | Reads, runs the block, and writes what the block returns |
| `removeData(store, key)` | Removes the key |

Each returns a `Result`. `updateData` returns the object it wrote.

### One file for each key

- **A read or a write touches only that key's data.** One file for the
  whole store would be read and written whole on every call, and every
  key would wait for every other. This was not measured.
- **A write replaces the file in one step.** The host's `writeText`
  writes a file beside the target and renames it over the target, so a
  reader never sees half a file, and a failed write leaves the old one.
- **The file's name is the key, encoded.** Letters, digits, `-` and `_`
  stay as they are, and every other character is percent-encoded. So
  `conn-4f1c2a9b03de` is `conn-4f1c2a9b03de.json`, an email address works
  as a key, and no key can name a file outside the folder. An empty key,
  and one whose encoded name is over 200 characters, is refused.
- **What is kept is an object.** `writeData` and the block of
  `updateData` must give one. A string, a list or `null` is refused, so
  `readData` can always answer `{}` for a missing key.
- **A file that is not a JSON object is a failure,** not `{}`. Treating
  it as empty would let the next write erase it.

All file access goes through `host.files`, with the store as the root, as
`docs/dev/stdlib/contained-files.md` requires.

### The store's path

`store` is a folder's path. `~` is the home folder, and a relative path
is read from the current folder, as `read` and `write` do. The folder is
made on the first write.

### Effects

Two effects of the module's own:

```ts
@always(store)
effect std::storeRead {
  store: string
  key: string
}

@always(store)
effect std::storeWrite {
  store: string
  key: string
}
```

- `readData` raises `std::storeRead`. `writeData`, `updateData` and
  `removeData` raise `std::storeWrite`.
- **`store` is the folder's real path,** resolved before the interrupt,
  so a rule or an "always approve" names the folder that is used.
- **The data is not in the payload.** It can be private, and an approval
  is shown to a person.
- **They are in no effect set.** A rule that approves reading files in a
  folder should not open a store kept there.

They are their own effects, and not `std::read` and `std::write`, for a
reason that shows in a served program. An interrupt nobody settles goes
to the caller when the caller holds the `parent` scope. With the file
effects, each write would reach the caller's user as "write this file?",
for a file on another machine. With these, one rule in the serving
policy approves the store and nothing else.

### One update at a time

Two requests can arrive together: two tool calls on one connection, or
two requests from one web user. Read, change, write is then unsafe: both
read the same object, and the second write erases the first.

`updateData` holds a lock for its store and key from before the read
until after the write. `writeData` and `removeData` take the same lock.
`readData` takes none: a file is replaced in one step, so a read gets the
old object or the new one.

**The lock is for the whole process,** not for one run. `withLock` from
`std::concurrency` is a lock inside one run, and two requests are two
runs, so it does not help here. The store keeps its own table of waiting
callers by file path, in TypeScript, where state is shared across runs.
The stdlib guide says a helper must not keep per-run state in a module.
This table is not per-run state: it exists to be shared by every run, and
the code says so.

**It does not reach across processes.** Two programs that update the
same key at the same moment each write a whole, valid file, and the later
one wins. A lock file would fix that, and brings the problem of a lock
left behind by a program that crashed. A served agent and a web server
are each one process, so this plan leaves it out and the module's doc
says so.

### An interrupt inside the block

A test with Agency 0.57.4 shows what a helper sees when the block it
called pauses on an interrupt.

```ts
const out = withData() as data {
  raise interrupt("ok?")
  return "block saw ${data}"
}
```

- **The call to the block returns the interrupts as its value.** It does
  not throw. A helper that wrote whatever the block returned would write
  the interrupts to the store.
- **After the answer, the helper runs again from its start,** and the
  block carries on after the `raise` with the value the helper gives it
  the second time. The test gave `data-1` first and `data-2` on the
  resume, and the block returned `block saw data-2`.

So `updateData` does this:

1. When the block's result is a set of interrupts, it writes nothing,
   releases the lock, and passes them on. The lock is never held while a
   run waits for an answer.
2. On the resume it takes the lock and reads again. The block continues
   with the object as it is then.

One thing follows that an author has to know. **A change the block made
before it asked is lost,** because the block continues with a fresh
object and does not run its earlier lines again. The doc says: ask
before `updateData`, not inside its block.

### Where the code goes

- `stdlib/store.agency`: the four functions, the two effects, the doc.
- `lib/stdlib/store.ts`: the key's file name, the read and write through
  `host.files`, and the lock table.
- `docs/site/.vitepress/config.mts`: the module's page in the `/stdlib/`
  sidebar. `make doc` writes the page.

## Tests

The connection's id:

- The `tools` node is given the id of the connection the request came
  on, and two connections from one caller are given different ids.
- The `chat` node is given the same id on two messages of one
  connection.
- A caller that sends `connection` to a tool that has it bound is
  refused.

The store:

- A missing key reads as `{}`. A write is read back. A removed key reads
  as `{}`.
- Keys with `/`, `..`, a space and `@` each get a file inside the folder
  and read back under the same key. An empty key and one that is too
  long are refused.
- A value that is not an object is refused. A file that is not a JSON
  object is a failure.
- Twenty `updateData` calls on one key from twenty runs in one process,
  each adding one to a counter, leave the counter at twenty.
- A block that raises an interrupt writes nothing while it waits, and
  writes once after the answer, with the object as it was then.
- Each function raises its effect with the folder's real path, and
  nothing is read or written when it is rejected.

Both together, as an Agency test: the program in "What a program writes"
is served. A tool call on one connection changes what a later chat on
that connection reads, and a chat on a second connection reads the
default.

## Docs

- `docs/site/guide/connecting-agents.md`: `Caller` has six fields. Add a
  section, "Keeping something for one connection", with the example.
- `docs/dev/hosting/agent-connections.md`, "Each message is a fresh
  run": say that a tool's run does not start from the conversation, and
  point to the id and the store.
- `docs/dev/stdlib/store.md`: the file layout, the lock and why it is
  the process's, the interrupt rule. One line for it in `CLAUDE.md`.

## Two pull requests

1. The connection's id.
2. `std::store`.

Either can merge first.
