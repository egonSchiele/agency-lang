---
name: Connecting agents
description: Explains how one Agency agent offers tools and a chat endpoint to another with `public` nodes and `agency listen`, how a caller uses them with `connect` and `tool`, who answers the interrupts those tools raise, how agents on one machine find each other with `listen` and `connectByName`, and how a caller that is given the `parent` scope runs an agent on another machine as it would run a child process.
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

A `Caller` has six fields:

- `name`: the name the caller gave.
- `verified`: true when the caller proved that name with a key. An unverified name is only what the caller said.
- `sameUser`: true when the caller sent the key from your program's entry in the list of agents on this machine. See [Agents on the same machine](#agents-on-the-same-machine).
- `address`: where the request came from.
- `callback`: an address the caller can be reached at, or `null`.
- `connection`: the id of the connection the request came on, such as `conn-4f1c2a9b03de`. See [Telling one conversation from another](#telling-one-conversation-from-another).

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

**The agent says who it is.** A caller that connects is told the agent's name, a line about it, and whether it has a picture:

```bash
agency listen bmo.agency --name BMO --description "Knows your workouts." --avatar bmo.png
```

The name defaults to the file's name. The picture is a PNG or JPEG file of at most 256 KiB, read once when the server starts. A file that is larger, or of another type, stops the server with the reason.

## Calling

`connect` opens a connection, and `tool` looks up one of the tools on offer:

```ts
import { connect, tool } from "std::connect"

node main() {
  const bmo = connect(
    "http://bmo.my-tailnet.ts.net:8700",
    name: "perry",
    key: "a-long-random-string",
    allowHttp: true,
  )?
  const getWorkouts = tool(bmo, "getWorkouts")?
  return getWorkouts(days: 7)
}
```

`allowHttp: true` is there because this address is `http://` and the call sends a key. See [Keys and plain HTTP](#keys-and-plain-http).

Both return a [Result](/guide/error-handling). `connect` fails when the agent cannot be reached or declines the connection, and `tool` fails when the agent does not offer a tool with that name. `bmo.offered` lists what is on offer, with a name and a description for each tool.

What `tool` returns is an ordinary function, so you can call it or give it to `llm` as a tool.

Each of these raises an [interrupt](/guide/interrupts) on the calling side, which the caller's own handlers and policy answer:

- `connect` raises `std::connect`, with the address and the name you gave.
- A call raises `std::agentCall`, with the address, the tool's name, and the arguments.

`connect` takes two more arguments, `scopes` and `groups`. They are for an agent that lets your program answer its interrupts. A `connect` that passes either one raises `std::connectWithScopes` in place of `std::connect`. See [Running an agent you own somewhere else](#running-an-agent-you-own-somewhere-else).

### Keys and plain HTTP

Over `http://`, anyone on the path between the two machines can read your key, and a wrong address is handed it. So `connect` does not send a key over `http://` to another machine. It fails before it asks anyone anything:

```
That would send your key unencrypted. Use an https address, or pass allowHttp: true when the network itself is private, as a Tailscale network is.
```

There are two ways past it:

- Use an `https://` address. HTTPS also proves the agent is the one the address names.
- Pass `allowHttp: true`. Do this only when the network itself is private and encrypted, as a Tailscale network is.

An address on this machine (`127.0.0.1`, `[::1]` or `localhost`) needs neither, and so does a connection with no key.

### Who the other agent is

`bmo.agent` is who the other agent says it is, or `null` for an agent that did not say:

```ts
import { connect, getAvatar } from "std::connect"

node main() {
  const bmo = connect("https://bmo.example.com", name: "perry")?
  if (bmo.agent != null) {
    print("${bmo.agent.name}: ${bmo.agent.description}")
  }
  const avatar = getAvatar(bmo)?
  writeBinary("bmo-picture", avatar.base64)?
}
```

- `agent.name` and `agent.description` are text the other agent wrote. The name is only what it said, so show the address beside it, and do not let two agents share a name in one place.
- `agent.avatar` is `null` when the agent has no picture. Otherwise it holds the picture's `type` (`image/png` or `image/jpeg`), its size in `bytes`, and its `hash`. A program that kept a copy with the same hash has no need to fetch it again.
- `getAvatar` fetches the picture and returns its `type` and its bytes as `base64`. It fails when the agent has none. It raises no interrupt, and it runs nothing on the other agent.
- `getAvatar` checks the picture against what the agent said when you connected: its type, its hash, and the 256 KiB limit. The bytes are still ones another program sent. Draw them with an image decoder, never in a web view.

### When a connection stops working

The other agent can stop accepting a connection: its owner changed your key, or its policy no longer approves you. Every call on the connection then fails. A call can also fail because the tool itself failed, and the two failures look alike. `checkConnection` tells them apart:

```ts
import { checkConnection, connect, tool } from "std::connect"

node main() {
  let bmo = connect("https://bmo.example.com", name: "perry", key: key)?
  const getWorkouts = tool(bmo, "getWorkouts")?
  const week = getWorkouts(days: 7)
  if (isFailure(week) && checkConnection(bmo) == "refused") {
    bmo = connect("https://bmo.example.com", name: "perry", key: key)?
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

The caller sends it a message with `chat` from `std::connect`:

```ts
import { chat } from "std::connect"

const reply = chat(bmo, "How was my week?")?
```

`chat` fails, and sends nothing, when the connection's `chat` field is false. The same endpoint is also a tool named `chat` that takes one `message`, so `tool(bmo, "chat")` gives you a function to hand to `llm`.

**Add the system prompt on every turn.** Each message runs the `chat` node again, starting from the saved conversation. The saved conversation keeps no system messages, so the thread is not new after the first message, and a prompt added only when `threadIsNew()` is missing from the second message on. Use `ensureSystemMessage`:

```ts
import { ensureSystemMessage } from "std::thread"

public node chat(caller: Caller, message: string) {
  ensureSystemMessage("You are BMO, the household assistant.")
  return llm(message)
}
```

The offering side keeps the conversation for each connection. The caller sends only the new message, so it cannot change what was said before. One message is answered at a time on a connection.

### Telling one conversation from another

One caller can hold several connections, each with its own conversation. Its name and address are the same on all of them. `caller.connection` is the one field that differs: it is the same on every request of one connection, and it lasts as long as the connection does.

Each request is a run of its own, with its own copy of every [global variable](/guide/state-isolation). A tool that sets a global changes nothing for the next message. So a program that keeps something for one conversation keeps it outside the run, under `caller.connection`. [Keeping something for one conversation](#keeping-something-for-one-conversation) shows how.

Give the id to a tool with [`.partial`](/guide/partial-application), in the `tools` node:

```ts
def setModel(connection: string, name: string): string {
  // save `name` under `connection`
  return "Using ${name}."
}

public node tools(caller: Caller) {
  return [setModel.partial(connection: caller.connection)]
}
```

The caller is not shown a bound argument and cannot send one. Never make the id a parameter the caller fills in: a caller that could name an id could change another conversation's data.

A [policy](/guide/policies) rule cannot match on `connection`. The id is made after the connection is approved.

The server fills the field in, so a served program needs no change. Code of your own that builds a `Caller` does: a test that calls your `tools` node with a hand-written caller now has to give `connection`, or the type checker reports the missing field.

### Keeping something for one conversation

[`std::store`](/stdlib/store) keeps JSON under a key, in a folder. With the connection's id as the key, each conversation has its own data:

```ts
import { Caller } from "std::connect"
import { readData, updateData } from "std::store"

static const STORE = "~/.my-agent/connections"

def setModel(connection: string, name: string): Result {
  """
  Choose the model for this conversation.
  """
  updateData(STORE, connection) as data {
    data.model = name
    return data
  }?
  return success("Using ${name}.")
}

public node tools(caller: Caller) {
  return [setModel.partial(connection: caller.connection)]
}

public node chat(caller: Caller, message: string) {
  const data = readData(STORE, caller.connection)
  if (isFailure(data)) {
    return data
  }
  const model = data.value.model ?? "default"
  // ...answer with that model
}
```

The serving policy approves the store, by its real path:

```json
{
  "std::storeRead": [{ "match": { "store": "/Users/me/.my-agent/connections" }, "action": "approve" }],
  "std::storeWrite": [{ "match": { "store": "/Users/me/.my-agent/connections" }, "action": "approve" }]
}
```

- **Check what `updateData` returns.** The `?` after its block hands a failed update to the caller. Without it, the tool would answer "Using sonnet." when nothing was saved, for example when the policy has no rule for the store.
- **A failed read is not "nothing chosen".** A key that was never written reads as `{}`. A damaged file, or a missing policy rule, is a failure, and `chat` returns it.
- **The data outlives the conversation.** Nothing removes a connection, and a program is not told when a conversation ends, so each conversation leaves one file behind.
- **A new connection starts with none.** A caller that has to connect again gets a new id, and what was kept under the old one no longer applies.

## Who answers an interrupt

Suppose `getWorkouts` raises an interrupt:

```ts
def getWorkouts(days: number): string {
  raise bmo::shareWorkouts("Share the workouts?", { days: days })
  return "Ran 5 km on Monday."
}
```

Who answers it depends on whether the caller holds the `parent` scope on its connection. A connection starts with no scope.

**Without the scope,** the caller never answers the interrupt, and is never shown it. The offering side decides, in this order:

1. The offering program's own [handlers](/guide/handlers), and the serving policy. If either settles it, that is the answer.
2. Otherwise, the agent's owner is asked, when there is a way to ask them.
3. Otherwise, it is rejected.

When it is rejected, the tool fails at the `raise`, and the caller gets a failure with the text "The call was not approved." The caller is not told which effect was raised, or who rejected it. A tool whose own code catches that failure and carries on returns whatever it returns.

**With the scope,** the caller answers in the owner's place:

1. The offering program's own handlers and the serving policy still go first. A rejection there is final, and the caller is not asked.
2. Otherwise, the caller's handlers and its policy are asked.
3. If neither side settles it, the call pauses, and the interrupt goes to the caller's user.

The agent's owner is not asked about such a call. [Running an agent you own somewhere else](#running-an-agent-you-own-somewhere-else) covers how a caller gets the scope and what it changes.

The rest of this section is about a caller with no scope.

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

When a paused call ends with no answer, `onPausedCallEnded` tells you, so you can take the card down:

```ts
const agent = await createAgentHandler("dist/bmo.js", {
  policy,
  onUnansweredInterrupts: showCard,
  onPausedCallEnded: (call, reason) => {
    // reason is "callerLeft": the caller closed its request.
    removeCard(call.interrupts)
  },
})
```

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

- **Pass a `signal` that fires when the caller hangs up.** It is required. A paused call has no time limit, so this is the only way the handler learns that nobody is waiting any more, and a late answer runs nothing:

  ```ts
  const gone = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) gone.abort()
  })
  const reply = await agent.handle({ method, path, body, connection, address, signal: gone.signal })
  ```

- **Check the `Host` header.** Accept only the names your agent is reached by, such as its Tailscale name. Otherwise a web page that someone on your network opens could point its own domain at your agent and open a connection through their browser.

To say who your agent is, pass `identity` to `createAgentHandler`:

```ts
const agent = await createAgentHandler("dist/bmo.js", {
  policy,
  identity: { name: "BMO", description: "Knows your workouts.", avatarFile: "bmo.png" },
})
```

Each field is optional. With no `identity`, a caller is told nothing about the agent. The listener above serves the picture. A server of your own must do it too: the reply to `GET /avatar` has a `bytes` field, and the server sends `reply.bytes.data` with `reply.bytes.type` as the `Content-Type`.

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

The caller's request stays open while the owner decides, for as long as the owner takes. It ends only when the owner answers or the caller hangs up.

`agency listen` keeps the request alive: it sends the response headers once the run has started, and then a space every 20 seconds until the reply is ready. A caller gives up on a reply that sends nothing for 90 seconds. If your own app is the server, it has to do the same: when the handler calls `request.onRunStarted()`, send the headers and then a space every 20 seconds.

- An answer given after the caller hung up runs nothing. `respondToInterrupts` returns `{ type: "nobodyWaiting" }`, and `onPausedCallEnded` has already told you, so your app can take its card down.
- A call whose caller hung up may still have run. If the owner approves just before the caller leaves, the tool can finish after nobody is waiting for it.

## What a caller is never sent

**A caller with no scope** is never sent:

- An interrupt, its data, or a checkpoint.
- The name of the effect a tool raised.
- The conversation the offering side keeps for chat.

It does see the text of a failure a tool returns. That includes the message of an error the tool's code threw, so a tool that might throw something private should catch it and return a failure of its own.

**A caller that holds the `parent` scope** stands in for the agent's owner, so it is sent more about the calls it makes:

- Each interrupt those calls raise that the agent's own handlers and policy did not reject: the effect, the message and the data.
- What the agent does during those calls: its model calls, its tool calls, and their results. For a chat turn, that includes the conversation.
- What those calls spend.
- The agent's log of those calls, if the agent runs with logging on and the caller asks for it with [`onLog`](/guide/callbacks#onlog). The log holds whole prompts, the agent's system prompt included.

It is still never sent a checkpoint. A paused call stays on the agent's machine. It is also sent nothing about other callers' calls.

So give the scope only to a caller you would let read the agent's conversation and approve its actions.

## Lending the agent your own functions

Sometimes the agent you call needs something only your program can do. Suppose your program is a chat app, and PixelPool is an agent that draws pictures. PixelPool should show each picture in the right chat window, and only your app can do that. So your app lends PixelPool a function:

```ts
import { connect, tool } from "std::connect"

def showWidget(chatId: string, html: string): boolean {
  """
  Show a widget in the chat.
  """
  // ... put the widget in the chat window ...
  return true
}

node main(currentChat: string) {
  const pixelPool = connect(
    "http://pixelpool.local:8700",
    callerTools: [showWidget.partial(chatId: currentChat)]
  )?
  const draw = tool(pixelPool, "draw")?
  return draw(what: "a cat in a hat")
}
```

A function you lend this way is a **caller tool**. PixelPool can ask your program to run it while PixelPool answers one of your calls, and at no other time.

On PixelPool's side, the caller's tools are in `caller.tools`, and `callerTool` gets one to call:

```ts
import { Caller, callerTool } from "std::connect"

def draw(show: (html: string) => any, what: string): string {
  """
  Draw a picture and show it to the person who asked.
  """
  const html = "<p>A picture of ${what}</p>"
  show(html: html)?
  return "Shown."
}

public node tools(caller: Caller) {
  const showWidget = callerTool(caller, "showWidget")?
  return [draw.partial(show: showWidget)]
}
```

When `draw` calls `show`, PixelPool's run pauses. Your program is sent the name `showWidget` and the arguments, runs your function, and sends back what it returned. PixelPool's run carries on from the same line with that value. PixelPool can call the function up to 1,000 times during one call, and up to 64 at once.

Your function runs once for each request PixelPool makes. Each request has an id, and one call never takes the same id twice. If PixelPool asks again under an id it already used, or under a new id for the call, your program runs nothing from that request and the call fails.

All the answers to one round of requests go back in one request of at most 8 MB. If they are larger, the largest answers are replaced with a failure such as "The tool returned a value that is too large to send.", until the rest fit. Your function has still run.

`connectByName` lends functions the same way: `connectByName("pixelpool", callerTools: [showWidget.partial(chatId: currentChat)])`.

### What the other agent can and cannot do

- **It sees the function's name, description, parameters and return type.** It is never sent an argument you bound with `.partial(...)`, and it cannot set one. Above, PixelPool picks `html`, and never learns or changes `chatId`.
- **It picks the arguments.** They are checked against your function's own types before the function runs. Treat them as you treat any text from another agent.
- **Your function runs in your program.** Your handlers and your policy answer the interrupts it raises. If one rejects, PixelPool is told only "The call was not approved."
- **Your function starts with an empty conversation.** An `llm()` call inside it does not see your program's messages, so PixelPool cannot use it to read them.
- **Your function shares your program's global variables,** as it does when your own code calls it.

A `connect` that lends functions raises `std::connectWithCallerTools` in place of `std::connect`, with the names of the functions in its data. A rule that approves a plain connect to an address does not approve it.

A connection cannot both lend functions and ask for the `parent` scope. An agent served by an older Agency refuses caller tools, and `connect` fails.

### On the serving side: one policy rule

A call of a caller tool raises `std::callerTool` on the serving side. Nobody there answers it. That is what pauses the run and sends the request to the caller.

A serving policy that approves every effect would answer it in the caller's place, and the call would fail with a message that says so. Such a policy needs one more rule:

```json
{
  "std::callerTool": [{ "action": "propagate" }],
  "*": [{ "action": "approve" }]
}
```

A policy with no rule for `"*"` needs nothing. A rule that rejects `std::callerTool` stops the agent using caller tools at all.

### Checking the tool's shape

The description in `caller.tools` was written by the caller. A model reads it and works with what it finds. Code is different: it was written for one shape. Give `callerTool` the two schemas your code expects, and it fails right there when the caller's tool is another shape:

```ts
type WidgetArgs = {
  html: string
}

public node tools(caller: Caller) {
  const showWidget = callerTool(caller, "showWidget", schema(WidgetArgs), schema(boolean))?
  return [draw.partial(show: showWidget)]
}
```

The comparison is exact: the same arguments, with the same types, and the same return type. Descriptions, titles and the order of keys don't count. Property names do, even a property called `title` or `description`. Each value the tool returns is then checked against the return schema too.

### When a caller tool is not there

- **A caller tool works only in a run the caller started:** one of your tools, or a chat turn. Anywhere else the call fails.
- **A caller that lends nothing has an empty `caller.tools`,** and `callerTool` returns a failure. Offer a tool that needs one only when it is there.
- **A run that waits on a caller tool is a paused run on the agent's machine,** one of the hundred a connection may have. If the caller never answers, it stays until a newer one takes its place.

## Agents on the same machine

Programs that run on the same machine, as the same user, can find each other by name. Nobody types an address or a key.

### Joining the list

```ts
import { listen } from "agency-lang/serve";

const bmo = await listen(new URL("./served.js", import.meta.url), {
  name: "bmo",
  description: "BMO, the household assistant: workouts, lists, meals, recipes.",
  port: 8701,
  keepKey: true,
});
```

`listen` serves the compiled program's public nodes on 127.0.0.1, here on port 8701. It never listens on another address.

It also writes this file, which only you can read:

```json
// ~/.agency/agents/bmo.json
{
  "name": "bmo",
  "description": "BMO, the household assistant: workouts, lists, meals, recipes.",
  "port": 8701,
  "pid": 4242,
  "folder": "/Users/me/bmo",
  "key": "9f2c…"
}
```

The folder is `~/.agency/agents`, or `agents` under `AGENCY_HOME` when you set it. `listen` deletes the file when the process exits, and when you call `bmo.close()`. A second `close()` does nothing. If the process crashes, the next program that reads the list deletes it.

If a running program already has the name `bmo`, the second one gets `bmo-2`. `bmo.name` says which name it got.

`listen` takes these options:

| Option | Default | What it does |
| --- | --- | --- |
| `name` | | The name other agents use. |
| `description` | | One line, at most 200 characters, about what the program is for. |
| `folder` | the current folder | The folder the entry names. |
| `port` | 0, any free port | The port on 127.0.0.1. |
| `keepKey` | false | Keep the key in `~/.agency/agents/<name>.key` across restarts. |
| `policy`, `keys`, `keyHashes`, `onUnansweredInterrupts`, `onPausedCallEnded`, `logger` | | As `createAgentHandler` takes them. |
| `allowedHosts` | | As `startListener` takes them. |

**The description is for another agent's model.** That model reads it to decide which agent to ask, so say what your program knows about.

**`keepKey` keeps saved connections working.** With `keepKey: true`, the first start saves a new key in `~/.agency/agents/bmo.key`, and every later start reads it. A caller that saved its connection can still use it after BMO restarts on the same port. Without `keepKey`, each start makes a new key, and callers connect again.

`agency listen` joins the list too, when it listens on 127.0.0.1, which is the default:

```bash
agency listen bmo.agency --name bmo --description "BMO, the household assistant."
```

Without `--name`, the name is the file's base name: `bmo` for `bmo.agency`. With `--host` set to another address, the program is not added to the list. To listen on 127.0.0.1 without joining the list, pass `--no-list`.

### Who may connect

A caller that sends the key from `bmo.json` arrives like this:

```ts
{ name: "perry", verified: false, sameUser: true, address: "127.0.0.1", callback: null }
```

`sameUser: true` means the caller could read `~/.agency/agents/`. So it runs as the same user, on the same machine. The name is still only what the caller said. Any program you run could send the name `perry`.

`listen` adds one rule after your policy's own `std::incomingConnection` rules:

```json
{ "match": { "sameUser": "true" }, "action": "approve" }
```

The first rule that matches decides. So a rule of yours that rejects the name `perry` still rejects `perry`. With no policy, the rule lets in every `sameUser` caller and nobody else.

A caller that sends the key from the list under a name that has its own key in `keys` or `keyHashes` is refused. That name has to send its own key.

### Asking an agent in the list

```ts
import { chat, connectByName, listAgents } from "std::connect"

node main() {
  for (agent in listAgents()) {
    print(agent.name + ": " + agent.description)
  }
  const bmo = connectByName("bmo", callerName: "perry")?
  return chat(bmo, "How many workouts did I do this week?")
}
```

`listAgents` returns the name, the description and the folder of each program in the list that is running. It never returns a key. It leaves out the program that calls it.

`connectByName` reads the port and the key from `bmo.json`, and calls `connect` with them. So it raises `std::connect`, with the address, `std::connectWithScopes` when you pass it `scopes` or `groups`, or `std::connectWithCallerTools` when you pass it `callerTools` (see [Lending the agent your own functions](#lending-the-agent-your-own-functions)). When no program named `bmo` is running, it fails and raises nothing.

`callerName` is your own name, as the other agent sees it. In `connect`, the same thing is called `name`.

### Giving the tools to a model

```ts
import { askAgent, listAgents, talkRules } from "std::connect"

node main(question: string) {
  const tools = [listAgents, askAgent.partial(callerName: "perry")]
  return llm(question, tools: tools)
}
```

`askAgent` takes the agent's name and a message, and returns the agent's reply. Bind `callerName` with `.partial`, so the model never sets it. `askAgent` also takes `scopes` and `groups`, which it passes to `connect`. Bind those the same way: a model that could set `groups` could give any agent a label your policy approves. `talkRules` is a short text that tells a model when to use the two tools. Add it to your system prompt.

Before each message goes out, `askAgent` asks you: "Ask the agent bmo?" The effect is `std::agents::askAgent`, and its data holds the agent's name, its folder, and the message. "Always allow" pins the name and the folder.

After you approve, `askAgent` reads the list again. It goes on only when the same process still has the name, in the same folder. When the agent restarted while you were being asked, it fails with "bmo restarted while you were being asked, so nothing was sent. Ask again." When the name is gone, it fails with "No agent named bmo is running". So a question you answer much later is never sent to a port the agent has left. `askAgent` reads the key only at this point, so a checkpoint taken while the question waits holds no key.

Then `askAgent` connects and calls the agent. It approves the `std::connect` and `std::agentCall` interrupts for that agent's address itself. When you bound `scopes` or `groups`, the connect raises `std::connectWithScopes`, and `askAgent` approves that one only for that address with the scopes and groups you bound. Your other handlers still see each of these, and a rejection from any of them still wins.

`askAgent` keeps one connection to each agent, for each `callerName`, for the rest of the run. The run's checkpoint holds it, so the other agent remembers earlier questions, even after your program restarts. It connects again in two cases:

1. The agent now listens on another port. The other agent starts a new conversation.
2. The agent refuses the kept connection, for example because its key changed. `askAgent` connects again once, and its result starts with "bmo did not have this chat's earlier questions, so it started over."

When the agent does not answer at all, or you rejected the call, `askAgent` returns the failure.

**A call has no time limit.** It waits for the other agent's work, and for its owner's answers, for as long as they take. It fails when the other agent stops answering: 90 seconds with nothing from it, which `agency listen` never lets happen while it works. To bound how long you wait, wrap the call in a guard, as you would any other slow tool.

### `agency agent --listen`

`agency agent` can join the list with no code from you. Start a session with `--listen`:

```bash
cd ~/code/auth
agency agent --listen
```

Other agents on the same machine can then ask questions about that folder, under the folder's name, `auth`. Give a name of your own with `--listen billing`.

A new agent in that folder answers. It can read the folder and cannot change it, and it never asks you anything. Your own conversation is not part of it, and nothing is printed in your terminal. You keep working as usual.

To ask, start another session with the `talktest` brain, which has `listAgents` and `askAgent`:

```bash
agency agent --brain talktest
> ask the auth agent how tokens get refreshed
```

Only agents on the same machine, run by the same user, can find each other this way.

## Running an agent you own somewhere else

Say you run a coding agent, Hawk, on a Mac mini, and you talk to Perry on your laptop. When Perry asks Hawk to fix a test, Hawk wants to run a shell command. You are at the laptop, so you want that approval to come to Perry. You also want Perry to see what Hawk does, and to count what Hawk spends.

A caller gets all three by holding a **scope** called `parent` on its connection. The agent's side grants it, and the caller asks for it. Neither program's code changes.

### On the agent's side: a key and a rule

A scope is given only to a caller that proved who it is. So Hawk's owner keeps a key for Perry, as in [Serving](#serving):

```json
{ "perry": "a-long-random-string" }
```

The request for a scope is an interrupt on Hawk's side, with the effect `std::connectionScope`. A rule in the serving policy approves it:

```json
{
  "std::incomingConnection": [
    { "match": { "name": "perry", "verified": "true" }, "action": "approve" }
  ],
  "std::connectionScope": [
    { "match": { "scope": "parent", "name": "perry", "verified": "true" }, "action": "approve" }
  ]
}
```

```bash
agency listen hawk.agency --policy policy.json --keys keys.json \
  --host 0.0.0.0 --allowed-host mini.my-tailnet.ts.net
```

- **Only a rule under `std::connectionScope` grants a scope.** A `"*"` rule does not. A policy that approves everything approves what the agent does, and still hands the agent to nobody.
- **A caller that did not prove its name is given no scope,** whatever the rules say. It needs `verified` or `sameUser` to be true.
- **With no rule, the owner is asked,** when there is a way to ask: the prompt of `agency listen --interactive`, or `onUnansweredInterrupts`, whose `call` is then `{ type: "scopes" }`. With nobody to ask, the request is refused.

The rule's data has the caller's `name`, `verified`, `sameUser` and `address`, and the `scope`.

### On the caller's side: ask for it

```ts
import { connect, tool } from "std::connect"

node main() {
  const hawk = connect(
    "http://mini.my-tailnet.ts.net:8700",
    name: "perry",
    key: "a-long-random-string",
    allowHttp: true,
    scopes: ["parent"],
    groups: ["workers"],
  )?
  if (!hawk.scopes.includes("parent")) {
    return "Hawk did not let this program answer for it."
  }
  const fixTests = tool(hawk, "fixTests")?
  return fixTests(folder: "auth")
}
```

- `scopes` asks for the scope. `connect` does not fail when it is refused, and an agent built before scopes grants none. Read `hawk.scopes` to see what you were given.
- `groups` are your own labels for the agent. They are never sent to it. Your policy uses them, as shown below.
- `connectByName` and `askAgent` take `scopes` and `groups` too.

**A connect with a scope or a group raises `std::connectWithScopes`, and never `std::connect`.** Its data has the address, the name, the scopes, and the groups. It is an effect of its own for a reason. With `parent`, the agent's interrupts come to your program. A group is what a `from.group` rule in your policy matches, so whoever picks the group picks which rules apply to the agent. Approving a plain connection to an address must not approve either of those:

- A rule for `std::connect`, and an "always approve" you gave to a plain connect, never approve `std::connectWithScopes`.
- An "always approve" for `std::connectWithScopes` pins the address, the scopes, and the groups. It does not cover a later connect to the same address that asks for another scope or gives another group.
- A handler that approves by effect must name `std::connectWithScopes` to approve it.

So do not give `connect` to a model as a tool with `scopes` and `groups` left for the model to set, unless a person answers `std::connectWithScopes` each time. Bind them with `.partial`, as for `askAgent`.

### What the scope changes

**A call to the agent then behaves as [`run()`](/stdlib/agency#run) does for a program in a child process.** The handlers around the call answer the agent's interrupts. Your callbacks fire for what the agent does. What it spends counts in `getCost()` and against your [guards](/guide/guards). An interrupt nobody settles pauses your program, and you answer it the way you answer any interrupt:

```ts
node main() {
  // ...connect and get fixTests, as above
  callback("onToolCallStart") as call {
    print("Hawk is calling ${call.toolName}")
  }
  handle {
    const result = guard(cost: 2.00) {
      return fixTests(folder: "auth")
    }
    return result
  } with (intr) {
    if (intr.from != null && intr.effect == "std::read") {
      return approve()
    }
    return pass()
  }
}
```

- The handler approves Hawk's file reads. It passes on everything else, so a shell command Hawk wants to run pauses the program and goes to you.
- The callback prints each tool Hawk calls.
- The guard stops the call when your program and Hawk together have spent two dollars.

An interrupt from the agent has the agent's own effect, message and data. It also has `intr.from`, which says which agent raised it. [Handlers and other agents](/guide/handlers#handlers-and-other-agents) covers what a handler can trust in it.

Three things stay with the agent:

- **Its own handlers and its serving policy still go first.** A rejection there is final, and your program is not asked.
- **It keeps its own model, keys, and budget.** Your budget counts its spend as well. Its owner's limit still applies.
- **Its owner is not asked** about a call from a caller with the scope. By granting the scope, the owner handed that to you.

### Policy rules for the agent

Your policy never applies a rule to another agent's interrupt unless the rule says which agent it is for. A rule that approves `std::bash` for your own code does not approve Hawk's. This one approves `git status` from any agent you put in the group `workers`:

```json
{
  "std::bash": [
    { "match": { "from.group": "workers", "command": "git status*" }, "action": "approve" }
  ]
}
```

[Rules for other agents](/guide/policies#rules-for-other-agents) has the three keys a rule can use, and what "always" saves when you answer a prompt.

The agent decides what "always approve when" covers. It says so with an `@always` tag on its effect:

```ts
@always(bookId)
effect library::readChapter { bookId: string, chapterId: string }
```

When you pick "always approve when" for a read of book `B`, your policy gets a rule for that book from that agent:

```json
{
  "library::readChapter": [
    { "match": { "bookId": "B", "from.address": "http://127.0.0.1:8700" }, "action": "approve" }
  ]
}
```

You are offered this while the call runs and after it pauses. The option is missing when the agent's effect has no such tag, or when the agent was built with an older Agency.

### A paused call waits on the agent's machine

When nobody settles one of the agent's interrupts, the agent's run pauses, and so does your program. The agent's paused run is saved on the agent's disk. Your program's checkpoint holds only the interrupt's id.

- **It has no time limit.** You can answer the next day, from another process, and after the agent has restarted.
- **An agent keeps a hundred paused runs for a connection.** One more takes the place of the oldest. An app that serves the agent itself sets another number with `pausedRunLimit`.
- **The next Chat replaces a paused chat turn.** If you send the agent a new chat message while an earlier one waits for an answer, the earlier turn is dropped.
- **An answer for a run the agent no longer has fails the call,** with "The agent at … is no longer waiting for that answer. Ask again."
- **A paused run cannot resume after the agent's program is compiled again.** The answer then fails with "This agent was updated while the call waited, so it cannot carry on. Ask again."

### Stopping a call

When your program drops a call, the agent's run stops. That happens when a guard of yours trips, and when your program is cancelled. The run stops at its next model call or wait. Statements between two of those finish first.

A call from a caller with no scope is different: its run finishes after the caller has left.

### Serving such an agent from your own app

`agency listen`, `listen` and `startListener` need nothing more. A server of your own that passes requests to `agent.handle` must also pass `writeLine`, which writes one line of a reply. Without it, no caller of that server is a parent, and every call is answered as it was before scopes.

### Behind a proxy or in a hosted sandbox

Sometimes the caller cannot reach the agent's port directly. The agent runs in a cloud sandbox, behind a tunnel, or behind a reverse proxy, and the caller uses an address the proxy hands out. Four things matter then.

**The address has to be enough on its own.** `connect` sends only Agency's own headers, and you cannot add one. If the proxy wants a token in a header, use a form of the address that carries the token itself, if the proxy offers one. Otherwise make the port public, run the agent with `--keys`, and let the key and the serving policy decide who gets in.

**`--allowed-host` names the host the listener sees.** That is the `Host` header as it arrives, and a proxy may change it. Daytona's proxy, for one, replaces it with `localhost:8700`, so an agent in a Daytona sandbox runs with `--allowed-host localhost`. Then the check lets through everything the proxy forwards, and the proxy's own access control is what keeps strangers out, along with your keys and policy.

When the name is wrong, every request fails, and `connect` says which name reached the agent:

```
The agent at `https://8700-abc.example.net` does not answer to the name `localhost`, which is the name that reached it. Its owner can allow it with --allowed-host.
```

The listener's log names it too:

```
POST /connect → 403 (1ms): host "localhost" is not allowed
```

**The proxy has to pass a long reply through as it is written.** A call's reply stays open while the agent works and while someone decides, for as long as that takes. With the `parent` scope, what the agent does arrives as lines while it runs. When there is nothing else to send, `agency listen` sends a space every 20 seconds. So the proxy must:

- pass each line on when it is written, and not hold the reply until it ends. A proxy that holds it makes your callbacks fire only at the end.
- keep a request open as long as your calls take. A limit on how long a connection may stay quiet is fine if it is over 20 seconds.

**If the address changes, write your rules by group.** Answering "always" to a prompt from the agent saves a rule with its `from.address`. Some addresses do not last: a signed address expires, and a new sandbox has a new one. A rule with `from.group` keeps matching, because the group is a label your own program gives the connection:

```json
{ "std::write": [{ "match": { "from.group": "daytona" }, "action": "approve" }] }
```

#### Example: an agent in a Daytona sandbox

Daytona gives each port of a sandbox a preview address. The plain one needs a token header. A signed one carries the token in its host name, so `connect` can use it as it is:

```ts
import { Daytona } from "@daytona/sdk"

const sandbox = await new Daytona().get(sandboxId)
// Valid for a day. Make a new one when it expires.
const { url } = await sandbox.getSignedPreviewUrl(8700, 24 * 3600)
```

In the sandbox, serve the agent for the name Daytona's proxy sends:

```bash
agency listen hawk.agency --policy policy.json --keys keys.json \
  --port 8700 --host 0.0.0.0 --allowed-host localhost
```

On your machine, connect to the signed address. It is made in TypeScript, so hand it to your Agency program, for example as an argument to the node you run. It is `https://`, so the key may go without `allowHttp`:

```ts
node main(url: string, key: string) {
  const hawk = connect(url, name: "perry", key: key, scopes: ["parent"], groups: ["daytona"])?
  // ...call hawk's tools, or chat with it
}
```

In a test, Daytona's proxy passed each line on within half a second of the agent writing it, and held a reply open for more than five minutes.
