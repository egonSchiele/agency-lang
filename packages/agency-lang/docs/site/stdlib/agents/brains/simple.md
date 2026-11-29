---
name: "simple"
description: "The simplest brain of the Agency agent: one LLM call with no"
---

# simple

tools of its own, on the caller's conversation thread.

## Constants

### SIMPLE_PROMPT

```ts
export static const SIMPLE_PROMPT = "You are a helpful assistant. Answer directly and concisely."
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/simple.agency#L11))

## Functions

### simpleBrain

```ts
simpleBrain(
  prompt: string | (string | Attachment)[],
  settings: AgentSettings,
  extraTools: any[],
): Result<string>
```

Answer one message with one LLM call. The call offers `extraTools` and
  nothing else.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| prompt | `string \| (string \| Attachment)[]` |  | The message, alone or followed by its attachments |
| settings | [AgentSettings](settings.md#agentsettings) |  | The call's settings |
| extraTools | `any[]` |  | The tools the call offers |

**Returns:** `Result<string>`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/simple.agency#L13))

### simpleOptions

```ts
simpleOptions(settings: AgentSettings, extraTools: any[]): any
```

Return the `llm` options of the simple brain: the main model, `learn`
  when it is on, `extraTools`, and the tools learned in this run.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](settings.md#agentsettings) |  | The call's settings |
| extraTools | `any[]` |  | The caller's tools |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/simple.agency#L35))
