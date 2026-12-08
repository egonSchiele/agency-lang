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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L66))

### OfferedTool

One tool another agent offers, as `connect` lists it.

```ts
/** One tool another agent offers, as `connect` lists it. */
export type OfferedTool = {
  name: string;
  description: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L108))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L118))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L167))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L79))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L87))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L99))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L126))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L170))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L180))
