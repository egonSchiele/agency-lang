---
name: Tags and Redaction
description: Attach arbitrary tags to values with std::tag, and use the built-in redact tag to keep secrets like API keys out of state logs.
---

# Tags and Redaction

## Adding tags

The `std::tag` module lets you attach arbitrary tags to values and read them
back anywhere in your program.

Every function that changes tags returns its first argument with the new
tags. Assign the result to keep them:

```ts
import { tag, setTags, getTags, removeTag, removeAllTags } from "std::tag"

// attach a key/value tag
let upload: string = tag("report.pdf", "source", "user-upload")

// value defaults to true
upload = tag(upload, "reviewed")

// attach several at once
upload = setTags(upload, { team: "growth", tier: 2 })

// Now read them back
const tags = getTags(upload)
// { source: "user-upload", reviewed: true, team: "growth", tier: 2 }

// removing tags
upload = removeTag(upload, "reviewed")
upload = removeAllTags(upload)
```

These functions take and return `any`, so write the type of the variable you
assign to, as `let upload: string` does above.

### A call whose result you drop changes nothing

`tag` does not change the variable you pass it. It returns the value with the
tag, and the tag is on whatever you assign that to:

```ts
let city = "Rome"
tag(city, "kind", "capital")          // the result is dropped
getTags(city)                         // {}

city = tag(city, "kind", "capital")   // assigned
getTags(city)                         // { kind: "capital" }
```

Nothing warns you about the first form. If a tag seems to be missing, check
that the result of the call was assigned.

## Tags follow variables

A tag belongs to a variable, a record field, or a list item. It does not
belong to the value stored there. Two variables that hold equal strings have
separate tags:

```ts
const first: string = tag("Paris", "source", "guide")
const second = "Paris"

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
const typed = first as string            // an unchecked cast
const [head] = items                     // destructuring
for (item in items) { }                  // the loop variable
send(first)                              // the parameter inside send
const result = identity(first)           // a value a function returns unchanged
const key = readKey() catch first        // the fallback of a catch
const outcome = try readKey()            // outcome.value has the tags readKey returned
```

A value your program computes is a new value, and it has no tags:

```ts
const greeting = "Hello, ${first}"   // no tags
const longer = first + "!"           // no tags
const upper = first.toUpperCase()    // no tags
```

### Tagging from a helper, and tagging a list item

A function can tag a value and return it. The caller assigns the result:

```ts
def marked(value: string): string {
  return tag(value, "marked", true)
}

const city = marked("Rome")
getTags(city)                     // { marked: true }
```

To tag a list item or a record field, assign the result back to it:

```ts
items[0] = tag(items[0], "seen", true)
record.owner = tag(record.owner, "checked")
```

A `for` loop's variable cannot be assigned to, so tag the item by its index.

### Limits

- **List methods move values, not tags.** A tag on a list item stays at its
  position. After `items.reverse()`, the tag that was on the first item is on
  whatever value is first now. The same goes for `sort`, `map`, `filter` and
  the rest. Do not reorder a list whose items you have tagged.
- **A `static` variable has no tags.** Copy it into a `const` or `let` and
  tag that.
- **A call you do not wait for returns no tags.** The value of `async f()`
  has none.
- **A record passed to a checked parameter loses the tags of its fields.**
  `def send(headers: Headers!)` validates `headers` and may build a new
  record, and the new record's fields have no tags.
- **A tool call made by a model carries no tags.** The arguments come from
  the model's reply.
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

`redact(x)` does two things. It adds the value to the list the logs hide. The
logs go by that list, so every equal value is hidden in the logs, whichever
variable holds it. This happens whether or not you keep the result, which is
why `redact(apiKey)` works as a statement above.

It also returns the value with a `redact` tag, which follows copies like any
other tag. Assign the result when your own code wants to check
`getTags(copy).redact`:

```ts
const key: string = redact(apiKey)
getTags(key)       // { redact: true }
```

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
