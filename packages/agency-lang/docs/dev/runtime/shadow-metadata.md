# Tags follow variables

`std::tag` lets a program attach tags to a value and read them back. This doc covers where a tag is stored and how it gets copied. The user-facing rules are in `docs/site/guide/tags.md`.

## The rule

A tag belongs to a **location**: a variable, a record field, or a list item. It does not belong to the value stored there.

```ts
const first: string = tag("Paris", "source", "guide")
const second = "Paris"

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
storeWithTags(container, key, value, tags)   // write a value and its tags together
```

`shadow.on` is false until the program loads `std::tag` or restores a checkpoint that has tags. Every line the compiler adds for tags is behind `__shadow.on`, so a program that never imports `std::tag` pays one boolean check per added line. The switch is one value for the whole process, not one per run.

## One rule for every copy

**Get the value and its tags, then store both.** Every route below is this rule.

The compiler side is `compileValue` in `lib/backends/typescriptBuilder.ts`. It takes an expression of the Agency syntax tree and returns three things:

```ts
type CompiledValue = {
  get: TsNode[];        // lines to run first
  value: TsNode;        // the expression for the value
  tags: TsNode | null;  // the expression for its tags, or null for a new value
};
```

What it returns depends on the kind of expression, decided from the syntax tree in `lib/backends/typescriptBuilder/valueTags.ts`:

| The expression | Its tags |
|---|---|
| a variable, `record.field`, `list[index]` | `__tagsAt(container, key)`, read in place |
| a loop variable | the tags on the record of the round |
| `value as Type` (unchecked) | the tags of `value` |
| `a ?? b`, `a \|\| b`, `a && b` | the tags of whichever side was taken |
| an if-expression, a `match` used as a value | the tags of the arm's value (see "The other routes") |
| a call to an Agency function, `receiver.method()` | returned by the call, beside the value |
| `result catch fallback` | the tags of the success's `value`, or of `fallback` |
| a literal, arithmetic, an interpolated string, a call to TypeScript | none |

The generated TypeScript is never read back to decide any of this. An earlier version did that, and matched the names of runtime functions in the emitted code. See "History" at the end.

### A copy with tags read in place

For `const copy = first`:

```ts
const __copyTags = __shadow.on ? __tagsAt(__stack.locals, "first") : undefined;
__stack.locals.copy = __stack.locals.first;
if (__shadow.on) __setTagsAt(__stack.locals, "copy", __copyTags);
```

The tags are read before the assignment because the value can mention the target: after `current = current.next`, `current.next` is a different location.

An assignment always writes, even when it writes "no tags". Otherwise the tags of an old value would stay on a variable that now holds a new one.

### A copy from a call

A call returns its value and the value's tags together. For `const result = identity(key)`:

```ts
const [__value, __valueTags] = await __callWithTags(__run, identity, {
  type: "positional",
  args: [__stack.locals.key],
  tags: __shadow.on ? { args: [__tagsAt(__stack.locals, "key")] } : undefined,
});
__stack.locals.result = __value;
if (__shadow.on) __setTagsAt(__stack.locals, "result", __valueTags);
// then the usual check of `result` for an interrupt or an abort
```

The first line is the `get` of `CompiledValue`. `__callWithTags` is `__call` with a pair for a result (`lib/runtime/call.ts`). A call that paused returns its interrupts as the value, and the check on the target that follows is the one every call assignment already had.

Only a call to an Agency function returns tags. `callKind` in the builder is the one place that decides what a call compiles to, and only the `dispatch` kind goes through `__callWithTags`.

A call that is not copied anywhere, such as the statement `save(record)`, still uses `__call`.

### How tags cross a call

Each call has a `CallRecord` (`shadowMetadata.ts`):

```ts
type CallRecord = {
  argTags?: Record<string, TagRecord>;   // by parameter name
  returnTags?: TagRecord;
};
```

`AgencyFunction.invokeWithTags` makes the record and makes the call's run with it (`Run.callRecord`). A body can reach the record of the call it is the body of, and no other. Two things go through it:

1. **Arguments, on the way in.** The caller's descriptor has the tags of each argument (`tags: { args, named }`). `AgencyFunction` binds them to parameter names with the same `resolveArgs` that binds the values, so positional, named, default, variadic and `.partial` arguments all land on the right parameter, and fills `argTags`. The function's opening line stores each argument in its frame together with its tags:

   ```ts
   __storeArguments(__stack, { value }, [], __run.callRecord?.argTags);
   ```

2. **The returned value, on the way out.** `return value` writes the tags of `value` to the record, and `invokeWithTags` returns them beside the value:

   ```ts
   if (__shadow.on) __returnTags(__run.callRecord, __tagsAt(__stack.args, "value"));
   ```

   `return identity(value)` is the same rule with a call as the value: the call gives the pair, the tags go to this function's record, and the body returns the value.

A block is an Agency function too. It is called through `__call`, gets a record of its own, and its opening line reads its own `argTags`. So a block's parameter never gets the tags of an argument of the function around it, even when the two have the same name.

A fork or parallel branch is not a call, but its block returns a value like one. `runBatch` makes each branch's run with a record of its own, and the tags of each branch's result become the tags of the items in the results list.

On a resumed frame, an argument that is passed again keeps the tags saved with the frame. The function may have changed them before it paused.

### The functions of `std::tag`

They are ordinary Agency functions, and the compiler knows nothing about them. `tag` is:

```ts
export def tag(value: any, key: string, val: any = true): any {
  _tag(value, key, val)
  return value
}
```

`_tag` is TypeScript (`lib/stdlib/tag.ts`). It changes the tags of the parameter `value` of the Agency function that called it, which it finds on the top frame of the run's stack. Then `return value` hands those tags to the caller by the rule above, and the caller's assignment stores them.

This is why a call whose result is dropped changes nothing: `tag(city, "kind", "capital")` as a statement tags the parameter of `tag` and throws the result away. `redact` as a statement still hides the value in logs, because that part goes by a list of values (see "Redaction is a separate list").

### Record and list literals

`{ Authorization: key }` is wrapped so each field gets the tags of what was put in it:

```ts
__literalTags({ Authorization: __stack.locals.key }, __shadow.on ? (__made) => {
  __setTagsAt(__made, "Authorization", __tagsAt(__stack.locals, "key"));
} : undefined)
```

A spread (`{ ...other }`, `[...items]`) copies the tags of every field with `__copyFieldTags`. One wrapper on the outermost literal tags the fields of the literals nested in it.

### The other routes

Each of these has a test in `tests/agency/shadow/`:

- **Loops.** `runner.loop` gives the body a `round` object whose `item` and `second` fields hold the loop variables' tags.
- **Match and if-expressions.** `runner.exitMatch` takes the tags of the arm's value and writes them at the match's result slot, which the copy then reads as a variable.
- **Results.** `success(x)` tags the `value` field. `try f()` puts the tags `f` returned on the `value` field of the success it makes (`__tryCallWithTags`). `catch` reads the tags of `value`, or of the fallback (`__catchResultWithTags`).
- **Pipes.** A stage is a function of the piped value and its tags, and returns what it made with the tags of that (`__pipeBind`).
- **`goto`.** The arguments travel as the fields of `data`, and the node copies their tags onto its `args` on entry.
- **Top-level code.** A global assignment in the module's initializer goes through `compileValue` too, and writes tags at `moduleRecord(moduleId)`.
- **Compound assignment.** `total += price` clears the tags at `total` (`__clearTagsOnAssign`). `key ??= fallback` takes the tags of `fallback` only when it takes its value (`__copyTagsOnAssign`).
- **Writes the runtime makes.** An argument override, a rebound parameter, a checked parameter and a resume override each store the value with `storeWithTags`, and each says in a comment which tags the new value has.

## Saving and restoring

Tags are part of the program's state, so a checkpoint saves them (`CHECKPOINT_FORMAT` 4):

- a frame saves `argTags` and `localTags` beside `args` and `locals` (`StateJSON`)
- the global store saves `tags`, by module and then by name (`GlobalStoreJSON`)
- a record or list with tagged fields is written as `{ __nativeType: "Tagged", fields, v }` (`revivers/taggedReviver.ts`)
- a finished branch saves the tags of its result in `result.tags`

An untagged program's checkpoint has none of these fields, so its size is unchanged.

A checkpoint edit that sets a variable (`setLocal`, `setArg`, `setGlobal`) also removes the variable's saved tags, because it holds a new value. The edit gets the path of the saved tags from the same helper that finds the variable (`tagsJsonPath`, `tagsPath`).

## Redaction is a separate list

`redact(key)` returns `key` with a `redact` tag, and it also adds the value to the run's list of redacted values (`GlobalStore.markRedacted`). The statelog reads the list, not the tags: a log event holds values, and a value in a log has no variable to look up. So every equal string is hidden in the logs.

`tag(key, "redact", true)` and `setTags(key, { redact: true })` do the same two things.

Removing the tag does not take the value off the list.

## Rules that must stay true

Check these when changing anything here.

1. **An assignment always writes tags**, even when it writes "none". If a route skips the write, the tags of the old value stay on a variable that holds a new one.
2. **Tags are read before the assignment and written after it.** The value can mention the target (`current = current.next`).
3. **A computed value has no tags.** Only a direct copy carries them. Do not add a route that carries tags through arithmetic, interpolation or a method call: the guide promises users it does not. String interpolation is out of scope by the owner's decision.
4. **A program that never loads `std::tag` pays one boolean check per added line.** Every generated tag line is behind `__shadow.on`.
5. **A checkpoint of a program with no tags has no tag fields.**
6. **A call's record is made with the call's run and never assigned afterwards.** Nothing takes tags out of it, and nothing writes to another call's record.
7. **`__call` and `__callWithTags` stay two lines.** `throwIfStopped`, then `stopOnInterrupts` around the outcome. A `return` of its own in either is a call that can lose an interrupt (`lib/runtime/call.ts`).
8. **Every route has a test in `tests/agency/shadow/`.**

## Adding a way to copy a value

A new statement or expression that moves a value from one location to another needs tag lines. Without them it clears the tags, which is safe but surprising.

1. Compile the source with `this.compileValue(sourceExpression)` in the builder. Put its `get` lines first.
2. Find where the target keeps its tags with `this.tags.targetLocation(target)`, or `this.tags.locationOf(expression)`.
3. Store with `this.tags.storeLines(location, compiled, constantName)`: its `before` lines go before the assignment and its `after` line goes after.
4. If the new thing is a new kind of expression, add it to the two `switch` statements in `valueTags.ts` (`isRepeatable` and `tagsOf`). They list every kind.
5. If the value crosses a runtime function (as loops, `match` and fork do), pass the tags through that function as an argument or a returned pair. Do not store them on the value.
6. Add a case to the matching file in `tests/agency/shadow/`, and a case to `resume.agency` if the value can be held across a pause.
7. Run `make fixtures` and read the diff of one fixture to see the lines.

## Global secrets do not use tags

An earlier version of global secrets kept a mark in the tags of every location a secret was copied to. That was replaced in January 2027: a secret is now found in a finished checkpoint by its value. `std::tag` and the code in this doc know nothing about secrets. See [global-secrets.md](./global-secrets.md).

## Limits

- **A call whose result is dropped changes nothing.** `tag(x, "k")` as a statement is silent. There is no "unused result" diagnostic in the language.
- **The `std::tag` functions are typed `any`.** The caller writes the type of the variable it assigns to.
- **List methods do not move tags.** `sort`, `reverse`, `map`, `filter`, `push` and the rest are JavaScript methods. A tag stays at its index, so after a reorder it is on a different value.
- **A checked record parameter loses the tags of its fields.** `headers: Headers!` is copied by the check, and the copy's fields have none.
- **A call that is not awaited returns no tags.** `async f()` joins later, and the join stores a value only.
- **A call in a position that is not a statement's value has no tags**, such as a method call used directly as an argument. The hoist pass moves most calls into statements of their own first, so this is rare.
- **Arguments after a spread have no tags.** `send(key, ...rest)` keeps the tags of `key`. What `rest` adds has a position only the run knows.
- **TypeScript code does not see tags.** A value returned by an imported TypeScript function has none.
- **A `static` variable has no tags.** It is a JavaScript variable shared by every run, not a field of an object, so there is no location to key on.
- **A tool call made by a model carries no tags.** The arguments come from the model's reply.

## Known shortcuts

These work, and each is weaker than it should be. They are listed so nobody has to rediscover them.

- **`_tag` finds its caller's parameter by the name `"value"`.** `lib/stdlib/tag.ts` reads `run.stack.lastFrame().args` and uses the key `"value"`, which is the name of the first parameter of every changing function in `stdlib/tag.agency`. Renaming that parameter in one file and not the other breaks tagging. Only `stdlib/tag.agency` loads the TypeScript file, so nothing else can call it.
- **Loading `lib/stdlib/tag.ts` turns `shadow.on` on.** The first `tag(...)` call must arrive with `argTags` already filled, and the compiler no longer knows which calls are to `std::tag`, so the switch cannot wait for the first tag. A program that imports `std::tag` and never tags pays for the tag lines.
- **The switch is one per process.** One run that uses tags turns the lines on for every run in the process.
- **Argument tags are bound in a second pass.** `AgencyFunction.argTagsFor` runs `resolveArgs` a second time, over the tags, where one binding that reports where each argument landed would do. Both passes use the same function, so they cannot disagree about a parameter, but the work is done twice when tags are on.
- **A pair is an array.** `__callWithTags` returns `[value, tags]`, which allocates on every copied call, tags or not. The cost is in the table below.

## Cost

Measured with `node run.mjs 20000 7` on the program in the investigation doc (`docs/superpowers/plans/2026-12-28-shadow-metadata-investigation.md`), against main at `a7816f2c5`, in a program that sets no tags. Medians of seven runs on one machine:

| | main | this design |
|---|---|---|
| copy a variable | 3.22 µs | 3.19 µs |
| call a function and assign its result | 12.06 µs | 12.23 µs |
| write a record | 4.44 µs | 4.36 µs |
| checkpoint of 1,000 records | 137,387 bytes | 137,387 bytes |

The call row is the one the paired return changes. The limit the plan set was 10%.

## Files

- `lib/runtime/state/shadowMetadata.ts`: the store, `CallRecord`, and the small helpers generated code calls.
- `lib/backends/typescriptBuilder/valueTags.ts`: what the tags of an expression are, and the generated lines.
- `lib/backends/typescriptBuilder.ts`: `compileValue`, `callKind`, `variableLocation`.
- `lib/runtime/call.ts`: `__callWithTags`, `__callMethodWithTags`.
- `lib/runtime/agencyFunction.ts`: `invokeWithTags`, `argTagsFor`.
- `lib/runtime/storeArguments.ts`: arguments stored with their tags.
- `lib/runtime/result.ts`: `__tryCallWithTags`, `__catchResultWithTags`, `__pipeBind`.
- `lib/stdlib/tag.ts` and `stdlib/tag.agency`: the `std::tag` functions.
- `tests/agency/shadow/`: one file per group of routes, `calls.agency` for tags crossing calls, and `resume.agency` for checkpoints.

## History

The first version of this feature (December 2026) decided tags by reading the TypeScript the builder had already made. It recognised a call by the name of the runtime function in the emitted node (`__call`, `__catchResult`, `__nn`), edited that node in place, and matched raw code against a regular expression to decide whether an expression could be written twice. It also had the compiler recognise calls to `std::tag` and pass them the location of their first argument, so `tag(x, ...)` could change `x`.

Both were replaced in January 2027. Tags are now decided from the Agency syntax tree, a call returns its tags beside its value, and `tag` returns the value. The plan and its two reviews are in `docs/superpowers/plans/2027-01-01-rework-tags-and-secrets.md`.
