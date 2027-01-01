---
name: Tags and Redaction
description: Attach arbitrary tags to values with std::tag, and use the built-in redact tag to keep secrets like API keys out of state logs.
---

# Tags and Redaction

## Adding tags

The `std::tag` module lets you attach arbitrary tags to values and read them
back anywhere in your program.

```ts
import { tag, setTags, getTags, removeTag, removeAllTags } from "std::tag"

// attach a key/value tag
tag(x, "source", "user-upload")

// value defaults to true
tag(x, "reviewed")

// attach several at once
setTags(x, { team: "growth", tier: 2 })

// Now read them back
const tags = getTags(x)
// { source: "user-upload", reviewed: true, team: "growth", tier: 2 }

// removing tags
removeTag(x, "reviewed")
removeAllTags(x)
```

All of these functions return the value's current tags.

## Tags follow variables

A tag belongs to a variable, a record field, or a list item. It does not
belong to the value stored there. Two variables that hold equal strings have
separate tags:

```ts
const first = "Paris"
const second = "Paris"
tag(first, "source", "guide")

getTags(first)    // { source: "guide" }
getTags(second)   // {}
```

A copy takes the tags with it. These all copy tags:

```ts
const copy = first                       // plain assignment
const headers = { Authorization: first } // into a record field
const items = [first]                    // into a list
const again = headers.Authorization      // back out of a field
const chosen = maybe ?? first            // ??, ||, and if-expressions
const [head] = items                     // destructuring
for (item in items) { }                  // the loop variable
send(first)                              // the parameter inside send
const result = identity(first)           // a value a function returns unchanged
```

A value your program computes is a new value, and it has no tags:

```ts
const greeting = "Hello, ${first}"   // no tags
const longer = first + "!"           // no tags
const upper = first.toUpperCase()    // no tags
```

### A helper tags its own parameter

A parameter is a variable of its own. So is a loop variable. Tagging one
leaves the caller's variable alone:

```ts
def mark(value: string) {
  tag(value, "marked", true)      // tags the parameter `value`
}

const city = "Rome"
mark(city)
getTags(city)                     // {}

for (item in items) {
  tag(item, "seen", true)         // tags the loop variable `item`
}
getTags(items[0])                 // {}
```

This is true for records too: `tag(record, ...)` inside a helper tags the
helper's parameter, not the record.

To tag from a helper, return the value and assign it. To tag a list item, name
it by its index:

```ts
def marked(value: string): string {
  tag(value, "marked", true)
  return value
}

const city = marked("Rome")
getTags(city)                     // { marked: true }

tag(items[0], "seen", true)
```

### Limits

- **List methods move values, not tags.** A tag on a list item stays at its
  position. After `items.reverse()`, the tag that was on the first item is on
  whatever value is first now. The same goes for `sort`, `map`, `filter` and
  the rest. Do not reorder a list whose items you have tagged.
- **A `static` variable cannot be tagged.** `tag` on one is a compile error.
  Copy it into a `const` or `let` first.
- **`tag` needs a place to put the tag.** Its first argument must be a
  variable, a record field or a list item. `tag("text", ...)` and
  `tag(compute(), ...)` return a failure.
- **The functions of `std::tag` can only be called directly.** Storing one in
  a variable (`const mark = tag`) or giving one to a model as a tool is a
  compile error.
- **TypeScript code does not see tags.** A value that passes through an
  imported TypeScript function comes back with no tags.

Tags are saved when a program pauses on an interrupt, and they are back on the
same variables when it resumes.

## Redaction

The built-in `redact` tag marks a value as redacted, and it gets replaced with `"[REDACTED]"`
in the [ logs](/guide/observability). Use it for API keys and other secrets:

```ts
import { redact } from "std::tag"

def callApi(apiKey: string) {
  redact(apiKey)
  return fetch("https://api.example.com", { headers: { key: apiKey } })
}
```

`redact(x)` does two things. It sets a `redact` tag on `x`, which follows
copies like any other tag, so your own code can check `getTags(copy).redact`.
It also adds the value to the list the logs hide. The logs go by that list,
so every equal value is hidden in the logs, whichever variable holds it.

`tag(x, "redact", true)` does the same two things as `redact(x)`.

Removing the tag does not show the value again. Once a value is on the list,
it stays hidden for the rest of the run.

Five limits to know:

- **Child processes.** When you pass a redacted value to a program you start with `run` or
  `runFile`, it stays redacted in that program's logs.
- **Whole-value only.** A secret is redacted only when it appears as a logged value
  on its own. A secret concatenated into a larger logged string (for example a
  URL query parameter) is *not* redacted.
- **Values, not keys.** Redaction rewrites values, not object keys. A secret
  used as a key (e.g. `{ "sk-...": {...} }`) still appears in the log verbatim.
- **State logs only.** Redaction governs what Agency's logging feature records. It does
  not affect `print()` or other functions.
- **Not a secrecy guarantee.** Redaction is best-effort. Treat it as a way to keep secrets out of routine telemetry,
  not as a guarantee a secret can never be observed.
