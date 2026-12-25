---
name: "talktest"
description: "A trial brain: the minimal brain plus two tools that ask other agents running on this machine."
---

# talktest

A brain of the Agency agent for work that needs something from another
  program. It is the minimal brain with two tools from `std::connect`:
  `listAgents`, which names the programs on this machine that are in the
  list of agents, and `askAgent`, which sends one of them a message and
  returns its reply.

  An `agency agent` session started with `--listen` is in that list. A new
  agent in that session's folder answers. It can read the folder and
  cannot change it. The session's own conversation is not part of it, and
  the person using that session sees nothing.

## Functions

### talktestBrain

```ts
talktestBrain(
  prompt: string | (string | Attachment)[],
  settings: AgentSettings,
  extraTools: any[],
): Result<string>
```

Answer one message with the minimal brain's tool loop, plus two tools
  that ask other agents running on this machine.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| prompt | `string \| (string \| Attachment)[]` |  | The message, alone or followed by its attachments |
| settings | [AgentSettings](settings.md#agentsettings) |  | The call's settings |
| extraTools | `any[]` |  | Tools added to the brain's own |

**Returns:** `Result<string>`

**Throws:** `std::agents::askAgent`, `std::connect`, `std::connectWithCallerTools`, `std::connectWithScopes`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/talktest.agency#L20))
