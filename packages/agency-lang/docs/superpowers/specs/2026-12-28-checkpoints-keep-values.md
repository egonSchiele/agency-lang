# A resume gives back the values the program had

Issue: #1765.

## The problem

When a program pauses, its variables are written to a checkpoint as JSON. When
it resumes, they are read back. JSON can hold numbers, strings, lists and
objects. It cannot say "these two variables are the same list". So after a
resume, a program can hold different values from the ones it paused with, and
nothing tells the user.

Every program below was run on main (`c27674d73`) as a test with one interrupt
that is approved. No host pause is involved; an ordinary interrupt is enough.

### 1. Two names for one object become two objects

```
node main() {
  const list: string[] = []
  const sameList = list
  const ok = interrupt my::ask("go on?", { q: "x" })
  sameList.push("item")
  return list
}
```

Returns `[]`. Without the interrupt it returns `["item"]`.

The same happens with a part of an object:

```
const order = { items: [] as string[] }
const items = order.items
const ok = interrupt my::ask("go on?", { q: "x" })
items.push("milk")
return order          // { items: [] }
```

and with a global read into a local:

```
let shared: string[] = []

node viaGlobal() {
  const local = shared
  const ok = interrupt my::ask("go on?", { q: "x" })
  local.push("item")
  return shared       // []
}
```

In the existing tests, sixteen cases break this way once a pause lands between
the two uses. They include `box() as b { ... }`, `table` and `barChart`
blocks, and the agent's `/rename`.

One shape already works: a list passed to a function. The paused function's
caller runs its call again on the resume and passes its own list in, so the
two are the same object again.

```
def addItem(items: string[], item: string) {
  const ok = interrupt my::ask("add ${item}?", { q: item })
  items.push(item)
}

node main() {
  const cart: string[] = []
  addItem(cart, "milk")
  return cart         // ["milk"], correct
}
```

### 2. An object that refers to itself stops the pause

```
const a: any = { name: "a" }
a.self = a
const ok = interrupt my::ask("go on?", { q: "x" })
```

The run logs `TypeError: Converting circular structure to JSON` and nobody is
asked.

### 3. Some values come back as something else

| Before the pause | After the resume | Checked by |
|---|---|---|
| `const s = schema(number)` | `s.parse` is not a function | I ran it |
| `const check = isFailure` | `check` is not a function | I ran it |
| an iterator, `m.entries()` | empty | the triage agent ran it |
| `NaN`, `Infinity` | `null` | the triage agent ran it |

A function written in Agency does survive (`const f = myFunction`). The
checkpoint stores its name and module, and the resume looks it up. A built-in
such as `isFailure` is a plain JavaScript function, and nothing is stored for
it. A schema is an object built at run time, and it is stored as `{}`.

## What is there today

`lib/runtime/revivers/` already has the mechanism for values JSON cannot hold.
Each kind of value has a small class that writes it as a tagged record and
reads it back: `Set`, `Map`, `Date`, `RegExp`, `URL`, `Error`, and Agency
functions. For example a `Set` is stored as
`{ "__nativeType": "Set", "values": [...] }`.

`toTaggedJSON(value)` does the writing. It is called once for each part of a
checkpoint: each frame's arguments, each frame's locals, the globals, and a
few smaller parts. Each call starts from nothing, so no call knows what
another call has already written. That is why two locals in one frame, or a
local and a global, cannot be recorded as the same object.

## The proposed fix

Three changes. The first is the large one.

### A. A checkpoint records which values are the same object

One table is shared by the whole checkpoint while it is written. The writer
walks every part twice.

- **First walk:** count how many times each list and object is reached.
- **Second walk:** write the values. An object reached once is written exactly
  as today. An object reached more than once is written in full the first
  time, with a number, and as a pointer to that number every time after.

The first example then stores:

```json
{
  "list":     { "__nativeType": "Shared", "id": 1, "value": [] },
  "sameList": { "__nativeType": "SameAs", "id": 1 }
}
```

The resume reads the whole checkpoint with one table as well. When it meets
`Shared` it builds the object and remembers it under its number. When it meets
`SameAs` it hands out the remembered object. `sameList.push("item")` then
changes the one list both names point to.

An object that refers to itself is the same case: the object is reached again
while it is still being written, so the inner use becomes a `SameAs`. The
reader creates the empty object first, remembers it, and then fills it in.

A program with no shared values gets the same checkpoint it gets today, byte
for byte, because an object reached once is written as it is now.

### B. Schemas and built-in functions are stored by name

- **A built-in function** such as `isFailure` gets the treatment Agency
  functions have: the runtime keeps a table of its built-ins by name, the
  checkpoint stores the name, and the resume looks it up.
- **A schema** is written by the compiler at the place the program says
  `schema(number)`. The compiler gives each such place a name within its
  module and registers the schema under it when the module loads. The
  checkpoint stores the module and the name.
- **`NaN`, `Infinity` and `-Infinity`** get a tag each.

### C. A value that cannot be saved says so when it is used

Some values cannot be stored at all: an iterator, a promise, an open file, a
function imported from TypeScript. Today they come back as `{}` or as nothing,
and the program fails later with an unrelated message such as "Cannot call
non-function value".

The checkpoint will store a marker with the kind of value. The resume puts a
stand-in in the variable. Any use of the stand-in throws:

```
`entries` held an iterator when the program paused, and an iterator cannot
be saved. Make it again after the pause, or turn it into a list first.
```

A program that holds such a value and never uses it after the pause keeps
working.

## Other ways to fix it, and why I did not pick them

1. **Refuse to pause when two names share an object.** This is small, and it
   turns a silent wrong answer into an error. But `const items = order.items`
   is an ordinary line, and a program that contains it could then never be
   paused. It also does nothing for schemas and built-ins.
2. **Keep sharing only inside one frame.** This is simpler, because each frame
   could keep its own table. It leaves out a global read into a local, which
   is one of the failing shapes, and the agent's `/rename` bug is of that kind.
3. **Make assignment copy the value in the language itself.** Then there is
   nothing to keep. This changes what every Agency program means, and it would
   break `box() as b { ... }`, which depends on the block and the caller
   seeing one object.
4. **A different storage format that keeps object identity by design.** This
   means replacing JSON everywhere a checkpoint goes: the HTTP resume route,
   trace files, the checksum, checkpoint edits. Change A gets the same result
   and leaves a checkpoint as JSON.
5. **Document it.** Tell users not to hold two names for one object across an
   interrupt. A user cannot see where a pause will land: any call into the
   standard library may raise one, and a host can pause anywhere. I do not
   think a rule the user cannot check is a fix.

I picked A because it is the only one that makes the program behave the same
with and without a pause, and it does so without the user learning anything.
It extends the mechanism that is already there, and a checkpoint with no
shared values does not change.

## What else reads a checkpoint

Each of these reads the stored form and has to understand the two new tags. I
have read where they are, and I have not changed or run any of them.

- **Checkpoint edits** (`docs/dev/runtime/checkpoint-patch.md`). An edit names
  a variable by its path. If the path lands on a `SameAs`, the edit must go to
  the shared object, so that both names see it. That is the behaviour a user
  would expect, and it needs code.
- **Resume overrides** (`agency resume`, `rewindFrom`). Replacing a variable
  that was shared should replace that one name and leave the other alone.
- **The debugger and the logs viewer** print stored values. They must show a
  shared list as a list and not as the tag.
- **Trace files** store each frame as a separate block and reuse a block that
  did not change. Numbers are given out in the order values are written, so an
  unchanged frame at the bottom of the stack keeps its numbers. A frame whose
  shared values moved is stored again, as it would be for any change.
- **The checksum and the signature** are computed over the JSON, so they need
  no change.
- **`fork` and `parallel`** give each branch a copy of the globals on purpose.
  That stays as it is: a branch and its parent do not share objects.

Old checkpoints: a checkpoint written before this change has neither tag and
reads correctly with the new reader. A checkpoint written after it does not
read with an older runtime. The checkpoint format version goes up by one, as
it did for the earlier format changes.

## Risks and unknowns

- **Cost.** The writer walks every value twice. A trace writes a checkpoint
  at every statement. I have not measured this. The first walk can be skipped
  for a part that did not change, but that is an optimisation to make only if
  the measurement asks for it.
- **Message threads.** A long conversation is the biggest part of most
  checkpoints. Whether to walk it for shared objects, or to leave it out
  because programs do not hold pieces of it, needs a look at the code.
- **The stand-in in C.** A value that throws on any use is easy to describe
  and awkward to build in JavaScript. A simpler version that throws only when
  it is called or has a property read may be enough. To be decided in the
  plan.
- **Schemas with validators.** A schema can carry `@validate` functions. Those
  are Agency functions and are found by name already, but I have not checked
  that a schema built from a type with validators can be registered the same
  way as a plain one.
- **Values from TypeScript.** An object a TypeScript function returns can be
  of any class. Today it is stored as its plain fields. That does not change
  here, and it may deserve the marker from C.
- **How a pause is tested.** The prototype test mode that found these pauses
  at every statement. It is the right test for this change, and it is not
  merged yet.

## Not covered here

- #1766: a `checkpoint()` id taken before a pause cannot be restored after it.
  The cause is different: the list of saved checkpoints is not carried into
  the resumed run.
- Sharing between a `fork` branch and its parent, which is separate by design.

## Suggested order

1. Change B and the `NaN` tags. Small, no format questions, fixes nineteen
   failing cases in the test mode.
2. Change A, with the readers listed above.
3. Change C.

Each is its own PR.
