---
name: "tag"
description: "Tag values and redact them in state logs."
---

# tag

```ts
import { redact, tag, getTags } from "std::tag"

def callApi(apiKey: string) {
  const key: string = redact(apiKey)
  return fetch("https://api.example.com", headers: { key: key })
}

node main() {
  const city: string = tag("Rome", "kind", "capital")
  print(getTags(city))     // { kind: "capital" }
}
```

A tag belongs to a variable, a record field, or a list item, not to the value
stored there. Two variables holding equal strings have separate tags.

Every function here that changes tags returns its first argument with the
new tags. Assign the result to keep them:

```ts
let city = "Rome"
city = tag(city, "kind", "capital")     // `city` now has the tag
tag(city, "visited", true)              // the result is dropped: nothing changes
```

A copy takes the tags with it: an assignment, a record or list literal, an
argument, a returned variable. A computed value, such as an interpolated
string, has no tags. List methods such as `sort` and `reverse` move values
and leave the tags in place.

These functions take and return `any`, so write the type of the variable you
assign to, as `const city: string = tag(...)` does above.

`redact` also replaces the value with `[REDACTED]` in state logs, wherever
that value appears, whether or not you keep the result. Pass a label to choose
a different marker.

Tags survive forks and checkpoint resume. Tags do not appear in ordinary JSON
output. See the Tags and Redaction guide for the full rules.

## Functions

### tag

```ts
tag(value: any, key: string, val: any = true): any
```

Return `value` with a tag attached. Assign the result to a variable to keep
  the tag: `city = tag(city, "kind", "capital")`. Copies of that variable
  carry the tag.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |
| key | `string` |  |
| val | `any` | true |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L48))

### setTags

```ts
setTags(value: any, tags: any): any
```

Return `value` with the entries of a tag object attached. Assign the result
  to a variable to keep the tags.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |
| tags | `any` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L58))

### getTags

```ts
getTags(value: any): any
```

Return the tags of the variable, field, or list item passed as `value`,
  or an empty object if it has none.

The returned object is a shallow copy; nested tag values remain shared.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L68))

### redact

```ts
redact(value: any, label: string = ""): any
```

Hide a value in state logs, and return it with a `redact` tag. Every equal
  value is hidden in the logs, whether or not the result is kept.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `any` |  |  |
| label | `string` | "" | Replacement text, or "" for "[REDACTED]". |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L76))

### removeTag

```ts
removeTag(value: any, key: string): any
```

Return `value` without one tag. Assign the result to keep the change.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |
| key | `string` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L88))

### removeAllTags

```ts
removeAllTags(value: any): any
```

Return `value` with no tags. Assign the result to keep the change.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L94))
