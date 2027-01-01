# Tags follow variables

`std::tag` lets a program attach tags to a value and read them back. This doc covers where a tag is stored and how it gets copied. The user-facing rules are in `docs/site/guide/tags.md`.

## The rule

A tag belongs to a **location**: a variable, a record field, or a list item. It does not belong to the value stored there.

```ts
const first = "Paris"
const second = "Paris"
tag(first, "source", "guide")

getTags(first)    // { source: "guide" }
getTags(second)   // {}   an equal string, never copied from `first`

const copy = first
getTags(copy)     // { source: "guide" }   a copy takes the tags

const greeting = "Hello, ${first}"
getTags(greeting) // {}   a computed value is new
```

Before this design, tags on strings were kept by value, so `second` above had the tag too. That behaviour is gone.

## Where a tag is stored

A location is a pair: an object and a key in it.

| What the program names | The object | The key |
|---|---|---|
| a local variable | the frame's `locals` | the name |
| a parameter | the frame's `args` | the name |
| a global variable | `globals.moduleRecord(moduleId)` | the name |
| a record field | the record | the field name |
| a list item | the list | the index |

`lib/runtime/state/shadowMetadata.ts` keeps one `WeakMap` from each such object to the tags of its keys. It is one of the few `WeakMap`s in the runtime: the tags must not keep a record alive, and they must not show up when the record is printed or serialized.

```ts
tagsAt(container, key)            // read
setTagsAt(container, key, tags)   // write a copy; undefined clears
```

`shadow.on` is false until a program sets or restores its first tag. Every line the compiler adds for tags is behind `if (__shadow.on)`, so a program that never tags pays one boolean check per assignment.

## How a copy carries tags

The compiler adds the lines. For `const copy = first` it emits:

```ts
const __copyTags = __shadow.on ? __tagsAt(__stack.locals, "first") : undefined;
__stack.locals.copy = __stack.locals.first;
if (__shadow.on) __setTagsAt(__stack.locals, "copy", __copyTags);
```

The tags are read before the assignment because the value can mention the target: after `node = node.next`, `node.next` names a different place.

`lib/backends/typescriptBuilder/tagEmitter.ts` decides what the tags of a value are, from the generated TypeScript for that value:

- a variable, a field, or an item: the tags at that location
- `a ?? b`, `a || b`, `a && b`, and an if-expression: the tags of whichever side was chosen
- anything else (a literal, arithmetic, an interpolated string, a method call): none, so the target's tags are cleared

An assignment always writes, even when it writes "no tags". Otherwise the tags of an old value would stay on a variable that now holds a new one.

### Record and list literals

`{ Authorization: key }` is wrapped so each field gets the tags of what was put in it:

```ts
__literalTags({ Authorization: __stack.locals.key }, __shadow.on ? (__made) => {
  __setTagsAt(__made, "Authorization", __tagsAt(__stack.locals, "key"));
} : undefined)
```

A spread (`{ ...other }`, `[...items]`) copies the tags of every field with `__copyFieldTags`.

### Calls

The descriptor of a call carries the tags of each argument. `AgencyFunction.run` runs them through the same binding as the arguments themselves (positional, named, defaults, variadic, `.partial`), puts them on the new frame's `args`, and after the function returns, leaves the tags of the returned value in `descriptor.tags.result` for the caller's assignment to read.

```ts
const __callTags = __shadow.on ? { args: [__tagsAt(__stack.locals, "key")] } : undefined;
__stack.locals.result = await __call(__run, identity, { type: "positional", args: [...], tags: __callTags });
if (__shadow.on) __setTagsAt(__stack.locals, "result", __callTags?.result);
```

Inside the function, `return value` emits `__returnTags(__run.tagPass, tags)`. `return f(x)` passes its own `tagPass` on as `forward`, so the tags of what `f` returned reach this function's caller.

The functions of `std::tag` need to know which location the caller named, not only its tags. A call to one of them also carries `subject: [container, key]`. The compiler recognises these calls by their import (`NameClassifier.isStdTagFunction`), aliases included.

### The other routes

Each of these has its own few lines, and a test in `tests/agency/shadow/`:

- **Loops.** `runner.loop` gives the body a `round` object whose `item` and `second` fields hold the loop variables' tags.
- **Match.** `runner.exitMatch` takes the tags of the arm's value and writes them at the match's result slot.
- **Results.** `success(x)` tags the `value` field. `catch`, `?`, and pipes read and write the tags of `value`.
- **Fork and parallel.** Each branch gets its own `tagPass`, so a branch's `return` cannot write to the enclosing function's. The tags of each branch's result become the tags of the items in the results list, and are saved with a finished branch's result.
- **`goto`.** The arguments travel as the fields of `data`, and the node copies their tags onto its `args` on entry.
- **Top-level code.** A global assignment in the module's initializer writes tags at `moduleRecord(moduleId)`.
- **Compound assignment.** `total += price` clears the tags at `total`. `key ??= fallback` takes the tags of `fallback` only when it takes its value.

## Saving and restoring

Tags are part of the program's state, so a checkpoint saves them (`CHECKPOINT_FORMAT` 4):

- a frame saves `argTags` and `localTags` beside `args` and `locals` (`StateJSON`)
- the global store saves `tags`, by module and then by name (`GlobalStoreJSON`)
- a record or list with tagged fields is written as `{ __nativeType: "Tagged", fields, v }` (`revivers/taggedReviver.ts`)
- a finished branch saves the tags of its result in `result.tags`

An untagged program's checkpoint has none of these fields, so its size is unchanged.

A checkpoint edit that sets a variable (`setLocal`, `setArg`, `setGlobal`) also removes the variable's saved tags, because it holds a new value.

## Redaction is a separate list

`redact(key)` sets a `redact` tag on `key`, and it also adds the value to the run's list of redacted values (`GlobalStore.markRedacted`). The statelog reads the list, not the tags: a log event holds values, and a value in a log has no variable to look up. So every equal string is hidden in the logs, and `tag(key, "redact", true)` on its own hides nothing.

## Global secrets use the same copies

A global secret marks each location it is copied to with a reserved entry in that location's tags, `__secret`. The functions of `std::tag` hide it. See [global-secrets.md](./global-secrets.md).

## Limits

- **List methods do not move tags.** `sort`, `reverse`, `map`, `filter`, `push` of a tagged variable, and the rest are JavaScript methods. A tag stays at its index. The guide tells users not to reorder a list with tagged items.
- **TypeScript code does not see tags.** A value returned by an imported TypeScript function has none.
- **A `static` variable has no tags.** It is a JavaScript variable, not a field of an object, so there is no location to key on.
- **A tool call made by a model carries no tags.** The arguments come from the model's reply.

## Cost

Measured with `node run.mjs 20000 7` on the program described in the plan, against main at `a7816f2c5`, in a program that sets no tags:

| | before | after |
|---|---|---|
| copy a variable | 3.22 µs | 3.35 µs |
| call a function | 12.06 µs | 12.24 µs |
| write a record | 4.44 µs | 4.49 µs |
| checkpoint of 1,000 records | 137,387 bytes | 137,387 bytes |

## Files

- `lib/runtime/state/shadowMetadata.ts`: the store.
- `lib/backends/typescriptBuilder/tagEmitter.ts`: the generated lines.
- `lib/runtime/agencyFunction.ts`: tags through a call (`CallTags`, `tagPassFor`).
- `lib/stdlib/tag.ts`: the `std::tag` functions.
- `tests/agency/shadow/`: one file per group of routes, and `resume.agency` for checkpoints.
