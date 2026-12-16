# A connection's id, and a small data store

Written 2026-12-16. Revised the same day after the review in
`2026-12-16-connection-id-and-store-review.md`. "What the review changed"
at the end lists each change.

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

def setModel(connection: string, name: string): Result {
  updateData(STORE, connection) as data {
    data.model = name
    return data
  }?
  return success("Using ${name}.")
}

public node tools(caller: Caller) {
  return [setModel.partial(connection: caller.connection)]
}

public node chat(caller: Caller, message: string) {
  const data = readData(STORE, caller.connection)
  if (data is failure) {
    return data
  }
  const model = data.value.model ?? "default"
  ...
}
```

- **`setModel` hands on a failed update** with `?`. Without it the tool
  would answer "Using sonnet." when nothing was saved.
- **`chat` does not treat a failed read as "no model chosen".** A damaged
  file and a missing policy rule are failures. A key that was never
  written is not: it reads as `{}`.

The serving policy approves the store once:

```json
{
  "std::storeRead": [{ "match": { "store": "/Users/me/.my-agent/connections" }, "action": "approve" }],
  "std::storeWrite": [{ "match": { "store": "/Users/me/.my-agent/connections" }, "action": "approve" }]
}
```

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
  type, the caller as a node is given it, is that type with `connection`
  added. It is built from the first, so the fields are written once. Two
  types are needed because a caller exists before its connection does:
  the policy decides whether to let a caller in before any id is made.
- **`lib/serve/agent/agentHandler.ts`:** `offeredTools` runs the `tools`
  node with `{ caller }`. It is given the connection and passes the
  caller with the id.
- **`lib/serve/agent/agentChat.ts`:** `turn` and `turnWithParent` pass
  `connection.caller` to the `chat` node. They pass the caller with the
  id.
- **One function builds that value,** so the three places cannot differ.
- **`stdlib/connect.agency`:** the `Caller` type and its doc comment.
- **Not changed:** the policy checks (`admits`, `stillWelcome`,
  `scopes.ts`), which read the stored caller. A rule cannot match on a
  connection's id, and should not: the id is made after the connection
  is approved.

Nothing on the wire changes, so `PROTOCOL_VERSION` stays.

**A program written before this keeps working.** Its nodes are given one
more field, which they do not read. A test on 0.57.4 confirmed the case
that could have failed: a node whose own `Caller` type lacks the field
accepts a caller that has it.

## Part 2: `std::store`

A store is a folder. Each key is one JSON file in it.

```ts
import { readData, updateData, removeData } from "std::store"
```

| Function | What it does |
| --- | --- |
| `readData(store, key)` | The object kept under the key, or `{}` when there is none |
| `updateData(store, key) as data { ... }` | Reads, runs the block, and writes what the block returns |
| `removeData(store, key)` | Removes the key |

Each returns a `Result`. `updateData` returns the object it wrote.

**There is no `writeData`.** With one, the natural code is read, change,
write, and two requests that do that at once lose one of the changes.
`updateData` is the only way to write. A block that ignores its argument
replaces what is there:

```ts
updateData(STORE, key) as data {
  return { model: "sonnet" }
}
```

**It is not `std::memory`.** Memory keeps facts an agent recalls by their
meaning. A store keeps data a program reads by its key. The module's doc
says so in its first lines.

### One file for each key

- **A read or a write touches only that key's data.** One file for the
  whole store would be read and written whole on every call, and every
  key would wait for every other. This was not measured.
- **A write replaces the file in one step.** The host's `writeText`
  writes a file beside the target and renames it over the target, so a
  reader never sees half a file, and a failed write leaves the old one.
- **What is kept is an object.** The block of `updateData` must return
  one. A string, a list or `null` is refused, so `readData` can always
  answer `{}` for a missing key.
- **A file that is not a JSON object is a failure,** not `{}`. Treating
  it as empty would let the next write erase it.

All file access goes through `host.files`, with the store as the root, as
`docs/dev/stdlib/contained-files.md` requires.

### A key's file name

Lowercase letters, digits, `-` and `_` stay as they are. Every other
character is percent-encoded, with lowercase hex digits.

| Key | File |
| --- | --- |
| `conn-4f1c2a9b03de` | `conn-4f1c2a9b03de.json` |
| `ada@example.com` | `ada%40example%2ecom.json` |
| `Ada@example.com` | `%41da%40example%2ecom.json` |
| `../x` | `%2e%2e%2fx.json` |

- **No key can name a file outside the folder.**
- **Capital letters are encoded too.** A Mac's disk ignores case by
  default, so `Ada.json` and `ada.json` are one file there. With capitals
  kept, `Ada@example.com` and `ada@example.com` would be one record on a
  Mac and two on Linux, and one user could read the other's data. The
  two names would also take two locks. A file name therefore has no
  capital letter in it at all, the hex digits included.
- **An empty key, and one whose file name is over 200 characters, is
  refused.**

### Who can read the files

A store's data can be private, which is why it stays out of approvals.
The files follow the same rule: a file is written with mode 0600, and a
folder the store creates has mode 0700. The agent's own connections
folder is kept the same way.

A folder that was already there keeps its mode. The store does not change
a folder it did not make.

### The store's path

`store` is a folder's path. `~` is the home folder, and a relative path
is read from the current folder, as `read` and `write` do.

- **The path is resolved before the interrupt** with `host.files.root`,
  and the real path goes in the payload.
- **After the approval the code uses `host.files.fixedRoot`** on that
  path, which follows no link. A folder swapped for a link while the
  prompt waited is refused, not followed.
- **The folder is made in the same step as the write,** with the
  `makeFolders` option, for the reason `contained-files.md` gives.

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

- `readData` raises `std::storeRead`. `updateData` and `removeData`
  raise `std::storeWrite`.
- **`store` is the folder's real path,** so a rule or an "always
  approve" names the folder that is used.
- **The data is not in the payload.**
- **They are in no effect set.** A rule that approves reading files in a
  folder should not open a store kept there.

They are their own effects, and not `std::read` and `std::write`, for
two reasons:

- **`std::write` shows the content to whoever approves it.** In a served
  program an interrupt nobody settles goes to the caller when the caller
  holds the `parent` scope, so one user's data could be shown to another
  program's user.
- **A rule for files would open a store without meaning to.** A rule that
  approves writes in a folder would approve a store kept in it.

A file rule can match on a folder, so approving one store would have been
possible either way. That is not the reason.

`readData` is tagged `@capabilities(fileRead)`. `updateData` and
`removeData` are tagged `@capabilities(fileRead, fileWrite)`.

### One update at a time

Two requests can arrive together: two tool calls on one connection, or
two requests from one web user. Read, change, write is then unsafe: both
read the same object, and the second write erases the first.

`updateData` holds a lock on the key's file from before the read until
after the write. `removeData` takes the same lock. `readData` takes none:
a file is replaced in one step, so a read gets the old object or the new
one.

**The lock is the host's, `host.files.withLock`.** It is a lock on one
file path, it covers every run that shares the host, and
`lib/stdlib/agentSessions.ts` already uses it for a read followed by a
write. `withLock` from `std::concurrency` is a lock inside one run, and
two requests are two runs, so it does not help here. The review tested
the host's lock: 20 runs of one program each added one to a counter, and
the counter ended at 20.

Two limits of the host's lock, and what this plan does about each:

- **Two programs in one process did not share it.** Each compiled program
  makes its own host, and each Node host had its own table of locks. The
  review split the 20 runs across two compiled programs, and the counter
  ended at 10. An app that serves two agents could hit this. **Fixed
  here:** the table in `lib/host/node/nodeFilesPart.ts` moves into a
  `processSlot`. All Node hosts in a process share one disk, so they
  share one table.
- **An update of a key inside the block of an update of the same key
  never finished.** **Fixed here:** `updateData` and `removeData` keep
  the files a run is updating, and a second one for the same file
  returns a failure that says so. The list is on the run, so two runs
  still wait for each other as they should.

**It does not reach across processes.** Two programs that update the
same key at the same moment each write a whole, valid file, and the later
one wins. A lock file would fix that, and brings the problem of a lock
left behind by a program that crashed. A served agent and a web server
are each one process, so this plan leaves it out. The module's doc says
so in plain words: one program writes a store. A child started with
`run()` is a separate process, so it counts as another program.

### The read, the block and the write are one TypeScript call

`_updateData` in `lib/stdlib/store.ts` takes the lock, reads, calls the
block, checks what came back, and asks for the write. All of it is in one
TypeScript function.

**It must stay that way.** After an interrupt is answered, a TypeScript
helper runs again from its start, and an Agency function skips the
statements it already finished. The review tested both. The block paused
on a question, another request wrote `{ n: 10, other: "kept?" }`, and
then the question was answered:

| Where the steps are | What the file held at the end |
| --- | --- |
| One TypeScript function | `{ n: 11, other: "kept?" }` |
| Agency statements under a lock | `{ before: true, n: 1 }` |

The Agency version did not read again, so it erased the other request's
change. The code carries a comment that says this, so nobody later moves
the steps into Agency.

### What the block returns

`_updateData` checks the block's result before anything is written:

| The block returns | What happens |
| --- | --- |
| An object | It is written, and `updateData` returns it |
| `success(object)` | The object inside is written |
| A failure | Nothing is written. `updateData` returns that failure, unchanged |
| A string, a list, `null`, a number | Nothing is written. `updateData` returns a failure that says an object is needed |
| A set of interrupts | Nothing is written. They are passed on. See below |

A failure is an object, so a check for "is it an object" alone would
save it. The review's prototype did: the key's file held
`{"__type":"resultType","success":false,…}` and the old data was gone.

### An interrupt inside the block

A test with Agency 0.57.4 shows what a helper sees when the block it
called pauses on an interrupt.

- **The call to the block returns the interrupts as its value.** It does
  not throw.
- **After the answer, the helper runs again from its start,** and the
  block carries on after the `raise` with the value the helper gives it
  the second time.

So when the block's result is a set of interrupts, `_updateData` writes
nothing and passes them on. The host's lock is released when the call
returns, so it is never held while a run waits for an answer. On the
resume the helper takes the lock and reads again, and the block continues
with the object as it is then.

One thing follows that an author has to know. **A change the block made
before it asked is lost,** because the block continues with a fresh
object and does not run its earlier lines again. The doc says: ask
before `updateData`, not inside its block.

**A rejected question** ends the block with a failure, and nothing is
written. Today that case hits a separate bug: a handler that rejects a
`raise` inside a block gives `__resultCheckpointId is not defined` in
place of the rejection. It is fixed in its own pull request, and the
store's test for a rejected question lands after it.

### Where the destructive region goes

A function that writes puts the write in a `destructive { }` region. A
failure from inside a region removes the tool from the model's
conversation, because the tool may have half done its work. A failure
before the region leaves the tool usable.

Only the write itself may be in the region. A block that refuses a bad
model name must not cost the model its `setModel` tool.

The write is inside the one TypeScript call, and a region is Agency
syntax, so the wrapper hands `_updateData` a second block that holds the
region:

```ts
export def updateData(store: string, key: string, block: (data: any) -> any): Result raises <std::storeWrite> {
  ...
  return try _updateData(place.store, place.file, block) as text {
    destructive {
      _writeStoreFile(place.store, place.file, text)
    }
  }
}
```

`_updateData` calls it only after the block's result passed every check.
The region's flag is set on the function that contains it, so it is set
exactly when the write starts.

`removeData` puts its remove in a region in the ordinary way.

The build checks this snippet's syntax first, as the package's
`CLAUDE.md` asks.

### Data outlives its conversation

Nothing removes a connection, and a program is not told when a
conversation ends. So a program that keeps data under a connection's id
leaves one file behind for every conversation, and no code can know when
to call `removeData`. A caller that has to connect again gets a new id,
and what was kept under the old one no longer applies.

Both are accepted for this version. The guide section states them.

### Where the code goes

- `stdlib/store.agency`: the three functions, the two effects, the doc.
- `lib/stdlib/store.ts`: the key's file name, the read, the update and
  the remove through `host.files`.
- `lib/host/node/nodeFilesPart.ts`: the lock table in a `processSlot`.
- `lib/typeChecker/alwaysTag.stdlib.test.ts`: a row for each new effect.
- `lib/stdlib/stdlibModules.data.ts`: `make` updates it. It is committed.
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

The host's lock:

- Two hosts in one process take turns on one path.

The store:

- A missing key reads as `{}`. An update is read back. A removed key
  reads as `{}`.
- Keys with `/`, `..`, a space and `@` each get a file inside the folder
  and read back under the same key. An empty key and one that is too
  long are refused.
- Two keys that differ only in case have two file names.
- A block that returns a string, a list or `null` writes nothing.
- A block that returns a failure leaves the old object in place, and
  `updateData` returns that failure. A block that returns `success(…)`
  writes the object inside.
- A file that is not a JSON object is a failure.
- Twenty `updateData` calls on one key from twenty runs, each adding one
  to a counter, leave the counter at twenty. The same with the runs
  split across two compiled programs.
- An `updateData` of a key inside the block of another on the same key
  returns a failure and does not hang.
- A block that raises an interrupt writes nothing while it waits. While
  it waits, the test changes the key. After the answer, both changes are
  in the file.
- A block whose question is rejected writes nothing. This one lands
  after the separate bug is fixed.
- A failure from the block leaves the function's failure with
  `destructiveRan` false. A failed write leaves it true.
- A new file has mode 0600, and a folder the store made has mode 0700.
- Each function raises its effect with the folder's real path, and
  nothing is read or written when it is rejected.

Both together, as an Agency test: the program in "What a program writes"
is served. A tool call on one connection changes what a later chat on
that connection reads, and a chat on a second connection reads the
default. It goes in whichever pull request merges second.

## Docs

- `docs/site/guide/connecting-agents.md`: `Caller` has six fields. Add a
  section, "Keeping something for one connection", with the example. It
  says that the data outlives its conversation, and that a new
  connection starts with none.
- `docs/dev/hosting/agent-connections.md`: in "Each message is a fresh
  run", say that a tool's run does not start from the conversation, and
  point to the id and the store. In "Connections", which lists the
  fields of `Caller`, add that a node also gets `connection` and that a
  policy rule does not see it.
- `docs/dev/runtime/host.md`: the lock covers every host in the process.
- `docs/site/guide/global-vs-static.md`: one row in the comparison
  table, for data kept between runs, pointing to `std::store`.
- `std::store` gets no dev doc of its own. Its module comment holds the
  file layout, the one-program limit, the nested-update failure and the
  interrupt rule, and the generated stdlib page shows it.

## Pull requests

1. The connection's id.
2. `std::store`, with the host's shared lock table.
3. The fix for a rejected `raise` inside a block. It is a separate bug
   and touches neither of the others.

None depends on another, except the one store test named above.

## What the review changed

1. **The process scope for `withLock` is gone.** The host already has
   the lock the store needs. That part was also larger than it said: a
   subprocess asks its parent for a lock with a message that has no
   scope.
2. **The host's lock table is shared by the process,** and a nested
   update of one key fails where it used to hang.
3. **The read, the block and the write are one TypeScript call,** and
   the plan says why.
4. **A block's failure is never saved as data,** and `success(…)` is
   unwrapped.
5. **Capital letters in a key are encoded.**
6. **The example hands on a failed update,** and does not read a failure
   as "nothing chosen".
7. **Files are 0600 and a made folder is 0700.**
8. **The guide says that data outlives its conversation.**
9. **The destructive region holds only the write.**
10. **The path is fixed after approval,** and the folder is made with
    the write.
11. **The small additions:** the capabilities tags, the effects table,
    the generated module list, `run()` as another program, and the
    `Caller` fields in `agent-connections.md`.
12. **The separate bug** gets its own pull request and its own test in
    the store.
