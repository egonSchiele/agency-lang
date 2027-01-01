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

Three limits to know:

- **List methods move values, not tags.** A tag on a list item stays at its
  position. After `items.reverse()`, `items.sort()`, or `items.map(...)`, the
  tags no longer match the values. Do not reorder a list whose items you have
  tagged.
- **A `static` variable cannot be tagged.** `tag` on one does nothing. Copy it
  into a `const` or `let` first.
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
Setting the tag yourself with `tag(x, "redact", true)` does not hide anything
in the logs, and removing the tag does not show the value again.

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
