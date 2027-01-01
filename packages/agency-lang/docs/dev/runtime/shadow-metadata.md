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

`redact(key)` sets a `redact` tag on `key`, and it also adds the value to the run's list of redacted values (`GlobalStore.markRedacted`). The statelog reads the list, not the tags: a log event holds values, and a value in a log has no variable to look up. So every equal string is hidden in the logs.

`tag(key, "redact", true)` and `setTags(key, { redact: true })` do the same two things. Programs written before this design set the tag directly, and they must keep hiding their values.

Removing the tag does not take the value off the list.

## `std::tag` functions name a place

A function of `std::tag` changes the variable its caller named, so its call carries `subject: [container, key]`. Three cases have no subject, and each is reported:

| Call | What happens | Where |
|---|---|---|
| `tag(FIXED, ...)` on a `static` | compile error | `refuseTagOnStatic` in `typescriptBuilder.ts` |
| `const mark = tag`, or `tools: [tag]` | compile error | the `variableName` case in `typescriptBuilder.ts` |
| `tag("text", ...)`, `tag(compute(), ...)`, a call made by a model | the call returns a failure | `subjectToChange` in `lib/stdlib/tag.ts` |

`getTags` with no subject returns `{}`. `redact` with no subject still hides the value in the logs.

Before these checks, such a call tagged a throwaway location and returned the tags it had just lost.

## Rules that must stay true

Check these when changing anything here.

1. **An assignment always writes tags**, even when it writes "none". If a route skips the write, the tags of the old value stay on a variable that holds a new one.
2. **Tags are read before the assignment and written after it.** The value can mention the target (`node = node.next`).
3. **A computed value has no tags.** Only a direct copy carries them. Do not add a route that carries tags through arithmetic, interpolation or a method call: the guide promises users it does not.
4. **A program that sets no tag pays one boolean check per added line.** Every generated tag line is behind `__shadow.on`. The one exception is the `subject` of a `std::tag` call, because the first `tag()` is what turns `shadow.on` on.
5. **A checkpoint of a program with no tags has no tag fields.**
6. **Each call has its own `tagPass`.** A fork branch, a parallel branch and a nested call must not write into the enclosing function's.
7. **Every route has a test in `tests/agency/shadow/`.** Global secrets (`global-secrets.md`) ride on these routes, so a route that drops tags is a dropped secret mark there.

## Adding a way to copy a value

A new statement or expression that moves a value from one place to another (a new kind of assignment, loop, block argument, or result wrapper) needs tag lines. Without them it clears the tags, which is safe but surprising.

1. Find where the builder emits the write to the target.
2. Get the tags of the source with `tagsOf(sourceNode)` from `tagEmitter.ts`. It returns null when the source cannot have tags.
3. Write them with `writeTags(targetNode, tags)` after the assignment. Pass null to clear.
4. If the value crosses a runtime function (as loops, `match` and fork do), pass the tags through that function as an argument, the way `runner.exitMatch` does. Do not store them on the value.
5. Add a case to the matching file in `tests/agency/shadow/`, and a case to `resume.agency` if the value can be held across a pause.
6. Run `make fixtures` and read the diff of one fixture to see the lines.

## A known weak point

`tagEmitter.ts` works on the generated TypeScript, not on the Agency AST. It recognises a call by the name of the runtime function in the emitted node (`__call`, `__callMethod`, `__catchResult`, `__nn`) and edits that node in place.

If a later change wraps a call in something else, the emitter stops recognising it, treats it as a computed value, and clears the tags. Nothing fails at compile time. The tests in `tests/agency/shadow/` are what catch it.

The durable fix is for the builder that creates a call node to label it, and for the emitter to read the label. That has not been done.

## Global secrets use the same copies

A global secret marks each location it is copied to with a reserved entry in that location's tags, `__secret`. The functions of `std::tag` hide it. See [global-secrets.md](./global-secrets.md).

## Limits

- **List methods do not move tags.** `sort`, `reverse`, `map`, `filter`, `push` of a tagged variable, and the rest are JavaScript methods. A tag stays at its index, so after a reorder it is on a different value. The guide tells users not to reorder a list with tagged items.
- **A helper tags its own parameter.** `def mark(value) { tag(value, ...) }` leaves the caller's variable alone, and so does `tag(item, ...)` on a loop variable. Both follow from the rule, and both surprise people. The guide has a section on it.
- **TypeScript code does not see tags.** A value returned by an imported TypeScript function has none.
- **A `static` variable has no tags.** It is a JavaScript variable shared by every run, not a field of an object, so there is no location to key on.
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
