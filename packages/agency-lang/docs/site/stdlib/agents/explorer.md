---
name: "explorer"
description: "Survey a codebase or documentation and return an organized answer."
---

# explorer

Use `explorerAgent` for documentation summaries, module tours, and explanations
that span many files. Its built-in tools read files and sources. Use
`oracleAgent` for a focused design judgment.

When called as an LLM tool, the explorer continues the caller's conversation.
From code, wrap the call in `thread { ... }` when you want an isolated survey.

The model reports progress in a sentence beside each tool call, and
nothing prints it by default. `std::agents/lib/toolkits` shows the
callback that does.

## Functions

### buildTools

```ts
buildTools(fileLimits: FileLimits | null = null): any[]
```

Return the explorer's file, source, and web lookup tools.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| fileLimits | `FileLimits \| null` | null | File limits bound on the read tool, or null for none |

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/explorer.agency#L120))

### explorerAgent

```ts
@guarded(cost: maxCost, time: maxTime)
explorerAgent(
  question: string,
  context: string = "",
  maxCost: number = $20.00,
  maxTime: number = 15m,
  model: string = "",
  provider: string = "",
  extraTools: any[] = [],
  fileLimits: FileLimits | null = null,
): Result<string>
```

Survey a codebase or documentation and return an organized answer with sources.
  It never changes anything. It continues your conversation, and every file it
  reads stays in your history, so say how much ground to cover and scope the
  question tightly.

Called from code, this runs on the caller's thread like any function:
  the reads and the answer stay there, and the system prompt is removed
  when the agent finishes. Wrap the call in `thread { ... }` for an
  isolated survey.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| question | `string` |  | The question and the scope to cover. |
| context | `string` | "" |  |
| maxCost | `number` | $20.00 | Cost budget in USD. |
| maxTime | `number` | 15m | Time budget in milliseconds. |
| model | `string` | "" | Model override, or "" for the ambient model. |
| provider | `string` | "" | Provider for the model override, ignored when model is empty. |
| extraTools | `any[]` | [] | Tools to add to the built-in lookup tools. |
| fileLimits | `FileLimits \| null` | null | File limits bound on the read tool, or null for none. |

**Returns:** `Result<string>`

**Throws:** `std::guard`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/explorer.agency#L164))
