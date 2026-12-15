---
name: "shared"
description: "Build agent prompts and LLM options, and restrict evals to bundled docs."
---

# shared

Use `withContext` to add optional material to a task and `llmOptions` to
apply model overrides consistently. `docsOnlyHandler` lets an eval worker
read packaged documentation while rejecting other interrupts.

## Types

### ReasoningEffort

```ts
export type ReasoningEffort = "low" | "medium" | "high"
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L66))

## Constants

### AGENT_SPILL_OVER

Tool-result length threshold used by agents that offer saved-output readers.
A longer result is saved in the run and replaced with a preview and a name
for reading it back. A lower `maxToolResultChars` also triggers saving.

```ts
/** Tool-result length threshold used by agents that offer saved-output readers.
A longer result is saved in the run and replaced with a preview and a name
for reading it back. A lower `maxToolResultChars` also triggers saving. */
export static const AGENT_SPILL_OVER = 100000
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L20))

## Functions

### docsOnlyHandler

```ts
docsOnlyHandler(intr)
```

Approve packaged-document reads and reject other interrupts.

Approves reads of the docs that ship in this package and rejects every
  other interrupt. Run a worker under it when it may look up syntax but
  must not write, run commands, or escape a budget trip. The stdlib eval
  entry nodes use it. An interrupt another agent raised is rejected too,
  whatever folder its data names: the path is one on that agent's machine.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| intr |  |  |

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L27))

### withContext

```ts
withContext(task: string, context: string): string
```

Append optional context to a task prompt, returning the task unchanged when context is empty.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| task | `string` |  |
| context | `string` |  |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L38))

### agentPath

```ts
agentPath(file: string): string
```

Resolve a path against the agent's working directory, leaving an absolute one as it is.

Where the file tools find a path a model gives, for a step that needs the
file's folder too.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| file | `string` |  |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L47))

### withoutNamed

```ts
withoutNamed(tools: any[], names: string[]): any[]
```

Return the tools whose name is not one of `names`.

For a list of tools from a caller. A call with two tools of one name is
refused, so an agent leaves out any whose name it has already.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| tools | `any[]` |  |
| names | `string[]` |  |

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L59))

### llmOptions

```ts
llmOptions(
  model: string,
  provider: string,
  tools: any[] = [],
  hostedTools: string[] = [],
  reasoningEffort: ReasoningEffort | null = null,
  thinking: boolean = false,
  validationRetries: number = 0,
  maxToolCallRounds: number = 0,
  spillToolResultsOver: number = 0,
): any
```

Build LLM options for an agent call, using the ambient model unless overridden.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| model | `string` |  | Model override, or "" for the ambient model. |
| provider | `string` |  | Provider for the override, or "" to keep the configured provider. Ignored when model is empty. |
| tools | `any[]` | [] |  |
| hostedTools | `string[]` | [] | Provider-hosted tool identifiers to enable. |
| reasoningEffort | `ReasoningEffort \| null` | null | Requested reasoning level, or null to leave it unset. |
| thinking | `boolean` | false |  |
| validationRetries | `number` | 0 | Retries after structured-output validation fails, or zero to leave the option unset. |
| maxToolCallRounds | `number` | 0 | Maximum tool rounds, or zero for the configured default. |
| spillToolResultsOver | `number` | 0 | Save results above this threshold and give the model their path, or zero to leave spilling unset. The tools need something that reads a path: `read`, a shell tool built on `safeBash`, or `readSpill`. |

**Returns:** `any`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/lib/shared.agency#L68))
