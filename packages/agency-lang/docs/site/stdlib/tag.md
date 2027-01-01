---
name: "tag"
description: "Tag values and redact them in state logs."
---

# tag

```ts
import { redact } from "std::tag"

def callApi(apiKey: string) {
  redact(apiKey)
  return fetch("https://api.example.com", headers: { key: apiKey })
}
```

`redact` replaces a value with `[REDACTED]` in state logs, wherever that value
appears. Pass a label to choose a different marker.

A tag belongs to a variable, a record field, or a list item, not to the value
stored there. Two variables holding equal strings have separate tags. A copy
takes the tags with it: an assignment, a record or list literal, an argument,
a returned variable. A computed value, such as an interpolated string, has
no tags. List methods such as `sort` and `reverse` move values and leave
the tags in place.

A parameter and a loop variable are variables of their own. A helper that
calls `tag(value, ...)` tags its own parameter, and the caller's variable is
unchanged. Return the value from the helper to hand the tag back.

Tags survive forks and checkpoint resume. Tags do not appear in ordinary JSON
output. See the Tags and Redaction guide for the full rules.

## Functions

### tag

```ts
tag(value: any, key: string, val: any = true): any
```

Attach a tag to the variable, field, or list item passed as `value`,
  and return its current tags. Copies made afterwards carry the tag.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |
| key | `string` |  |
| val | `any` | true |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L33))

### setTags

```ts
setTags(value: any, tags: any): any
```

Attach the entries of a tag object to the variable, field, or list item
  passed as `value`, and return its current tags.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |
| tags | `any` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L41))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L50))

### redact

```ts
redact(value: any, label: string = ""): any
```

Hide a value in state logs and return its current tags. Every equal value
  is hidden in the logs. The variable also gets a `redact` tag.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `any` |  |  |
| label | `string` | "" | Replacement text, or "" for "[REDACTED]". |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L58))

### removeTag

```ts
removeTag(value: any, key: string): any
```

Remove a single tag from a variable. Returns its remaining tags.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |
| key | `string` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L69))

### removeAllTags

```ts
removeAllTags(value: any): any
```

Remove all tags from a variable. Returns an empty object.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| value | `any` |  |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/tag.agency#L74))
