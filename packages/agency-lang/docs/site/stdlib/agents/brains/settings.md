---
name: "settings"
description: "The settings the Agency agent's brains and subagent wrappers"
---

# settings

share. `agencyAgent` in `std::agents/agency` builds the record from its
  parameters.

## Types

### AgentSettings

What a brain and its subagent wrappers need to know about one call. An
  empty model or provider means the ambient one, which `setModel` or
  `setLlmOptions` chose.

```ts
/** What a brain and its subagent wrappers need to know about one call. An
  empty model or provider means the ambient one, which `setModel` or
  `setLlmOptions` chose. */
export type AgentSettings = {
  // Extra text for every model the call runs, such as the user's own
  // instructions. "" for none.
  context: string;
  // The chat model. Every brain and subagent runs on it.
  model: string;
  provider: string;
  // The small model that sends a plain message straight to the coder or
  // the researcher. "" means no routing.
  routerModel: string;
  routerProvider: string;
  // The decision model that may refuse a broad shell line too complex to
  // review (commandJudge in std::safeBash). "" means no judge.
  judgeModel: string;
  judgeProvider: string;
  // The model `generateImageFile` makes images with. "" means
  // generateImage's default.
  imageModel: string;
  imageProvider: string;
  // Tools added to the coder's and the Agency coder's own.
  coderTools: any[];
  // A prompt that takes the place of the brain's own. Missing or "" means
  // the brain's own (`brainPrompt` in std::agents/agency returns it). A
  // trial brain's primer is not its prompt, and stays.
  systemPrompt?: string;
  // Whether the main agent gets `learn`, which learns new tools as it works
  // (std::agents/lib/learnTool). Missing means off.
  learn?: boolean;
  // The file limits every file and shell tool the call hands out is bound
  // with (see "File limits" in docs/dev/stdlib/safe-bash.md). Missing means
  // none.
  fileLimits?: FileLimits
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/settings.agency#L11))

### ModelChoice

A model and its provider, as the stdlib agents take them.

```ts
/** A model and its provider, as the stdlib agents take them. */
export type ModelChoice = {
  model: string;
  provider: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/settings.agency#L70))

## Functions

### fileLimitsOf

```ts
fileLimitsOf(settings: AgentSettings): FileLimits
```

Return the call's file limits, or no limits when it sets none.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](#agentsettings) |  | The call's settings |

**Returns:** [FileLimits](../../index.md#filelimits)

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/settings.agency#L45))

### promptFor

```ts
promptFor(settings: AgentSettings, own: string): string
```

Return the prompt a brain puts on the thread: the call's `systemPrompt`
  when it is set, else the brain's own.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](#agentsettings) |  | The call's settings |
| own | `string` |  | The brain's own prompt |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/settings.agency#L54))

### commandJudgeFor

```ts
commandJudgeFor(model: string, provider: string): ModelChoice | null
```

Return the judge for broad shell lines, or null when no judge model is
  set, which keeps every broad line asking as before.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| model | `string` |  | The judge model, or "" for none |
| provider | `string` |  | The judge model's provider |

**Returns:** `ModelChoice | null`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/settings.agency#L76))

### commandJudgeOf

```ts
commandJudgeOf(settings: AgentSettings): ModelChoice | null
```

Return the call's judge for broad shell lines, or null when it has none.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](#agentsettings) |  | The call's settings |

**Returns:** `ModelChoice | null`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/settings.agency#L93))
