---
name: "review"
description: "The code reviewers of the Agency agent's coordinator brain. The"
---

# review

reviews live in `std::agents/review` and `std::agents/agency/review`.
  What is left here is the agent-shaped part: pulling code snippets out of
  a chat message, reading a file to review, and choosing the reviewer.

## Functions

### reviewAgent

```ts
reviewAgent(
  settings: AgentSettings,
  userMsg: string,
  agencyTask: boolean = false,
): string
```

Review code and report what is wrong with it: errors, risks, and things
  worth changing.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  |  |
| userMsg | `string` |  | the code to review, or a message describing what to review. |
| agencyTask | `boolean` | false | true when the code is Agency code, which routes to the reviewer that parses and typechecks it. Leave it false for every other language, where that reviewer has nothing useful to say. |

**Returns:** `string`

**Throws:** `std::guard`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/review.agency#L27))

### review

```ts
review(settings: AgentSettings, userMsg: string): Result<Feedback[]>
```

Review the Agency code snippets in a message, on a thread of their own.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  | The call's settings |
| userMsg | `string` |  | The message that holds the code |

**Returns:** `Result<Feedback[]>`

**Throws:** `std::guard`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/review.agency#L76))

### reviewAgencyFile

```ts
reviewAgencyFile(
  settings: AgentSettings,
  file: string,
  task: string = "",
): Result<string>
```

Have a separate reviewer check an Agency file: parse and type errors, then its own judgment. It does not see this conversation.

For an agent whose code is on disk: `reviewAgent` needs it pasted in a
message. The reviewer works on a thread of its own, and the file's local
imports are looked up in its folder.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  |  |
| file | `string` |  | Path to the .agency file |
| task | `string` | "" | What the code should do, so the reviewer can check it does |

**Returns:** `Result<string>`

**Throws:** `std::read`, `std::guard`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/review.agency#L101))
