---
name: "learnTool"
description: "The `learn` tool, for any brain: it learns functions from an"
---

# learnTool

Agency file or a stdlib module and carries on the turn with them. A brain
  offers it when `AgentSettings.learn` is on.

  A running `llm` call cannot gain a tool, so `learn` is a handoff: it
  learns, then makes its own call on the caller's thread with the longer
  tool list. To build that list it needs the brain's own `llm` options, so
  each brain binds its options builder as `optionsFor` when it offers the
  tool (`learnToolFor`). There is no table of brains here: each brain stays
  self-contained.

  Reading the stdlib folder raises the ordinary read effects. `learn`
  raises `std::run` to inspect the file, and each call of a learned tool
  raises `std::run` and then the function's own effects. Learned tools
  belong to the run (`std::agents/lib/learning`), and every brain offers
  them to its main agent.

## Functions

### learnPrimer

```ts
learnPrimer(): string
```

Return the lines that tell the model it can gain tools, where the
  stdlib's Agency files are, and where the list of the ones worth learning
  is. Built in a function: the lines hold the install path.

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/learnTool.agency#L27))

### addLearnPrimer

```ts
addLearnPrimer(settings: AgentSettings)
```

Put the primer on the next `llm` call when `learn` is on. It expires
  with that call, so turning `learn` off takes it away.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| settings | [AgentSettings](../brains/settings.md#agentsettings) |  |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/learnTool.agency#L42))

### learnToolFor

```ts
learnToolFor(optionsFor: any, settings: AgentSettings, extraTools: any[]): any[]
```

Return the `learn` tool when `settings.learn` is on, else nothing.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| optionsFor | `any` |  | The brain's options builder, called as `optionsFor(settings, extraTools)` |
| settings | [AgentSettings](../brains/settings.md#agentsettings) |  | The call's settings |
| extraTools | `any[]` |  | The caller's tools, passed back to `optionsFor` |

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/learnTool.agency#L48))
