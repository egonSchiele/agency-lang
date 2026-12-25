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

  `connection` is the id of the connection the request came on, such as
  `conn-4f1c2a9b03de`. It is the same on every request of one connection
  and differs between two connections from one caller. Each request is a
  run of its own, so a program that keeps something for one conversation
  keeps it outside the run, under this id.

  Give the id to a tool with `.partial`, never as a parameter the caller
  fills in. A caller cannot set a bound argument, and one that could
  name an id could change another conversation's data:

  ```agency
  public node tools(caller: Caller) {
    return [setModel.partial(connection: caller.connection)]
  }
  ```

````ts
/** The agent on the other end of a connection, as the offering side sees it.

  `connection` is the id of the connection the request came on, such as
  `conn-4f1c2a9b03de`. It is the same on every request of one connection
  and differs between two connections from one caller. Each request is a
  run of its own, so a program that keeps something for one conversation
  keeps it outside the run, under this id.

  Give the id to a tool with `.partial`, never as a parameter the caller
  fills in. A caller cannot set a bound argument, and one that could
  name an id could change another conversation's data:

  ```agency
  public node tools(caller: Caller) {
    return [setModel.partial(connection: caller.connection)]
  }
  ``` */
export type Caller = {
  name: string;
  verified: boolean;
  sameUser: boolean;
  address: string;
  callback?: string;
  connection: string;
  tools: CallerTool[]
}
````

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L120))

### CallerTool

One caller tool, as the caller described it: a function the caller
  lends this agent for the length of a call. `inputSchema` is the JSON
  Schema of its arguments. `returns` is the JSON Schema of what it
  returns, or null when the caller did not say.

  The caller wrote every field, the description included. Read them as
  you read any text from another agent. Get something you can call with
  `callerTool`.

```ts
/** One caller tool, as the caller described it: a function the caller
  lends this agent for the length of a call. `inputSchema` is the JSON
  Schema of its arguments. `returns` is the JSON Schema of what it
  returns, or null when the caller did not say.

  The caller wrote every field, the description included. Read them as
  you read any text from another agent. Get something you can call with
  `callerTool`. */
export type CallerTool = {
  name: string;
  description: string;
  inputSchema: any;
  params: any[];
  destructive: boolean;
  idempotent: boolean;
  returns: any
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L138))

### OfferedTool

One tool another agent offers, as `connect` lists it.

```ts
/** One tool another agent offers, as `connect` lists it. */
export type OfferedTool = {
  name: string;
  description: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L247))

### AvatarInfo

What an agent's picture is: its type, `image/png` or `image/jpeg`, its
  size in bytes, and the SHA-256 of its bytes in hex. `getAvatar` fetches
  the picture itself. A program that keeps a copy with the same hash has
  no need to fetch it again.

```ts
/** What an agent's picture is: its type, `image/png` or `image/jpeg`, its
  size in bytes, and the SHA-256 of its bytes in hex. `getAvatar` fetches
  the picture itself. A program that keeps a copy with the same hash has
  no need to fetch it again. */
export type AvatarInfo = {
  type: string;
  bytes: number;
  hash: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L256))

### AgentIdentity

Who the agent on the other end of a connection says it is. The name is
  only what the agent said, so show its address beside it.

```ts
/** Who the agent on the other end of a connection says it is. The name is
  only what the agent said, so show its address beside it. */
export type AgentIdentity = {
  name: string;
  description: string;
  avatar?: AvatarInfo
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L264))

### Connection

A connection to another agent. Plain data: it can be saved, returned,
  and passed around. The secret that lets this program use the connection
  is kept by the runtime and is not in this value.

  `agent` is who the other agent says it is. It is null for an agent that
  did not say, such as one served by an older Agency.

  `scopes` are the scopes the other agent granted, which can be fewer than
  `connect` asked for. `groups` are the labels `connect` was given.

```ts
/**
  A connection to another agent. Plain data: it can be saved, returned,
  and passed around. The secret that lets this program use the connection
  is kept by the runtime and is not in this value.

  `agent` is who the other agent says it is. It is null for an agent that
  did not say, such as one served by an older Agency.

  `scopes` are the scopes the other agent granted, which can be fewer than
  `connect` asked for. `groups` are the labels `connect` was given.
*/
export type Connection = {
  address: string;
  id: string;
  offered: OfferedTool[];
  chat: boolean;
  agent?: AgentIdentity;
  scopes: string[];
  groups: string[]
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L281))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L475))

### Avatar

An agent's picture: its type, `image/png` or `image/jpeg`, and its
  bytes as base64.

```ts
/** An agent's picture: its type, `image/png` or `image/jpeg`, and its
  bytes as base64. */
export type Avatar = {
  type: string;
  base64: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L489))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L750))

## Effects

### std::connect

Raised before this program connects to another agent, when it asks
  that agent for no scope and gives it no group. A connect that does
  either raises `std::connectWithScopes` in its place.

```ts
/** Raised before this program connects to another agent, when it asks
  that agent for no scope and gives it no group. A connect that does
  either raises `std::connectWithScopes` in its place. */
@always(address)
effect std::connect {
  address: string;
  name: string;
  callback?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L155))

### std::connectWithScopes

Raised in place of `std::connect` when the program asks the other agent
  for a scope, or gives it a group. `scopes` are the scopes it will ask
  for, and `groups` are this program's own labels for the agent.

  It is an effect of its own so that nothing which approves `std::connect`
  approves it: a rule saved for an address, an "always approve", or a
  handler. With `parent`, the other agent's interrupts come to this
  program, and a group is what a `from.group` rule in the policy matches.
  So an "always approve" here pins the scopes and the groups as well as
  the address, each list item by item and in order.

```ts
/**
  Raised in place of `std::connect` when the program asks the other agent
  for a scope, or gives it a group. `scopes` are the scopes it will ask
  for, and `groups` are this program's own labels for the agent.

  It is an effect of its own so that nothing which approves `std::connect`
  approves it: a rule saved for an address, an "always approve", or a
  handler. With `parent`, the other agent's interrupts come to this
  program, and a group is what a `from.group` rule in the policy matches.
  So an "always approve" here pins the scopes and the groups as well as
  the address, each list item by item and in order.
*/
@always(address, scopes, groups)
effect std::connectWithScopes {
  address: string;
  name: string;
  callback?: string;
  scopes: string[];
  groups: string[]
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L174))

### std::connectWithCallerTools

Raised in place of `std::connect` when the program lends the other
  agent caller tools. `callerTools` are the names of the functions it
  lends. The other agent can ask this program to run one, with arguments
  the other agent picks, while it answers a call this program made.

  It is an effect of its own for the reason `std::connectWithScopes` is:
  nothing that approves a plain connect to an address approves lending
  that agent functions. An "always approve" pins the address, the groups
  and the names, each list whole.

```ts
/**
  Raised in place of `std::connect` when the program lends the other
  agent caller tools. `callerTools` are the names of the functions it
  lends. The other agent can ask this program to run one, with arguments
  the other agent picks, while it answers a call this program made.

  It is an effect of its own for the reason `std::connectWithScopes` is:
  nothing that approves a plain connect to an address approves lending
  that agent functions. An "always approve" pins the address, the groups
  and the names, each list whole.
*/
@always(address, groups, callerTools)
effect std::connectWithCallerTools {
  address: string;
  name: string;
  callback?: string;
  groups: string[];
  callerTools: string[]
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L194))

### std::callerTool

Raised on the serving side when the program calls a caller tool. It is
  how the call reaches the caller: nobody on this side answers it, so the
  run pauses, and the caller is sent the tool's name and the arguments.
  The caller runs its function and sends back the result, which is the
  value the raise returns.

  A handler or a policy rule that approves it answers in the caller's
  place, and the call then fails, because the caller was never asked. A
  policy with a rule that approves every effect needs this rule too:

  ```json
  { "std::callerTool": [{ "action": "propagate" }] }
  ```

  A rejection is a rejection: the caller is not asked.

````ts
/**
  Raised on the serving side when the program calls a caller tool. It is
  how the call reaches the caller: nobody on this side answers it, so the
  run pauses, and the caller is sent the tool's name and the arguments.
  The caller runs its function and sends back the result, which is the
  value the raise returns.

  A handler or a policy rule that approves it answers in the caller's
  place, and the call then fails, because the caller was never asked. A
  policy with a rule that approves every effect needs this rule too:

  ```json
  { "std::callerTool": [{ "action": "propagate" }] }
  ```

  A rejection is a rejection: the caller is not asked.
*/
effect std::callerTool {
  tool: string;
  args: Record<string, any>
}
````

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L219))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L226))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L238))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L771))

## Constants

### talkRules

What to tell a model that has `listAgents` and `askAgent`.

```ts
/** What to tell a model that has `listAgents` and `askAgent`. */
export static const talkRules = """
Other agents may be running on this machine. listAgents names them and says what each is for. askAgent sends one a message and returns its reply. Use them when the user names another agent, or asks about something another agent's description covers.
"""
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L778))

## Functions

### connect

```ts
connect(
  address | url: string,
  name: string = "",
  key: string = "",
  callback: string = "",
  allowHttp: boolean = false,
  scopes: string[] = [],
  groups: string[] = [],
  callerTools: any[] = [],
): Result<Connection> raises <std::connect, std::connectWithScopes, std::connectWithCallerTools>
```

Connect to another Agency agent at a web address. Returns the connection and the names and descriptions of the tools that agent offers you. Fails when the address cannot be reached, is not an Agency agent, or the agent declines.

A key is not sent over `http://` to another machine, where anyone on
  the path could read it, unless `allowHttp` is true. Pass it when the
  network itself is private and encrypted, as a Tailscale network is. An
  address on this machine (`127.0.0.1`, `[::1]`, `localhost`) and a
  connection with no key need nothing.

  `scopes` asks the other agent for permissions on this connection. There
  is one, `parent`: with it, a call to the agent behaves as `run()` does.
  Your handlers answer the agent's interrupts, your callbacks fire for
  what it does, and its spend counts against your budget. The other
  agent's policy or its owner decides, and may take a while. A refusal
  does not fail `connect`: read `scopes` on the connection you get back.

  `groups` are your own labels for the agent, such as `["daytona"]`. They
  are never sent to it. A rule in your policy names a group with
  `from.group`, and the rule then applies to the interrupts of every
  agent you gave that label.

  A connect with a scope or a group raises `std::connectWithScopes` in
  place of `std::connect`, so nothing that approves a plain connect to
  an address approves one of these.

  `callerTools` are functions of yours that the other agent may ask you
  to run while it answers one of your calls:

  ```agency
  const pixelPool = connect(address, callerTools: [showWidget.partial(chatId: currentChat)])?
  ```

  The other agent is sent each function's name, description, parameters,
  and return type. It is never sent an argument you bound with
  `.partial(...)`, and it cannot set one. When it asks for a function,
  that function runs here, in your program: your handlers answer its
  interrupts, and its arguments are checked against its own types first.
  It runs in a thread of its own, so an `llm()` call inside it does not
  see your conversation.

  A connect that lends functions raises `std::connectWithCallerTools` in
  place of `std::connect`. It cannot also ask for a scope. An agent built
  before caller tools refuses them, and the connect fails.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| address (also `url`) | `string` |  | The agent's address, such as http://bmo.local:8700. |
| name | `string` | "" | What to call yourself to the other agent. |
| key | `string` | "" | The key the other agent holds for your name, if it gave you one. It proves the name. |
| callback | `string` | "" | An address where you are open for connections yourself, if the other agent may connect back. |
| allowHttp | `boolean` | false | Send the key to an http address on another machine. Only for a network that is itself private. |
| scopes | `string[]` | [] | Permissions to ask the other agent for. The only one is parent. |
| groups | `string[]` | [] | Your own labels for the agent, for your policy's rules. |
| callerTools | `any[]` | [] | Leave this out. Only a program can lend functions. |

**Returns:** `Result<Connection>`

**Throws:** `std::connectWithCallerTools`, `std::connect`, `std::connectWithScopes`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L332))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L478))

### getAvatar

```ts
getAvatar(connection: Connection): Result<Avatar>
```

Fetch the picture of the agent behind a connection. Fails when the agent has no picture, or sent one that is not what it described.

It raises no interrupt, as `checkConnection` raises none: it runs
  nothing on the other agent, and the connection was approved. The bytes
  are checked against what the agent said when you connected: the type,
  the size limit of 256 KiB, and the hash. They are still bytes another
  program sent, so draw them with an image decoder and never a web view.
  To keep the picture in a file, write `avatar.base64` with
  `writeBinary`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| connection | [Connection](#connection) |  | The connection connect returned. |

**Returns:** `Result<Avatar>`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L502))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L513))

### callerTool

```ts
callerTool(
  caller: Caller,
  name: string,
  argsSchema: any = null,
  returnsSchema: any = null,
): Result
```

Get one caller tool by name, for an agent that serves other agents. Returns a function that asks the caller to run its tool. Fails when the caller lends no tool by that name.

Get one caller tool: a function the caller lends this agent for the
  length of a call. Returns a function you can call or give to a model.
  Calling it pauses this run, asks the caller to run its function, and
  returns what the function returned.

  ```agency
  public node tools(caller: Caller) {
    const showWidget = callerTool(caller, "showWidget")?
    return [draw.partial(show: showWidget)]
  }
  ```

  With no schemas, the function takes whatever the caller described, and
  suits a model, which reads that description. Code that calls it should
  pass both schemas. The call then fails here, before anything runs, when
  the caller's tool is not the shape the code was written for, and each
  value the tool returns is checked against `returnsSchema`:

  ```agency
  const showWidget = callerTool(caller, "showWidget", schema(WidgetArgs), schema(boolean))?
  ```

  The comparison is exact: the same properties, types and required names.
  A tool with one more optional argument does not match.

  A caller tool works in a run the caller started: one of your tools, or
  a chat turn. It fails in any other run.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| caller | [Caller](#caller) |  | The caller your tools node was given. |
| name | `string` |  | The tool's name, as listed in the caller's tools. |
| argsSchema | `any` | null | The schema of the arguments you expect the tool to take. Give it with returnsSchema or not at all. |
| returnsSchema | `any` | null | The schema of the value you expect the tool to return. |

**Returns:** `Result`

**Throws:** `std::callerTool`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L621))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L661))

### connectByName

```ts
connectByName(
  agent: string,
  callerName: string = "",
  scopes: string[] = [],
  groups: string[] = [],
  callerTools: any[] = [],
): Result<Connection> raises <std::connect, std::connectWithScopes, std::connectWithCallerTools>
```

Connect to another agent running on this machine, by its name from listAgents. Fails, and asks nothing, when no agent by that name is running.

Connect to an agent in the list on this machine, by the agent's name.
  It reads the address and the key from `~/.agency/agents/<agent>.json`.
  The agent sees you as `sameUser: true` under the name you give.

  `callerTools` lends the agent functions of yours, as it does for
  `connect`, and raises `std::connectWithCallerTools` in the same way:

  ```agency
  const pixelPool = connectByName("pixelpool", callerTools: [showWidget.partial(chatId: currentChat)])?
  ```

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| agent | `string` |  | The agent's name, such as bmo. |
| callerName | `string` | "" | What to call yourself to the other agent. |
| scopes | `string[]` | [] | Permissions to ask the other agent for. The only one is parent. |
| groups | `string[]` | [] | Your own labels for the agent, for your policy's rules. |
| callerTools | `any[]` | [] | Leave this out. Only a program can lend functions. |

**Returns:** `Result<Connection>`

**Throws:** `std::connectWithCallerTools`, `std::connect`, `std::connectWithScopes`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L725))

### listAgents

```ts
listAgents(): OtherAgent[]
```

List the other agents running on this machine that you can ask, each with its name and what it is for. An empty list means none is running.

The list a model reads to choose which agent to ask. It never holds a
  key. It leaves out the program that calls it.

**Returns:** `OtherAgent[]`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L759))

### askAgent

```ts
askAgent(
  agent: string,
  message: string,
  callerName: string = "agency-agent",
  scopes: string[] = [],
  groups: string[] = [],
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

  `scopes` and `groups` are passed to `connect` when it makes that
  connection, and a later call that names others keeps the connection it
  has. Bind them as you bind `callerName`. A model that could set
  `groups` could give any agent a label your policy approves:

  ```agency
  const ask = askAgent.partial(callerName: "perry", scopes: ["parent"], groups: ["local"])
  ```

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| agent | `string` |  | The agent's name, from listAgents |
| message | `string` |  | What to ask, with everything the other agent needs to know |
| callerName | `string` | "agency-agent" |  |
| scopes | `string[]` | [] |  |
| groups | `string[]` | [] |  |

**Returns:** `Result<string>`

**Throws:** `std::agents::askAgent`, `std::agentCall`, `std::connectWithCallerTools`, `std::connect`, `std::connectWithScopes`

**Needs:** `fileRead`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L846))
