---
name: "connect"
description: "Offer tools to other agents, and connect to an agent that offers them."
---

# connect

An agent offers tools with a `public node tools`. The node receives the
  caller and returns the functions that caller may use, so one agent can
  offer different tools to different callers.

  ```agency
  import { Caller } from "std::connect"

  def greet(name: string): string {
    return "Hello, " + name
  }

  public node tools(caller: Caller) {
    if (caller.verified && caller.name == "perry") {
      return [greet]
    }
    return []
  }
  ```

  Serve the program with `agency listen bmo.agency`. Nothing else in
  the program can be reached, and a node named `tools` with no `public` in
  front is an ordinary node.

  A caller's `name` is only what the caller said. `verified` is true when
  the caller also sent the key the serving side has for that name, so check
  `verified` before trusting `name`.

  `sameUser` is true when the caller sent the key from the program's entry
  in `~/.agency/agents/`, which `listen` writes. Only a program that can
  read that folder has the key, so the caller runs as the same user on the
  same machine. Its `name` is still only what it said, and `verified` stays
  false.

  Another program connects with `connect` and sees what it is offered:

  ```agency
  import { connect } from "std::connect"

  node main() {
    const bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry")?
    for (offer in bmo.offered) {
      print(offer.name + ": " + offer.description)
    }
  }
  ```

  Connecting adds nothing to a model's context. What another agent sends
  back is text that agent wrote, so treat it as you would a web page.

  ## Agents on this machine

  A program that calls `listen` from `agency-lang/serve`, or is served with
  `agency listen`, is in the list in `~/.agency/agents/`. Another program
  on the same machine finds it there by name, with no address or key to
  type:

  ```agency
  import { chat, connectByName, listAgents } from "std::connect"

  node main() {
    for (agent in listAgents()) {
      print(agent.name + ": " + agent.description)
    }
    const bmo = connectByName("bmo", callerName: "perry")?
    return chat(bmo, "How many workouts did I do this week?")
  }
  ```

  `askAgent` does both steps, keeps the connection, and asks you first. It
  is the tool to give a model, with `talkRules` as its instructions.

## Types

### Caller

The agent on the other end of a connection, as the offering side sees it.

```ts
/** The agent on the other end of a connection, as the offering side sees it. */
export type Caller = {
  name: string;
  verified: boolean;
  sameUser: boolean;
  address: string;
  callback?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L89))

### OfferedTool

One tool another agent offers, as `connect` lists it.

```ts
/** One tool another agent offers, as `connect` lists it. */
export type OfferedTool = {
  name: string;
  description: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L131))

### Connection

A connection to another agent. Plain data: it can be saved, returned,
  and passed around. The secret that lets this program use the connection
  is kept by the runtime and is not in this value.

```ts
/**
  A connection to another agent. Plain data: it can be saved, returned,
  and passed around. The secret that lets this program use the connection
  is kept by the runtime and is not in this value.
*/
export type Connection = {
  address: string;
  id: string;
  offered: OfferedTool[];
  chat: boolean
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L141))

### ConnectionStatus

What the other agent says about a connection.
  - `accepted`: it still takes your calls.
  - `refused`: it no longer does. Connect again.
  - `unreachable`: it did not answer. Connecting again would not help.

```ts
/**
  What the other agent says about a connection.
  - `accepted`: it still takes your calls.
  - `refused`: it no longer does. Connect again.
  - `unreachable`: it did not answer. Connecting again would not help.
*/
export type ConnectionStatus = "accepted" | "refused" | "unreachable"
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L190))

### OtherAgent

An agent running on this machine that you can ask, as `listAgents`
  returns it.

```ts
/** An agent running on this machine that you can ask, as `listAgents`
  returns it. */
export type OtherAgent = {
  name: string;
  description: string;
  folder: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L292))

## Effects

### std::connect

Raised before this program connects to another agent.

```ts
/** Raised before this program connects to another agent. */
@always(address)
effect std::connect {
  address: string;
  name: string;
  callback?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L102))

### std::agentCall

Raised before each call to a tool that another agent offers.

```ts
/** Raised before each call to a tool that another agent offers. */
@always(address, tool)
effect std::agentCall {
  address: string;
  tool: string;
  args: Record<string, any>
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L110))

### std::incomingConnection

Checked against the serving policy when another agent asks to connect.
  It is never raised, so a handler cannot answer it. A rule in the policy
  file given to `agency listen` approves or rejects it by the
  caller's name, address, `verified` flag, or `sameUser` flag.

```ts
/**
  Checked against the serving policy when another agent asks to connect.
  It is never raised, so a handler cannot answer it. A rule in the policy
  file given to `agency listen` approves or rejects it by the
  caller's name, address, `verified` flag, or `sameUser` flag.
*/
effect std::incomingConnection {
  name: string;
  verified: boolean;
  sameUser: boolean;
  address: string;
  callback?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L122))

### std::agents::askAgent

Raised before this agent asks another agent on this machine a
  question. It names the agent the way the user knows it. An "always
  approve" pins the name and the folder, so it still holds after that
  agent restarts on another port.

```ts
/** Raised before this agent asks another agent on this machine a
  question. It names the agent the way the user knows it. An "always
  approve" pins the name and the folder, so it still holds after that
  agent restarts on another port. */
@always(name, folder)
effect std::agents::askAgent {
  name: string;
  folder: string;
  message: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L313))

## Constants

### talkRules

What to tell a model that has `listAgents` and `askAgent`.

```ts
/** What to tell a model that has `listAgents` and `askAgent`. */
export static const talkRules = """
Other agents may be running on this machine. listAgents names them and says what each is for. askAgent sends one a message and returns its reply. Use them when the user names another agent, or asks about something another agent's description covers.
"""
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L320))

## Functions

### connect

```ts
connect(
  address | url: string,
  name: string = "",
  key: string = "",
  callback: string = "",
): Result<Connection> raises <std::connect>
```

Connect to another Agency agent at a web address. Returns the connection and the names and descriptions of the tools that agent offers you. Fails when the address cannot be reached, is not an Agency agent, or the agent declines.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| address (also `url`) | `string` |  | The agent's address, such as http://bmo.local:8700. |
| name | `string` | "" | What to call yourself to the other agent. |
| key | `string` | "" | The key the other agent holds for your name, if it gave you one. It proves the name. |
| callback | `string` | "" | An address where you are open for connections yourself, if the other agent may connect back. |

**Returns:** `Result<Connection>`

**Throws:** `std::connect`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L149))

### checkConnection

```ts
checkConnection(connection: Connection): ConnectionStatus
```

Ask the other agent whether it still accepts a connection. Use it after a call fails, to tell a connection that stopped working from a tool that failed. Returns "accepted" when the agent still takes your calls. Returns "refused" when it no longer knows the connection, or its key or its rules changed since you connected: connect again. Returns "unreachable" when the agent did not answer, in which case connecting again would not help.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| connection | [Connection](#connection) |  | The connection connect returned. |

**Returns:** [ConnectionStatus](#connectionstatus)

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L193))

### tool

```ts
tool(connection: Connection, name: string): Result
```

Get one tool from an agent you are connected to. Returns a function you can call or give to a model. Fails when the agent does not offer a tool by that name. When the connection's chat field is true, the name "chat" gets the agent's chat, which takes a message.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| connection | [Connection](#connection) |  | The connection connect returned. |
| name | `string` |  | The tool's name, as listed in the connection's offered tools. |

**Returns:** `Result`

**Throws:** `std::agentCall`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L203))

### chat

```ts
chat(
  connection: Connection,
  message: string,
): Result<string> raises <std::agentCall>
```

Send a message to the chat of an agent you are connected to, and return its reply. It remembers the earlier messages on this connection. Fails when the agent does not offer chat.

The same as `tool(connection, "chat")` and a call of that tool with
  the message, in one step.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| connection | [Connection](#connection) |  | The connection connect or connectByName returned. |
| message | `string` |  | The message to send. |

**Returns:** `Result<string>`

**Throws:** `std::agentCall`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L241))

### connectByName

```ts
connectByName(
  agent: string,
  callerName: string = "",
): Result<Connection> raises <std::connect>
```

Connect to another agent running on this machine, by its name from listAgents. Fails, and asks nothing, when no agent by that name is running.

Connect to an agent in the list on this machine, by the agent's name.
  It reads the address and the key from `~/.agency/agents/<agent>.json`.
  The agent sees you as `sameUser: true` under the name you give.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| agent | `string` |  | The agent's name, such as bmo. |
| callerName | `string` | "" | What to call yourself to the other agent. |

**Returns:** `Result<Connection>`

**Throws:** `std::connect`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L276))

### listAgents

```ts
listAgents(): OtherAgent[]
```

List the other agents running on this machine that you can ask, each with its name and what it is for. An empty list means none is running.

The list a model reads to choose which agent to ask. It never holds a
  key. It leaves out the program that calls it.

**Returns:** `OtherAgent[]`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L301))

### askAgent

```ts
askAgent(
  agent: string,
  message: string,
  callerName: string = "agency-agent",
): Result<string>
```

Send a message to another agent running on this machine and return its reply. It sees none of this conversation, so put everything it needs in the message. It remembers what you asked it earlier in this conversation.

The tool to give a model. `callerName` is your program's own name, as
  the other agent sees it. Bind it when you offer the tool, so the model
  never sets it:

  ```agency
  const tools = [listAgents, askAgent.partial(callerName: "perry")]
  ```

  It asks the user first with `std::agents::askAgent`, which names the
  agent and its folder. Once you approve, it reads the list again, and
  goes on only if the same process still has that name in the same folder.
  So a question that waited a long time is never sent to a port the agent
  left. It keeps one connection per agent and caller name for the rest of
  the run, so the other agent remembers earlier questions.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| agent | `string` |  | The agent's name, from listAgents |
| message | `string` |  | What to ask, with everything the other agent needs to know |
| callerName | `string` | "agency-agent" |  |

**Returns:** `Result<string>`

**Throws:** `std::agents::askAgent`, `std::connect`, `std::agentCall`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L373))
