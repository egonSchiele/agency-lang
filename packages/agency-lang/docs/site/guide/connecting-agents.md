---
name: Connecting agents
description: Explains how one Agency agent offers tools and a chat endpoint to another with `public` nodes and `agency listen`, how a caller uses them with `connect` and `tool`, and who answers the interrupts those tools raise.
---

# Connecting agents

One Agency agent can offer some of its tools to another. Say you have two agents: BMO, which runs at home and knows your workouts, and Perry, a coding agent on your laptop. Perry can connect to BMO and call the tools BMO chooses to offer.

There are two sides. The **offering** side says which tools a caller may use. The **calling** side connects and uses them.

## Offering tools

Mark a node `public` and name it `tools`. It takes the caller and returns the functions that caller may use:

```ts
import { Caller } from "std::connect"

def getWorkouts(days: number): string {
  """
  The workouts from the last few days.
  """
  return "Ran 5 km on Monday."
}

public node tools(caller: Caller) {
  if (caller.verified && caller.name == "perry") {
    return [getWorkouts]
  }
  return []
}
```

`tools` runs again for every request, so the list can differ by caller. A caller can only see, describe, and run what the node returns for it at that moment.

A `Caller` has four fields:

- `name`: the name the caller gave.
- `verified`: true when the caller proved that name with a key. An unverified name is only what the caller said.
- `address`: where the request came from.
- `callback`: an address the caller can be reached at, or `null`.

Only two nodes can be public: `tools`, and `chat`, which is covered below.

## Serving

```bash
agency listen bmo.agency --port 8700 --policy policy.json --keys keys.json
```

**The policy decides who may connect.** An incoming connection is checked against the [policy](/guide/policies) under the effect `std::incomingConnection`. With no rule that approves it, the connection is refused. This policy lets in a caller who proved the name `perry`:

```json
{
  "std::incomingConnection": [
    { "match": { "name": "perry", "verified": "true" }, "action": "approve" }
  ]
}
```

The same policy answers the interrupts the offered tools raise.

**The keys file proves names.** It maps a caller's name to a key. A caller that sends the right key for its name is verified:

```json
{ "perry": "a-long-random-string" }
```

By default the server listens on this machine only. To be reached from another machine, give it an address with `--host`, and the names callers use for it with `--allowed-host`:

```bash
agency listen bmo.agency --host 0.0.0.0 --allowed-host bmo.my-tailnet.ts.net
```

## Calling

`connect` opens a connection, and `tool` looks up one of the tools on offer:

```ts
import { connect, tool } from "std::connect"

node main() {
  const bmo = connect(
    "http://bmo.my-tailnet.ts.net:8700",
    name: "perry",
    key: "a-long-random-string",
  )?
  const getWorkouts = tool(bmo, "getWorkouts")?
  return getWorkouts(days: 7)
}
```

Both return a [Result](/guide/error-handling). `connect` fails when the agent cannot be reached or declines the connection, and `tool` fails when the agent does not offer a tool with that name. `bmo.offered` lists what is on offer, with a name and a description for each tool.

What `tool` returns is an ordinary function, so you can call it or give it to `llm` as a tool.

Each of these raises an [interrupt](/guide/interrupts) on the calling side, which the caller's own handlers and policy answer:

- `connect` raises `std::connect`, with the address.
- A call raises `std::agentCall`, with the address, the tool's name, and the arguments.

### When a connection stops working

The other agent can stop accepting a connection: its owner changed your key, or its policy no longer approves you. Every call on the connection then fails. A call can also fail because the tool itself failed, and the two failures look alike. `checkConnection` tells them apart:

```ts
import { checkConnection, connect, tool } from "std::connect"

node main() {
  let bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry", key: key)?
  const getWorkouts = tool(bmo, "getWorkouts")?
  const week = getWorkouts(days: 7)
  if (isFailure(week) && checkConnection(bmo) == "refused") {
    bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry", key: key)?
  }
}
```

`checkConnection` returns one of three answers:

| Answer | What it means | What to do |
| --- | --- | --- |
| `"accepted"` | The other agent still takes your calls. | The failure was the tool's own. |
| `"refused"` | The other agent no longer accepts the connection. | Connect again. |
| `"unreachable"` | The other agent did not answer. | Try later. Connecting again would not help. |

It raises no interrupt, and it runs nothing on the other agent. A tool you got from the old connection stays tied to it, so get the tool again from the new one.

## Chat

An agent can also offer a conversation. Add a public node named `chat`:

```ts
public node chat(caller: Caller, message: string) {
  return llm(message)
}
```

The caller reaches it as a tool named `chat` that takes one `message`:

```ts
const chat = tool(bmo, "chat")?
const reply = chat(message: "How was my week?")
```

The offering side keeps the conversation for each connection. The caller sends only the new message, so it cannot change what was said before. One message is answered at a time on a connection.

## Who answers an interrupt

Suppose `getWorkouts` raises an interrupt:

```ts
def getWorkouts(days: number): string {
  raise bmo::shareWorkouts("Share the workouts?", { days: days })
  return "Ran 5 km on Monday."
}
```

The caller never answers it, and is never shown it. The offering side decides, in this order:

1. The offering program's own [handlers](/guide/handlers), and the serving policy. If either settles it, that is the answer.
2. Otherwise, the agent's owner is asked, when there is a way to ask them.
3. Otherwise, it is rejected.

When it is rejected, the tool fails at the `raise`, and the caller gets a failure with the text "The call was not approved." The caller is not told which effect was raised, or who rejected it. A tool whose own code catches that failure and carries on returns whatever it returns.

### Asking at the terminal

```bash
agency listen bmo.agency --policy policy.json --interactive
```

With `--interactive`, an interrupt the policy does not settle shows up as a prompt in the terminal that is listening. Above it is the caller's name, and whether a key proved that name:

```
"perry" (verified) called the tool getWorkouts.
```

Prompts are shown one at a time.

### Asking from your own app

A TypeScript app that serves the agent itself gets the paused call through a callback, and answers it later:

```ts
import { createAgentHandler } from "agency-lang/serve"

const agent = await createAgentHandler("dist/bmo.js", {
  policy,
  onUnansweredInterrupts: async ({ caller, call, interrupts }) => {
    // Show these to the owner however your app does that.
    await showCard({ caller, call, interrupts })
  },
})

// When the owner answers:
await agent.respondToInterrupts(interrupts, [{ type: "approve" }])
```

This is the same loop as [responding to interrupts from TypeScript](/guide/interrupts-from-typescript): the run stops, you are handed its interrupts, and you resume it with one response for each. `call` says what was called: `{ type: "tool", name: "getWorkouts" }` or `{ type: "chat" }`.

`agent.handle` answers one request. The simplest way to give it requests is the listener `agency listen` uses:

```ts
import { createAgentHandler, startListener } from "agency-lang/serve"

startListener({
  handler: agent.handle,
  port: 8700,
  allowedHosts: ["bmo.my-tailnet.ts.net"],
  logger,
})
```

If your app passes requests to `agent.handle` from a server of its own, that server has two more jobs, which the listener does for you:

- **Pass a `signal` that fires when the caller hangs up.** That is how the handler learns that nobody is waiting any more, so a late answer runs nothing:

  ```ts
  const gone = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) gone.abort()
  })
  const reply = await agent.handle({ method, path, body, connection, address, signal: gone.signal })
  ```

- **Check the `Host` header.** Accept only the names your agent is reached by, such as its Tailscale name. Otherwise a web page that someone on your network opens could point its own domain at your agent and open a connection through their browser.

### Keeping hashes of the keys

`keys` holds each caller's key. An app that makes keys for its users can keep a hash of each key instead, so that reading its database gives nobody a key:

```ts
import { createAgentHandler, hashKey } from "agency-lang/serve"

// When a user adds an agent: make the key, show it once, keep the hash.
const key = randomBytes(32).toString("hex")
await saveKeyHash("perry", hashKey(key))

// When the app starts:
const keyHashes = await loadKeyHashes()   // { perry: "9f2c…" }
const agent = await createAgentHandler("dist/bmo.js", { policy, keyHashes })
```

- Make the key yourself, at random. `hashKey` is a plain SHA-256, which protects a long random key and does not protect one a person typed.
- Store what `hashKey` returns. The handler refuses to start when a value in `keyHashes` is not a hash, which catches a key stored there by mistake.
- The handler reads `keys` and `keyHashes` on every message. To add or remove a caller while the app runs, change the object you passed. Removing an entry ends the connections it verified.
- A name goes in `keys` or in `keyHashes`. The handler refuses to start with a name in both. Both checks run when the handler starts, and not on entries you add later.

### How long the caller waits

The caller's request stays open while the owner decides. It waits thirty minutes.

`agency listen` keeps the request alive that long. If your own app is the server, it has to do the same, or callers give up at five minutes: when the handler calls `request.onRunStarted()`, send the response headers and then a space every 20 seconds until the reply is ready.

- An answer given after that runs nothing. `respondToInterrupts` returns `{ type: "nobodyWaiting" }`, so your app can take its card down.
- A call that timed out may still have run. If the owner approves just before the limit, the tool can finish after the caller has stopped waiting.

## What a caller is never sent

- An interrupt, its data, or a checkpoint.
- The name of the effect a tool raised.
- The conversation the offering side keeps for chat.

A caller does see the text of a failure a tool returns. That includes the message of an error the tool's code threw, so a tool that might throw something private should catch it and return a failure of its own.

## Asking the agent in another folder

`agency agent` can offer a conversation this way with no code from you. Start a session with `--listen`:

```bash
cd ~/code/auth
agency agent --listen
```

Other agents on the same machine can then ask questions about that folder, under the folder's name, `auth`. Give a name of your own with `--listen billing`.

A new agent in that folder answers. It can read the folder and cannot change it, and it never asks you anything. Your own conversation is not part of it, and nothing is printed in your terminal. You keep working as usual.

To ask, start another session with the `talktest` brain, which has the two tools for it:

```bash
agency agent --brain talktest
> ask the auth agent how tokens get refreshed
```

Before each question goes out, you are asked, with the agent's name and folder: "Ask the agent auth, in /Users/me/code/auth?". The effect is `std::agents::askAgent`.

This is an early version. The tools are in a trial brain, and only agents on the same machine, run by the same user, can connect.
