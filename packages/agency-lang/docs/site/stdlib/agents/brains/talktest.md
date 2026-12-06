---
name: "talktest"
description: "A trial brain: the minimal brain plus two tools that ask other agents running on this machine."
---

# talktest

A brain of the Agency agent for work that needs something from another
  project. It is the minimal brain with two more tools: `listAgents`, which
  names the `agency agent` sessions on this machine that were started with
  `--listen`, and `askAgent`, which sends one of them a message and returns
  its reply.

  The reply comes from a new agent in that session's folder. It can read
  the folder and cannot change it. The session's own conversation is not
  part of it, and the person using that session sees nothing.

## Types

### OtherAgent

An agent another session offers: its name and the folder it works in.

```ts
/** An agent another session offers: its name and the folder it works in. */
export type OtherAgent = {
  name: string;
  folder: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/talktest.agency#L27))

## Effects

### std::agents::askAgent

Raised before this agent asks another agent on this machine a
  question. It names the session the way the user knows it. An "always
  approve" pins the name and the folder, so it still holds after that
  session restarts on another port.

```ts
/** Raised before this agent asks another agent on this machine a
  question. It names the session the way the user knows it. An "always
  approve" pins the name and the folder, so it still holds after that
  session restarts on another port. */
@always(name, folder)
effect std::agents::askAgent {
  name: string;
  folder: string;
  message: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/talktest.agency#L58))

## Functions

### listAgents

```ts
listAgents(): OtherAgent[]
```

List the other agents running on this machine that can be asked a question, each with its name and the folder it works in. An empty list means none is running.

**Returns:** `OtherAgent[]`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/talktest.agency#L46))

### askAgent

```ts
askAgent(name: string, message: string): Result<string>
```

Send a message to another agent running on this machine, and return its reply. It answers from its own project folder, which it can read and cannot change. It sees none of this conversation, and it remembers what you asked it before.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| name | `string` |  | The agent's name, from listAgents |
| message | `string` |  | What to ask, with everything the other agent needs to know |

**Returns:** `Result<string>`

**Throws:** `std::agents::askAgent`, `std::connect`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/talktest.agency#L79))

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

**Throws:** `std::agents::askAgent`, `std::connect`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/talktest.agency#L119))
