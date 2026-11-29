---
name: "coordinator"
description: "The coordinator brain of the Agency agent: one model that answers"
---

# coordinator

a turn itself or hands it to the code, research, oracle, explorer,
  review, writing, and rewrite subagents. An optional router model sends a
  plain message straight to the coder or the researcher. See
  docs/dev/agents/agent-brains.md.

## Functions

### coordinatorPrompt

```ts
coordinatorPrompt(): Result<string>
```

Return the coordinator's own prompt, coordinator.md, or a failure that
  names the file when it can't be read.

**Returns:** `Result<string>`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator.agency#L53))

### coordinatorTools

```ts
coordinatorTools(settings: AgentSettings, turnStart: any): any[]
```

Return the coordinator's own tools. The subagents get `settings` bound,
  so the model does not see it, and `elapsedTime` counts from `turnStart`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](settings.md#agentsettings) |  | The call's settings |
| turnStart | `any` |  | When the turn started |

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator.agency#L61))

### coordinatorOptions

```ts
coordinatorOptions(
  turnStart: any,
  settings: AgentSettings,
  extraTools: any[],
): any
```

Return the `llm` options of the coordinator's own call: the reasoning
  model, its tools, `learn` when it is on, `extraTools`, and the tools
  learned in this run. `learn` gets this function with `turnStart` bound,
  so the call it makes after learning keeps the same clock.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| turnStart | `any` |  | When the turn started |
| settings | [AgentSettings](settings.md#agentsettings) |  | The call's settings |
| extraTools | `any[]` |  | Tools added to the coordinator's own |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator.agency#L140))

### coordinatorBrain

```ts
coordinatorBrain(
  prompt: string | (string | Attachment)[],
  settings: AgentSettings,
  extraTools: any[],
): Result<string>
```

Answer one message as the coordinator: route it, or answer it with one
  tool loop over the subagents, the file tools, and `extraTools`. Runs on
  the caller's thread.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| prompt | `string \| (string \| Attachment)[]` |  | The message, alone or followed by its attachments |
| settings | [AgentSettings](settings.md#agentsettings) |  | The call's settings |
| extraTools | `any[]` |  | Tools added to the coordinator's own |

**Returns:** `Result<string>`

**Throws:** `std::guard`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator.agency#L163))
