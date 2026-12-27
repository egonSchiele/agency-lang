---
name: "store"
description: "Keep JSON under a key, in a folder, between runs."
---

# store

A store keeps data a program reads by its key.

  Every run starts with a fresh copy of each global, so a program that
  serves many users, or many conversations, keeps what belongs to each of
  them outside the run. A store is a folder with one JSON file for each
  key:

  ```ts
  import { readData, updateData } from "std::store"

  static const STORE = "~/.my-app/users"

  def countVisit(user: string): Result {
    const data = updateData(STORE, user) as data {
      data.visits = (data.visits ?? 0) + 1
      return data
    }?
    return success("Visit ${data.visits}.")
  }
  ```

  `updateData` is the only way to write. It reads the key's object, hands
  it to the block, and writes what the block returns, and no other update
  of that key runs in between. So two requests that add to one counter at
  the same moment both count. To replace what is there, return a new
  object and ignore the one given:

  ```ts
  updateData(STORE, user) as data {
    return { visits: 0 }
  }
  ```

  ## What is kept

  - What is kept under a key is an object, as JSON keeps it. A block that
    returns a string, a list or `null` writes nothing, and `updateData`
    returns a failure. So does one that returns a `Date`, which JSON keeps
    as a string. A `Date` in a field is kept as a string too, and
    `updateData` returns the object as the next read will give it.
  - A block that returns a failure writes nothing, and `updateData`
    returns that failure. A block that returns `success(object)` writes
    the object.
  - A key that was never written reads as `{}`. A file that does not hold
    a JSON object is a failure.
  - Any text can be a key, such as an email address. A key's file name is
    the key with everything but lowercase letters, digits, `-` and `_`
    percent-encoded, so `Ada` and `ada` are two keys on every disk.
  - A file is written for its owner only, and so is a folder the store
    makes. A folder that was already there is left as it is.

  ## Approvals

  Reading raises `std::storeRead`, and updating and removing raise
  `std::storeWrite`. Both name the store's folder and the key, and never
  the data. A policy approves one store with a rule for each:

  ```json
  {
    "std::storeRead": [{ "match": { "store": "/Users/me/.my-app/users" }, "action": "approve" }],
    "std::storeWrite": [{ "match": { "store": "/Users/me/.my-app/users" }, "action": "approve" }]
  }
  ```

  A rule for reading or writing files does not approve a store.

  ## Things to know

  - **One program writes a store.** Updates take turns inside one process.
    Two processes that update one key at the same moment each write a
    whole file, and the later one wins. A program started with `run()` is
    another process.
  - **Ask before `updateData`, not inside its block.** When the block
    raises an interrupt and the run waits for an answer, nothing is
    written and other updates go on. After the answer, the block goes on
    with the object it was given. If the key changed in the meantime,
    nothing is saved and `updateData` returns a failure that says so. Call
    it again to work from what is there now.
  - **An update or a remove inside the block of `updateData` fails,**
    whatever its key. Of the same key it would wait for itself, and of
    another key two requests could each wait for the other. Change one key
    after the other, or make both changes to one key in one block.

## Effects

### std::storeRead

```ts
@always(store)
effect std::storeRead {
  store: string;
  key: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/store.agency#L98))

### std::storeWrite

```ts
@always(store)
effect std::storeWrite {
  store: string;
  key: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/store.agency#L104))

## Functions

### readData

```ts
readData(store: string, key: string): Result raises <std::storeRead>
```

Read the object kept under a key in a store. A key with nothing kept reads as an empty object.

`store` is a folder's path. `~` is the home folder, and a relative
  path starts at the current folder. A folder that does not exist yet
  reads as an empty store.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| store | `string` |  | The store's folder |
| key | `string` |  | The key the object is kept under |

**Returns:** `Result`

**Throws:** `std::storeRead`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/store.agency#L113))

### updateData

```ts
updateData(
  store: string,
  key: string,
  block: (data: any) -> any,
): Result raises <std::storeWrite>
```

Change the object kept under a key in a store. No other update of the key runs between the read and the write.

The block is given the key's object, or `{}` for a key with nothing
  kept, and returns the object to keep. The returned `Result` holds the
  object that was written.

  Check the `Result`: when the update is not approved, or the block fails,
  nothing is saved.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| store | `string` |  | The store's folder |
| key | `string` |  | The key the object is kept under |
| block | `(data: any) => any` |  |  |

**Returns:** `Result`

**Throws:** `std::storeWrite`

**Needs:** `fileRead`, `fileWrite`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/store.agency#L146))

### removeData

```ts
removeData(store: string, key: string): Result raises <std::storeWrite>
```

Remove a key, and the object kept under it, from a store.

Removing a key that has nothing kept succeeds.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| store | `string` |  | The store's folder |
| key | `string` |  | The key to remove |

**Returns:** `Result`

**Throws:** `std::storeWrite`

**Needs:** `fileRead`, `fileWrite`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/store.agency#L173))
