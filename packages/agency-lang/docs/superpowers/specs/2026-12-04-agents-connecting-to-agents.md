# Agents connecting to agents

Written 2026-12-04. The plan is
`docs/superpowers/plans/2026-12-04-agents-connecting-to-agents.md`, and
this spec was edited to match it. The offering side is built, and
`docs/dev/hosting/agent-connections.md` describes it. The section "Later:
asking the owner" is not built.

This spec covers one agent calling another agent's tools and chatting with
it. Background jobs are a separate track
(`docs/superpowers/specs/2026-11-19-jobs-interface-design.md`). This spec
does not depend on that one, and the last section says where the two may
meet later.

Paths are relative to `packages/agency-lang`. Every new name in this spec
is a proposal.

## The goal, in one example

Two agents belong to the same person. Perry is a coding agent on a laptop.
BMO runs on an iPad in the kitchen and manages the house. The two machines
reach each other over Tailscale.

The person asks Perry how many workouts they did this week. Perry does not
have that data. BMO does.

BMO's program says what it offers:

```agency
import { Caller } from "std::connect"

def offered(caller: Caller): any[] {
  if (caller.name == "perry") {
    return [getWorkouts, getGroceryList]
  }
  return [getGroceryList]
}

public node tools(caller: Caller) {
  return offered(caller)
}

public node chat(caller: Caller, message: string) {
  return llm(message, tools: offered(caller))
}
```

Perry's program connects and uses one of BMO's tools:

```agency
import { connect, tool } from "std::connect"

node main() {
  const bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry")?
  const getWorkouts = tool(bmo, "getWorkouts")?

  // Call the tool directly.
  const week = getWorkouts(dateRange: 7d)

  // Or give it to a model.
  return llm("How many workouts did I do this week?", tools: [getWorkouts])
}
```

What happens, in order:

1. `connect` raises an interrupt on Perry's side. The person, or a policy
   rule, approves connecting to that address.
2. BMO receives the request and raises an interrupt of its own. BMO's
   screen shows "perry wants to connect", and the person approves.
3. `connect` asks BMO which tools it offers Perry and keeps the list on
   the connection. Nothing is added to any model's context.
4. `tool` returns the `getWorkouts` tool, or a failure if BMO does not
   offer one by that name. Perry's program passes it to `llm`. That one tool
   is now in the model's context, and BMO's other tools are not.
5. The model calls it. BMO runs `getWorkouts` in a fresh run. Any
   interrupt it raises is answered on BMO's side.
6. The result comes back to Perry as the tool's result.

## What exists today

**`agency serve http`** turns a compiled program into a web server
(`docs/dev/hosting/how-hosted-serving-works.md`). It has four routes:
`/list`, `/function/<name>`, `/node/<name>`, and `/resume`. Three things
about it do not fit this feature.

- It serves everything marked `export`. That keyword also means "another
  file may import this", so a function can become callable from outside
  as a side effect of code organization. The owner decided on 2026-12-04
  not to copy this.
- A node that pauses on an interrupt returns its checkpoint to the caller.
  The checkpoint holds the program's variables, and it is not signed. The
  doc says the interrupt loop "should stay between statelog and a client
  the developer trusts". A stranger's agent is not that.
- It has one API key and one answer for every caller.

The parts worth reusing are the request listener and its checks
(`lib/serve/http/security.ts`), the way a compiled module's functions are
found (`lib/serve/discovery.ts`), and the per-call policy
(`InvocationOptions.policy` in `lib/runtime/invocationOptions.ts`).

**Functions are values.** A function can be stored in an object, called
from there with named arguments, and passed to `llm` in a `tools` array.
This runs today:

```agency
const conn = { tools: { greet: greet } }
conn.tools.greet(name: "Ada")
llm("Say hello to Ada.", tools: [conn.tools.greet])
```

**Created tools.** `createTool` in `lib/runtime/createdTool.ts` builds a
callable from a name, a description, a JSON Schema, and a function that
does the work. `learn` in `std::agency` uses it
(`docs/dev/stdlib/agency-function-tools.md`).

**State isolation.** Each call into a served program is its own run with
its own copy of every global (`docs/site/guide/state-isolation.md`). A
hundred callers get a hundred runs.

**Seeding a thread.** `agency run --messages <file>` puts a list of
messages on a program's first thread before it starts (`seedFirstThread`,
called from `lib/runtime/node.ts`).

**MCP tools** are already built into callable tools from a name, a
description, and a JSON Schema (`packages/mcp/src/toolAdapter.ts`). A tool
from another agent has the same three pieces.

## Decisions already made

These come from the design discussions of 2026-11-14 and 2026-12-04.

1. The model is function calls. An agent offers tools, and other agents
   call them.
2. A call that leaves the process raises an effect on the caller's side.
3. What an agent receives from another agent is untrusted text. It never
   carries authority.
4. The offering side answers the interrupts its own tools raise. The
   caller has no say and is not shown them.
5. An agent's offered tools can differ by caller.
6. Connecting to an agent adds no tools to anyone's context. A program
   picks the tools it gives a model.
7. The caller waits on an open connection. There are no tickets and no
   polling in this version.
8. The transport is HTTP first. The messages are designed so another
   carrier can be added later.
9. MCP and A2A are not used. Neither can carry "this call is paused until
   my owner approves it" in the way Agency's interrupts need.
10. One agent does not send code for the other to run.
11. Serving a program must not require the `agency` command line. A
    TypeScript app with a compiled agent behind it has to work, because
    that is what Perry and BMO are.

## The design

### 1. `public` marks what an agent offers

```agency
public node tools(caller: Caller) {
  return offered(caller)
}

public node chat(caller: Caller, message: string) {
  return llm(message, tools: offered(caller))
}
```

`public` is a new modifier on a node, parsed like `destructive` and
`handoff` on a function. A `public` node is an entry point another agent
can reach. Nothing else in the program is reachable.

Two public nodes have a meaning in this version:

- **`tools`** takes the caller and returns an array of functions. These
  are the tools this caller may call. The array can hold functions from
  the standard library, such as `read`, with no wrapper.
- **`chat`** takes the caller and a message, and returns a reply. It is
  optional.

A node named `tools` or `chat` with no `public` in front is an ordinary
node, so a program cannot offer something by accident through its name. A
`public` node with any other name is a compile error in this version.

The type checker checks each one's parameters: `tools(caller: Caller)`
and `chat(caller: Caller, message: string)`.

`Caller` is a type in `std::connect`:

```agency
type Caller = {
  name: string;        // what the caller said it is called
  verified: boolean;   // true when the caller proved the name with a key
  address: string      // where the request came from
}
```

### 2. Opening an agent for connections

An agent is open when its program has a `public` node and something is
serving it. There are two ways to serve it.

From the command line:

```
agency serve agent bmo.agency --port 8700 --host 100.101.102.103 --allowed-host bmo.my-tailnet.ts.net
```

From a TypeScript app:

```ts
import { createAgentHandler } from "agency-lang/serve";

const handler = await createAgentHandler("/path/to/bmo.js", { policy, keys });
```

`createAgentHandler` sits beside `createServeHandler`
(`lib/serve/createServeHandler.ts`). It takes a request and returns a
status and a body. BMO's app calls it from its own web server.

The compiler writes the names of a program's public nodes into the
compiled file, and `createAgentHandler` reads them from there. An app has
only the compiled file, and a list it typed by hand would let it serve a
node that has no `public` in front.

### 3. The messages

There are five. Over HTTP each one is a route.

| Message | Route | What it does |
| --- | --- | --- |
| Connect | `POST /connect` | Asks to connect. Returns a connection id and a secret. |
| List | `GET /tools` | Returns the name and description of each tool offered to this caller. |
| Describe | `GET /tools/<name>` | Returns one tool's full description. |
| Call | `POST /call/<tool>` | Runs one tool and returns its result. |
| Chat | `POST /chat` | Sends one message and returns the reply. |

Every message but Connect carries the connection's id and secret. A
request without a valid pair is refused.

The messages are their own format, with a version number in the Connect
reply. They share no type with the runtime, because two connected agents
can run different versions of agency-lang.

A later carrier, such as a Unix socket, would carry the same five
messages.

### 4. Connecting

```agency
const bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry")
```

`connect` returns a `Result<Connection>`:

```agency
type Connection = {
  address: string;
  id: string;
  offered: OfferedTool[]
}

type OfferedTool = {
  name: string;
  description: string
}
```

A `Connection` is plain data, and it is saved in checkpoints like any
other value.

The connection's secret is kept on the run and not in the `Connection`
value, the way a job's token is kept off its handle
(`docs/dev/stdlib/jobs.md`, "The token"). Agency code never sees it.

**On the caller's side,** `connect` raises `std::connect` with the address
and the name in its data. A handler or a policy rule can approve one
address and reject another. `connect` is an ordinary function, so an agent
can be given it as a tool. A person who tells their agent "look for agents
on these ports" approves or rejects each address the agent tries.

**On the offering side,** the incoming request is checked against the
serving policy under the name `std::incomingConnection`, with the caller
as its data. No run exists when the request arrives, so this is a check
of the policy as data and not a raised interrupt. No `handle` block sees
it. A rule approves or rejects it by the caller's name, address, or
`verified` flag. With no matching rule the connection is refused.

`connect` returns a failure when the address cannot be reached, when the
other side is not an Agency agent, and when the other side refuses. The
failure for a refusal says only that the agent declined.

**Proving a name.** A caller's name is only what it claims. The offering
side may hold a list of keys, one per known caller. A caller that sends
a matching key gets `verified: true`. Any other caller gets
`verified: false`. `offered(caller)` in the example above should check `caller.verified`
before it trusts `caller.name`.

### 5. The tools on a connection

```agency
const bmo = connect("http://bmo.my-tailnet.ts.net:8700", name: "perry")?

const getWorkouts = tool(bmo, "getWorkouts")?
getWorkouts(dateRange: 7d)
llm("How many workouts did I do this week?", tools: [getWorkouts])

const chat = tool(bmo, "chat")?
chat(message: "Is the oven still on?")
```

`tool(connection, name)` returns a `Result`. On success the value is a
callable, which can be called directly or passed to `llm`. When the other
agent does not offer a tool by that name, the result is a failure such as
"bmo does not offer a tool named getWorkouts". The `?` operator returns
that failure from the enclosing function, as it does for any `Result`.

The chat endpoint is reached the same way, under the name `chat`. Its
callable takes a `message`. An offering agent whose `tools` node returns a
function named `chat` is refused when it is served, so the name can mean
only one thing.

`connect` sends one List message. The offering side runs its `tools` node
with this caller, in a fresh run, and replies with each function's name
and description. Those go on the connection as `offered`.

`tool` sends a Describe message for the one name it was asked for. The
reply has that tool's parameter schema and markers. `tool` builds a
callable from it, and the callable's body sends a Call message. A
connection holds no tool descriptions, so a checkpoint of the calling
program does not carry the other agent's whole tool list.

There is no separate step to learn a tool. A model sees only the tools the
program passes to `llm`. Connecting to an agent with fifty tools adds
nothing to a model's context until the program picks some. This is how the
design avoids the context cost people report with MCP servers.

A program that wants a model to choose can show it the names and
descriptions as text, then get the ones it picks:

```agency
for (offer in bmo.offered) {
  print(offer.name + ": " + offer.description)
}
```

`bmo.offered` is the list as it was when `connect` ran. The offering side
checks every call against its `tools` node again (section 6), so a tool
that BMO has since stopped offering fails when it is called.

### 6. Calling a tool

Each call to one of these tools raises `std::agentCall` on the caller's
side. Its data has the address, the tool's name, and the arguments. A rule
can approve calls to one agent and ask about calls to another.

On the offering side, each call is a fresh run:

1. The `tools` node runs with this caller.
2. The named tool is looked up in the array it returned. A name that is
   not in the array is refused, even when the program has a function of
   that name.
3. The tool runs with the arguments sent.

Step 2 means a caller can only ever run what `tools` returns for it at
that moment.

The result comes back as the call's result. A failure comes back
as a failure. The offering side sends the failure's message and nothing
else about the error.

### 7. Interrupts on the offering side

A tool BMO offers may raise an interrupt. `getWorkouts` might read a file,
which raises `std::read`.

The run is started with the serving policy as its outermost handler,
through `InvocationOptions.policy`. So:

- A rule that approves the interrupt settles it. The caller never knows it
  was raised.
- A rule that rejects it makes the tool fail.
- An interrupt nobody answers is rejected, as `agency run` rejects one
  with no approval flags. A served function call runs one time and cannot
  pause to ask.

For a rejected interrupt the caller gets one sentence, "The call was not
approved." The caller is never sent the interrupt, its
data, or a checkpoint.

One policy applies to every caller in this version. What differs by caller
is the list of tools.

A call waits at most ten minutes. When the limit passes, the caller's tool
returns a failure.

#### Later: asking the owner

This part is not built. The goal: an interrupt that no rule and no handler
in the program settles is shown to the owner of the offering agent, and
the caller's request stays open until the owner answers.

- **`agency serve agent --interactive`** would show the approval prompt
  that `agency run --interactive` shows, in the terminal the server runs
  in, one prompt at a time.
- **A TypeScript app** would be handed each question and show it in its
  own way. BMO would show an alert.
- An incoming connection that no rule settles would be asked about the
  same way, and the prompt would say when a caller's name is unproven.

The mechanism is not chosen. A served function cannot pause, and no
handler sees another handler's verdict, so an outermost handler that asks
would ask about every interrupt. The plan's Task 9 is the experiment that
picks one.

### 8. Chat

```agency
public node chat(caller: Caller, message: string) {
  return llm(message, tools: offered(caller))
}
```

The offering side keeps each connection's conversation. The caller sends
only the new message.

For each Chat message, the offering side:

1. Starts a fresh run of `chat`.
2. Puts the saved conversation on the run's first thread, the way
   `--messages` seeds a thread.
3. Runs the node.
4. Saves the thread as the connection's new conversation.

Only one Chat runs at a time on a connection. A second one that arrives
while the first is still running is refused, so two overlapping messages
cannot erase each other's turn.

The caller never sends earlier messages, so it has no way to forge what
the offering side said before. This is the handshake from the owner's
write-up: the two sides agree on a connection id, and the offering side's
own copy of the history is the one that counts.

The conversation is stored with the connection, in a private folder under
the agency home, `connections/<id>/`. A TypeScript app can supply its own
store.

### 9. Calling back

```agency
const bmo = connect(
  "http://bmo.my-tailnet.ts.net:8700",
  name: "perry",
  callback: "http://laptop.my-tailnet.ts.net:8701",
)
```

`callback` is optional. It is an address where the caller is itself open
for connections. The offering side saves it with the connection and shows
it to its program as `caller.callback`, which is `null` when none was
given.

To call back, BMO's program connects to that address:

```agency
const perry = connect(caller.callback, name: "bmo")?
```

This is an ordinary connection in the other direction. It raises
`std::connect` on BMO's side and `std::incomingConnection` on Perry's
side, and Perry's `tools` node decides what BMO may call. The callback
adds no second mechanism.

The Connect message for a callback names the connection it answers.
Perry's prompt can then say "bmo is calling back on the connection you
opened".

## Interrupts, checkpoints, and isolation

- **The effects.** `std::connect` and `std::agentCall` are raised on the
  caller's side. `std::incomingConnection` is raised on the offering side.
  None is in an effect set in `stdlib/effectSets.agency`, so no existing
  "approve this group" rule approves talking to another agent.
- **Handlers.** A handler around `connect` or around a call to a connection's tool
  is asked, like a handler around any call. Handlers do not cross the
  connection in either direction. The caller's handlers never hear the
  offering side's interrupts, and the offering side's never hear the
  caller's.
- **Checkpoints.** A `Connection` is saved like any value. What `tool`
  returns is a callable, and it has to be restored the way a learned tool
  is.
  "Not checked yet" lists this. The
  connection's secret is run state that Agency code cannot read. A run
  resumed in another process can use the connection again. A checkpoint
  that someone edited to hold a different connection id is refused,
  because the id and the secret no longer match.
- **A caller paused mid-call.** If the caller's run is restored to a point
  before a call returned, it sends the call again. The offering side runs
  the tool again. The List message carries each tool's `destructive` and
  `idempotent` markers, as `/list` does today, so the caller can tell
  which tools are unsafe to send twice.
- **Isolation.** Every List, Call, and Chat is its own run on the offering
  side. Two callers never share globals. Two calls from one caller do not
  either.
- **Untrusted text.** A tool's result and a chat reply are text from
  another agent. They reach the caller's model as a tool result, never as
  a system or user message.

## Working with terminal multiplexers

Rex (https://www.superlogical.com/rex) and Herdr run several agents in
panes and show each one's state. This protocol runs between processes over
HTTP, so it works the same in a pane, in an app, or with no terminal. It
needs nothing from the multiplexer.

One connection point is worth building later. Rex reads a program's state
from an escape sequence, with `blocked` and a kind such as `permission`.
`agency agent` already reports `idle`, `working`, and `blocked` to Herdr
(`docs/dev/agents/herdr.md`). An agent that is serving and has a caller
waiting on its owner should report `blocked`, so the multiplexer can show
the person which pane needs them. That is a small addition to the status
reporter and is outside this spec.

## What this does not cover

- Reaching a run that is already in progress. Each message starts a fresh
  run.
- Tickets, polling, and calls that outlast a connection.
- A policy that differs by caller.
- Discovery. A caller has to be given an address.
- MCP and A2A, in either direction.
- One agent sending code for the other to run.
- Encryption. Tailscale encrypts the traffic in the BMO example. Over
  plain HTTP on an open network, the connection's secret travels in the
  clear.
- Adding a connection's tools to `agency agent`'s tool list during a
  session.
- Opening for connections from inside a running program. Something
  outside the run serves it.

## Where this may meet background jobs

BMO's tool can start a job and return at once. The caller asks about the
job in a later call, which is a fresh run. Today a run can read or stop
only a job it holds (`docs/dev/stdlib/jobs.md`, "The jobs a run holds"),
and a fresh run holds none. The jobs track has to say how a job is handed
from one run to the next. This spec leaves that alone.

## Needs the owner's decision

1. **Only `tools` and `chat` may be `public`.** The other choice is to let
   any `public` node be called by name. That is more flexible, and it
   brings back a fixed list that cannot differ by caller.
2. **Keys for proving a name.** Section 4 makes them optional. Without a
   key, a caller's name is a claim the owner sees at the connection
   prompt.
3. **One policy for every caller.** Section 7. A policy per caller is the
   next step if the tool list alone is not enough control.
4. **`connect` fetches the tool list.** Section 5. This costs one extra
   request and one run of the other agent's `tools` node at connect time,
   whether or not the program uses any tool.
5. **The ten-minute limit on a call.**
6. **The command's name,** `agency serve agent`, and the module's name,
   `std::connect`.

## Not checked yet

- Whether `createTool` can build a connection's tool as it stands. It
  needs a registered Agency function as the body.
- Whether a connection's tool restores from a checkpoint, both as a value
  in a variable and inside an `llm` call. The dev doc says an MCP tool
  restores as a stub inside an `llm` call.
- Whether a function in the array `tools` returns can be described as a
  JSON Schema from the serving side without running it in a child, as
  `learn`'s metadata node does today.
- Whether the HTTP listener's rule against binding to a non-loopback
  address with no API key (`enforceNoKeyOnNonLoopback`) should apply here.
  The connection interrupt and the per-connection secret do the same job.
- Whether the `agency serve agent` prompt can share the terminal with the
  server's own log lines.
- How long a connection and its conversation are kept, and what removes
  them.
