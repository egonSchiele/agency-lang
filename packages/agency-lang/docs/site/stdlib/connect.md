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

  Serve the program with `agency serve agent bmo.agency`. Nothing else in
  the program can be reached, and a node named `tools` with no `public` in
  front is an ordinary node.

  A caller's `name` is only what the caller said. `verified` is true when
  the caller also sent the key the serving side has for that name, so check
  `verified` before trusting `name`.

## Types

### Caller

The agent on the other end of a connection, as the offering side sees it.

```ts
/** The agent on the other end of a connection, as the offering side sees it. */
export type Caller = {
  name: string;
  verified: boolean;
  address: string;
  callback?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L33))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L45))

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

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L53))

### std::incomingConnection

Checked against the serving policy when another agent asks to connect.
  It is never raised, so a handler cannot answer it. A rule in the policy
  file given to `agency serve agent` approves or rejects it by the
  caller's name, address, or `verified` flag.

```ts
/**
  Checked against the serving policy when another agent asks to connect.
  It is never raised, so a handler cannot answer it. A rule in the policy
  file given to `agency serve agent` approves or rejects it by the
  caller's name, address, or `verified` flag.
*/
effect std::incomingConnection {
  name: string;
  verified: boolean;
  address: string;
  callback?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/connect.agency#L65))
