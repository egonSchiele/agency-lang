# Review: a connection's id, and a small data store

Reviewed 2026-12-16, against the plan at commit `56f82de06`.

## Verdict

- **Part 1, the connection's id:** ready to build.
- **Part 2, the process lock:** leave it out. The repo already has the
  lock the store needs, `host.files.withLock`.
- **Part 3, `std::store`:** right idea, with four things to fix before
  building. As written, it can lose updates after an interrupt, save an
  error as a user's data, and mix up two users' keys on a Mac. Its main
  example also reports success when nothing was saved.

I built a small prototype of `updateData` in the main checkout, which is
at 0.57.0, and have since deleted it. The branch has the same host lock
and the same code generator. Where a finding says "tested", it was tested
on that prototype.

## Fix before building

### 1. Part 2 duplicates `host.files.withLock`

The host has a lock on one file path. From `docs/dev/runtime/host.md`:

> `withLock(root, target, work)` holds a lock on one path for the length
> of `work`. The lock belongs to the host, so it covers every run that
> shares it, which the per-run lock in `lock.md` does not.

`lib/stdlib/agentSessions.ts` already uses it for a read followed by a
write. All runs of one served program share a host.

Tested: 20 runs of one program each added one to a counter under this
lock, and the counter ended at 20.

Part 2 is also larger than the plan says. In a subprocess,
`agency.withLock` sends a `lockAcquire` message to the parent, and that
message has no scope. The parent would take a `"process"` lock as a run
lock. The plan does not mention this path.

**Change:** drop Part 2 and its pull request. Use `host.files.withLock`
inside `lib/stdlib/store.ts`.

Two limits of the host lock need a decision:

- **Two programs in one process do not share it.** Each compiled program
  makes its own host, and each Node host has its own table of locks.
  Tested: with the 20 runs split across two compiled programs, the
  counter ended at 10. An app that serves two agents could hit this. The
  fix is to keep the `locks` table in `nodeFilesPart.ts` in a
  `processSlot`, since all Node hosts share one disk.
- **A nested update of the same key hangs.** Tested: an `updateData`
  inside the block of another, on the same key, never finished.
  `std::concurrency`'s lock throws in that case. Detect it and return a
  failure. If you choose not to, the module's doc has to warn about it.

### 2. The read, the block and the write must be one TypeScript call

The plan says that after an answer "the helper runs again from its
start". That is true of a TypeScript helper. An Agency function skips the
statements it already finished. "Where the code goes" does not say which
one runs the block, and using `withLock` from `std::concurrency` suggests
Agency:

```ts
withLock(...) as {
  const data = _read(store, key)
  const next = block(data)
  _write(store, key, next)
}
```

I tested both. The block paused on a question, another request wrote
`{ n: 10, other: "kept?" }`, and then the question was answered:

| Where the steps are | What the file held at the end |
| --- | --- |
| One TypeScript function | `{ n: 11, other: "kept?" }` |
| Agency, as above | `{ before: true, n: 1 }` |

The Agency version did not read again, so it erased the other request's
change.

**Change:** say that `_updateData` in `lib/stdlib/store.ts` takes the
lock, reads, calls the block, checks for interrupts, and writes. Say why,
so nobody later moves those steps into Agency.

**Add a test:** change the key while the block waits for its answer, then
check that the change is still there.

### 3. A block that fails has its failure saved as data

The plan refuses a string, a list or `null`. A `Failure` is an object, so
it passes that check. Take a block that validates its input:

```ts
updateData(STORE, key) as data {
  return pickModel("nope")   // returns failure("no model named nope")
}
```

Tested: the key's file then held
`{"__type":"resultType","success":false,"error":"no model named nope",…}`.
The old data was gone, and the next `readData` would return that object
as the user's settings.

**Change:** when the block returns a failure, write nothing and return
the failure. Decide what a returned `success(...)` means too. Unwrapping
it is the natural choice.

**Add a test:** a block that fails leaves the old object in place.

### 4. Keys that differ only in case share a file on a Mac

The file name keeps letters as they are, and a Mac's disk ignores case by
default. Tested on this machine: after writing `Ada.json`, reading
`ada.json` returned its contents.

So `Ada@example.com` and `ada@example.com` would be one record on a Mac
and two on Linux. If a web server treats them as two users, one user
reads the other's data. The two names also take two different locks, so
updates can be lost as well. Connection ids are lowercase hex and are not
affected.

**Change:** percent-encode capital letters too, so `Ada` becomes
`%41da`. To keep names distinct on such a disk, write the escapes' own
hex digits in one fixed case.

**Add a test:** two keys that differ only in case have two file names.

### 5. The example says "Using sonnet." when nothing was saved

`setModel` ignores the `Result` that `updateData` returns. Tested with
the write rejected: no file was written, and the tool still answered
`Using sonnet.`

The plan puts this example in the guide, so people will copy it. For
example:

```ts
def setModel(connection: string, name: string): Result {
  updateData(STORE, connection) as data {
    data.model = name
    return data
  }?
  return success("Using ${name}.")
}
```

The `?` returns the failure to the caller when the update fails.

`readData(...) catch {}` in `chat` has a milder form of the problem. A
damaged file, or a missing policy rule, looks the same as "no model
chosen". The guide should say so, or the example should handle the
failure.

## Decide and add to the plan

### 6. Who can read the files

The plan keeps the data out of the interrupt because it can be private.
On disk, the prototype's files had mode 644 in a folder of mode 755, so
other users of the machine could read them. The agent's own connections
folder is made with `privateDir`, mode 0700.

I suggest mode 0600 for the files, through the `fileMode` option of
`writeText`, and 0700 for a folder the store creates.

### 7. Data outlives its conversation

Nothing removes a connection, and a program is not told when a
conversation ends (`agent-connections.md`, "Connections"). So the example
leaves one file behind for every chat, and no code can know when to call
`removeData`. A caller that has to connect again gets a new id, and its
saved model no longer applies.

Both are acceptable for a first version. The guide section should state
them.

### 8. What a failure does to the tool

Stdlib functions that write put the write in a `destructive { }` region.
A failure from inside a region removes the tool from the model's
conversation. With the block inside the region, one bad model name would
remove `setModel`.

The plan should say where the region goes. A failure before the write,
including one from the block, should leave the tool usable.

### 9. The path after approval

The plan resolves the folder before the interrupt. It should also say
that the code after the approval uses `host.files.fixedRoot` on that
path, and creates the folder with `makeFolders` in the same step as the
write. `contained-files.md` gives the reasons: otherwise a link placed
there during the prompt could redirect the write.

## Small additions

- **Capabilities:** the three functions need `@capabilities(fileRead)` or
  `@capabilities(fileRead, fileWrite)`.
  `lib/stdlibCapabilities.test.ts` checks this.
- **The effects table:** `lib/typeChecker/alwaysTag.stdlib.test.ts` fails
  until it has a row for each new effect.
- **Generated list:** `make` updates `lib/stdlib/stdlibModules.data.ts`.
  Commit it.
- **"One program writes a store":** a child started with `run()` is a
  separate process, so it counts as another program. The module's doc
  should say so.
- **`agent-connections.md`, "Connections":** it lists the fields of
  `Caller`. Add that a node also gets `connection`, and that a policy
  rule does not see it.

## What I checked and agree with

- The three places that pass a caller to a node are the only three:
  `offeredTools`, `turn` and `turnWithParent`.
- `checkedArgs` refuses an argument bound with `.partial(...)`, and
  `describedTool` leaves it out of the tool's description.
- Keeping `callerSchema` as it is keeps the id out of the stored file and
  the policy check.
- The example in "What a program writes" compiles, with stubs for the
  store's functions and `caller.address` in place of `caller.connection`.
- Leaving out `writeData`, and giving the store its own effects, are both
  good decisions.

## A separate bug

A handler that rejects a `raise` inside a block gives the error
`__resultCheckpointId is not defined` in place of the rejection. It
happens with no store involved, for a block passed to a function from a
node, on 0.57.0. The templates involved are the same on this branch. It
affects the store's "interrupt inside the block" case, so it needs its
own fix, and the store should have a test for a rejected question.

## Pull requests

With Part 2 gone there are two, and neither depends on the other:

1. The connection's id.
2. `std::store`, with the shared lock table if you want two programs in
   one process covered.

The test of both together goes in whichever merges second.
