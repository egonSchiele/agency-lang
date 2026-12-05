# Architecture review: agents connecting to agents

Reviewed 2026-12-04. The plan is
`2026-12-04-agents-connecting-to-agents.md`, beside this file. The spec is
`docs/superpowers/specs/2026-12-04-agents-connecting-to-agents.md`.

The plan is not changed by this review. Each finding ends with what I
would change, for the owner to accept or decline.

## Summary

The plan keeps most of its new code in two places, `lib/serve/agent/` and
`stdlib/connect.agency`, and that part is well contained. Three things
reach outside those places, and they carry most of the long-term cost:

1. A new reserved word in the language, `public`.
2. A new field in every checkpoint, `heldConnections`, which holds a
   secret and every offered tool's schema.
3. A wire format that is defined as an internal runtime type.

Findings 1, 2, and 3 below are about these. I would act on all three
before building.

## What the plan touches that many programs depend on

| Thing | What the plan does to it | Who is affected |
| --- | --- | --- |
| The language's reserved words | Adds `public` | Any program with a variable, parameter, or function named `public` stops compiling |
| The checkpoint format | Adds `heldConnections` | Every checkpoint, trace, and saved session of a run that connected |
| `InvocationOptions`, exported from `agency-lang/serve` | Adds `messages` | Hosts that build this value, such as statelog. Additive, so nothing breaks |
| `lib/serve/public.ts` | Exports `createAgentHandler` | Additive |
| The `agency serve` command | Adds a third subcommand | Additive |
| The handler chain | An incoming connection is decided outside it | See finding 4 |

`learn`, `agency serve http`, `agency serve mcp`, and the interrupt runtime
are not changed.

## Effort and impact, by task

| Task | Effort | Impact | Verdict |
| --- | --- | --- | --- |
| 1. `public` modifier | Medium. Parser, AST, symbol table, type checker, formatter, and a reserved word | Needed only to say which node is the tool list | Replaceable. Finding 1 |
| 2. Connection store | Small | Required | Keep |
| 3. Handler: Connect, List, Call | Large | The feature | Keep |
| 4. Chat | Medium. Touches `InvocationOptions` and `node.ts`, with one unknown | The owner called chat optional | Keep, and move later. Finding 5 |
| 5. `serve agent`, docs | Small | Required | Keep |
| 6. `connect`, held connections | Medium. Changes the checkpoint | Required | Keep, with a smaller held record. Finding 2 |
| 7. `tool` | Medium | The feature | Keep |
| 8. Callback | Small, except `answers` | The owner asked for it | Keep. Drop `answers`. Finding 6 |
| 9, 10. Asking the owner | Large and uncertain | High for the "mystery agent" case, none for Perry and BMO with rules | Keep as the last PR, as planned |

No task is both high effort and low impact. Task 1 is the closest.

## Findings

### 1. The `public` keyword can be replaced by naming the node when serving

The keyword exists to answer one worry: a program should not offer
something by accident because a node happens to be named `tools`.

Naming the node at the place the program is served answers the same
worry with no language change:

```
agency serve agent bmo.agency --tools offered --chat talk
```

```ts
createAgentHandler("/path/to/bmo.js", { toolsNode: "offered", chatNode: "talk", policy });
```

Nothing is offered unless the person serving the program names it. The
node can have any name. A program cannot be opened by accident, because
opening it takes a command that names the node.

What this removes: Task 1 entirely, the reserved word, the two type
checker diagnostics, and the formatter change. The parameter check moves
to `createAgentHandler`, which already fails when the `tools` node is
missing.

What it costs: reading `bmo.agency` alone no longer shows what is offered.
You have to look at how it is served. The keyword puts that fact in the
source file.

This still meets the goal. It is a different answer to "how does an agent
say what it offers", which the owner discussed at length and leaned
toward a keyword for. I am raising it once because the keyword is the
only part of this plan that every Agency program pays for.

If the keyword stays, Task 1 needs one more test: a program with a
variable named `public`. Adding a word to the reserved list near
`lib/parsers/parsers.ts:272` breaks that program, and the plan's test
covers only `publicKey`.

### 2. A held connection should not carry every tool's schema

Task 6 puts this on the run and in every checkpoint:

```ts
type HeldConnection = {
  id: string; address: string; secret: string; callLimitMs: number;
  definitions: CreatedToolDefinition[];
  chat: boolean;
};
```

A trace writes a checkpoint for every step
(`docs/dev/runtime/trace.md`). An agent that offers fifty tools puts fifty
JSON Schemas in every one of them. The owner's reason for this design was
to stop other agents' tools from bloating things. This moves the bloat
from the model's context into the checkpoint.

Change: hold only `id`, `address`, `secret`, and `callLimitMs`. `tool`
asks the other agent for the one definition it needs, with
`GET /tools/<name>`. That is one more route and one request for each
`tool` call. It also means `tool` reports "not offered" from the other
agent's current list and not from a list taken at connect time.

The names and descriptions stay on the `Connection` value as `offered`,
as the spec says. Those are short.

The same checkpoint field holds the connection's secret. A job's token is
kept the same way, and `docs/dev/stdlib/jobs.md` says a server that does
not sign checkpoints hands them to its clients. So a program served with
`agency serve http` that connects to another agent gives that
connection's secret to its own callers. The dev doc in Task 5 should say
this in one sentence.

### 3. The wire format should be its own type

Task 3 says:

> `OfferedToolDefinition` is `CreatedToolDefinition` from
> `lib/runtime/createdTool.ts`.

`CreatedToolDefinition` is an internal type built from `FuncParam` and
`ToolMarkers`. Two connected agents can run different versions of
agency-lang. Perry on a laptop and BMO on an iPad will. If someone adds a
field to `FuncParam` for an unrelated reason, the format two agents speak
changes without anyone deciding it should.

This is a case where sharing the type ties together two things that
should move separately. Change: `lib/serve/agent/messages.ts` defines the
wire shape as its own zod schema, with the fields it needs and nothing
else. One function converts a described function to the wire shape, and
one converts the wire shape to what `createTool` takes. The `agency: 1`
field in the Connect reply is then a real protocol version, and a caller
that receives a higher number returns a failure that says so.

The call's reply shape, `{ success, value }` or `{ success, error }`, is
the one `agency serve http` uses. That is fine to share as a shape, and
it should also be stated in `messages.ts` and not imported from the HTTP
adapter.

### 4. An effect that is never raised is a new kind of thing

The plan declares `std::incomingConnection` as an effect and then never
raises it. The handler checks a record against the policy as data.

To a user it looks like every other effect: `agency effects` lists it,
and a policy file names it. But a `handle` block can never see it, and
the rule "every handler in the chain is consulted" does not apply to it.
Today an effect always means "something a handler can answer". This would
be the first exception.

Two ways to remove the exception:

- **Make it a real raise.** `std::connect` exports a small function that
  raises the interrupt, and the handler runs it with
  `__invokeFunctionForServe` under the serving policy. I did not check
  whether the handler can reach a stdlib function this way.
- **Stop calling it an effect.** The serving policy file gets rules for
  it under the same name, and the docs say plainly that this name is
  checked when a connection arrives and is not an interrupt.

The plan as written is the second option without the plain statement. I
would keep the plan's mechanism for PR 1, because it is small, and put
that statement in the dev doc and in the effect's doc comment. PR 3 has
to revisit this anyway, since asking the owner about a connection needs
somewhere to ask from.

### 5. Chat should come after the calling side

PR 1 ends with something only a hand-written HTTP request can use. The
first thing a person can use from Agency code arrives with PR 2.

Chat is the one task in PR 1 that changes the runtime outside
`lib/serve/agent/`, and it has an unknown: where a node run's result
exposes its messages. The owner's write-up calls the chat endpoint
optional.

Change: move Task 4 to the end of PR 2. PR 1 becomes Tasks 1, 2, 3, and
5, all inside the new folders apart from the keyword. `tool(other,
"chat")` in Task 7 then lands together with the thing it calls.

There is a smaller version of chat that I am not recommending, and I am
naming it so the choice is visible. Chat could be an ordinary offered
tool with no saved history, where each message stands alone. That removes
Task 4, the `messages` option, and message storage. It also removes
multi-turn conversation between agents, which is what the handshake in
the owner's write-up was for. **That would meet a smaller goal than the
one agreed.**

### 6. Parameters with no user yet

- **`answers` on `connect`** (Task 8). It carries the id of the
  connection a callback answers, so a prompt can say "bmo is calling
  back". No prompt exists until PR 3. Drop it from PR 2, and add it in
  PR 3 if the prompt needs it.
- **`callLimit` on `connect`.** Keep the ten-minute constant and add the
  parameter when a call needs a different limit.

`key` stays. Without it a caller's name is only a claim, and a tool list
that differs by caller would protect nothing.

### 7. Code and types to reuse

- **Three lists that survive a restore.** `mergeHeldConnections` is the
  third thing on the context with "keep what the run has, add what the
  checkpoint has", after `spawnCount` and `mergeHeldJobs`. With the
  smaller record from finding 2, the function is a few lines, and a
  shared helper is not worth it yet. A fourth should prompt one.
- **Comparing a secret.** Task 2 says to compare in constant time "as
  `checkAuth` does". `constantTimeStringEqual` in
  `lib/serve/http/auth.ts` is not exported. Export it and call it. Do not
  write a second one.
- **Writing a record whole.** Task 2 points at `jobRecord.ts` for the
  write-then-rename pattern. Check whether that write is a function the
  store can call. If it is tied to the job's schema, the connection store
  needs its own, and that is acceptable.
- **`OfferedTool`.** Before adding this Agency type, check what `describe`
  in `std::agency` returns for a module's exports. If it already has a
  name-and-description type, use it.
- **`Caller` in two languages.** The type is declared in
  `stdlib/connect.agency` and used in TypeScript by the store and the
  handler. State which one is the source and derive the other, so the two
  cannot drift.

### 8. Concepts a user has to learn

For someone calling another agent: `connect`, `tool`, and two effects to
write rules for. That is small, and it matches things they know. A
`Connection` is plain data with its secret kept on the run, which is how
a `JobHandle` works.

For someone offering an agent: the `tools` node, the optional `chat`
node, a `Caller`, the serving policy, and a keys file. The keys file is
the one new idea with no relative in the codebase. `agency serve http`
has `--api-key` for one key. The keys file is that idea with a name on
each key, and the docs should introduce it that way.

### 9. Size of the docs and tests

- One dev doc for a new subsystem is the right amount.
- User-facing: one section in `docs/site/cli/serve.md` and a generated
  stdlib page. Nothing goes in the guide yet, which fits a feature with
  one user.
- Tests: two tests start real processes or open real ports, and the rest
  run in process. That is proportionate.

## Is there a much cheaper way to the same goal?

I looked for one and did not find one that keeps the owner's decisions.

- **Use `agency serve http` as the offering side and write only a
  client.** This is the cheapest path. It was ruled out for two reasons
  that still hold: it serves everything marked `export`, and it hands a
  paused run's checkpoint to the caller.
- **Use MCP.** `agency serve mcp` and the `mcp()` client exist. The owner
  ruled it out, and it cannot carry a tool list that differs by caller
  without its own work.

What the plan can do is shrink at the edges, which is what findings 1, 2,
5, and 6 propose. Together they remove one task, one reserved word, two
parameters, and most of what a checkpoint would carry. None of them
changes what the feature does for Perry and BMO.

## What I would change, in order

1. Give the wire format its own schema and a version (finding 3).
2. Hold only the id, address, secret, and limit for a connection, and
   fetch a tool's definition when `tool` asks (finding 2).
3. Decide between the keyword and naming the node when serving
   (finding 1). This is the owner's call.
4. Move Chat to the end of PR 2 (finding 5).
5. Drop `answers` and `callLimit` for now (finding 6).
6. State in the docs that `std::incomingConnection` is checked as data
   and is not an interrupt (finding 4).
7. Apply the reuse points in finding 7 while building.
