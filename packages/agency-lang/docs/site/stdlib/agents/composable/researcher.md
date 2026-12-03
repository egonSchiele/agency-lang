---
name: "researcher"
description: "Research a topic in an isolated conversation with source tools."
---

# researcher

This composable researcher returns the model's answer directly. Use
`std::agents/researcher` when you need configurable budgets, model overrides,
and the shared-conversation handoff behavior.

## Functions

### buildTools

```ts
buildTools(fileLimits: FileLimits | null = null): any[]
```

Return source lookup tools for the composable researcher.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| fileLimits | `FileLimits \| null` | null | File limits bound on the read tool, or null for none |

**Returns:** `any[]`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/composable/researcher.agency#L18))

### researcherAgent

```ts
researcherAgent(topic: string, fileLimits: FileLimits | null = null): string
```

Research a topic with source tools and return a cited answer.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| topic | `string` |  | What to research |
| fileLimits | `FileLimits \| null` | null | File limits bound on the read tool, or null for none |

**Returns:** `string`

**Throws:** `std::read`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/composable/researcher.agency#L48))
