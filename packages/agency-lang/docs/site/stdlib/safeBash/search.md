---
name: "search"
description: "Recognize searches in a shell line, and say what to write instead."
---

# search

`safeBash` refuses a search that would otherwise wait for a person. This
module decides which commands are searches, and holds what the model reads.

## Types

### UnreadableSearch

What a line whose search safeBash cannot read holds: nothing but the
 search, other commands too, or a script the bash parser cannot read,
 which may be more than a search.

```ts
/** What a line whose search safeBash cannot read holds: nothing but the
 search, other commands too, or a script the bash parser cannot read,
 which may be more than a search. */
export type UnreadableSearch = "onlySearch" | "otherCommands" | "unparsed"
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L186))

## Constants

### SIMPLER_COMMANDS

What to do with a line that is too complex. It never says to put a script
 in a file: that is the same script, and no easier to review.

```ts
/** What to do with a line that is too complex. It never says to put a script
 in a file: that is the same script, and no easier to review. */
export static const SIMPLER_COMMANDS = "Write simpler commands that do the same thing, each in a call of its own. If it is a script to look at some data, search and read the files instead, and do not move the script to a file."
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L190))

### SEARCH_ADVICE

How to write such a line so that safeBash can read it.

```ts
/** How to write such a line so that safeBash can read it. */
export static const SEARCH_ADVICE: Record<UnreadableSearch, string> = {
  onlySearch: PLAIN_SEARCH,
  otherCommands: "Run the other commands in a line of their own. ${PLAIN_SEARCH}",
  unparsed: SIMPLER_COMMANDS + " ${PLAIN_SEARCH}"
}
```

**Type:** `Record<UnreadableSearch, string>`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L193))

## Functions

### isSearchProgram

```ts
isSearchProgram(name: string): boolean
```

Whether a program, named alone or by its path, searches file contents.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| name | `string` |  |

**Returns:** `boolean`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L38))

### runsSearch

```ts
runsSearch(command: SimpleCommand): boolean
```

Whether a command is a search, or runs one: `xargs grep`, `find -exec grep`, `git grep`.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| command | [SimpleCommand](actions.md#simplecommand) |  |

**Returns:** `boolean`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L140))

### isOnlySearch

```ts
isOnlySearch(commands: FlatCommand[]): boolean
```

Whether a line holds a search, every other command feeds it or reads its output, and none changes a file.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| commands | `FlatCommand[]` |  |

**Returns:** `boolean`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L155))

### unreadableLine

```ts
unreadableLine(reason: string, advice: string): string
```

The refusal of a line whose search safeBash cannot read.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| reason | `string` |  |
| advice | `string` |  |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L199))

### unapprovedFolder

```ts
unapprovedFolder(folder: string): string
```

The refusal of a search in a folder the policy does not approve.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| folder | `string` |  |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L206))

### unapprovedFile

```ts
unapprovedFile(effect: Effect): string
```

The refusal of a search whose line also reads or writes a file the policy does not approve, or "" for any other effect.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| effect | [Effect](actions.md#effect) |  |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/safeBash/search.agency#L213))
