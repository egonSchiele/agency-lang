# Caller tools in connected agents

Let a connected agent call functions its caller lends it, and carry on with their results. The caller opens every request, so it needs no listener of its own.

```agency
// Perry, the caller
const pixelPool = connect(address, callerTools: [showWidget.partial(chatId: currentChat)])?
const generate = tool(pixelPool, "generateImage")?
return generate(prompt: "A cabin in the mountains")
```

```agency
// PixelPool, the serving agent
def generateImage(caller: Caller, prompt: string): Result<string> {
  const show = callerTool(caller, "showWidget", schema(ShowArgs), schema(string))?
  const id = show(name: "progress", data: { progress: 0 })?
  return generate(prompt)
}
```

The design spec was never committed. What was built is described in [Agent connections: Caller tools](../../dev/hosting/agent-connections.md#caller-tools). · Approved with the decisions below · Paths are relative to `packages/agency-lang`.

## Decisions made in review

These replace what the spec says where the two differ.

1. **No `parent` in this release.** `connect` fails when it is given both `callerTools` and `scopes: ["parent"]`. The serving side refuses the same pair: it takes no caller tools on a connection that holds `parent`, and grants no `parent` to a connection that has caller tools.
2. **The name is "caller tools".** `connect(address, callerTools: [...])`, `caller.tools`, `callerTool(caller, name)`, `POST /caller-tools`, `POST /caller-tool-answers`. "Offered" keeps its one meaning: what the serving agent gives the caller.
3. **The proxy is plain Agency code.** It is one `raise std::callerTool(...)`. Nothing in `lib/runtime/interrupts.ts` changes, and no interrupt is raised from TypeScript.
4. **The policy decides where the raise goes.** With no rule for `std::callerTool`, nobody answers it, the run pauses, and the request goes to the caller. A policy that approves `"*"` approves the raise too, and the caller is not asked. Such a policy adds `{ "std::callerTool": [{ "action": "propagate" }] }`. The proxy returns a failure that names this rule when it is approved with something that is not the caller's answer.
5. **The loop on the calling side is plain Agency code.** `_callAgentTool` runs a `while` loop, and a `fork` with `shared: true` runs the requested functions. The compiler makes both resumable, so there is no hand-written state in a frame.
6. **Each caller tool runs in a new empty thread,** so a bare `llm()` in one does not start from the caller's conversation.
7. **Private return schemas change code fingerprints.** Accepted. The changelog says that a run paused before the upgrade may refuse to resume.
8. **The limit on paused runs is one option, `pausedRunLimit`, with a default of 100.** It was a constant of 8. One more than the limit still takes the place of the oldest.
9. **A new Chat still takes the place of a paused chat turn,** including one that waits on a caller tool.

## Implementation outline

- **Return schemas for private defs** (half a day, medium impact). Needed so a caller can lend a function without exporting it.
- **Wire messages and the client requests** (1 day, high). Register caller tools, read a reply that asks for them, post their results.
- **The calling side** (1–2 days, high). Keep the functions on the held connection. Run requested functions in `_callAgentTool`. Test a function that pauses, with a restore in between.
- **The serving side** (2–3 days, high). Store descriptions on the connection. Give the program `caller.tools` and `callerTool`. Sort a pause into the owner's interrupts and the caller's requests, store it, and resume it once on the answers.
- **End-to-end tests and docs** (1–2 days, high). Two compiled programs over a loopback listener.

Rough total: **6–9 days**. One pull request, based on main.

## Key decisions

### 1. What crosses the wire

```
POST /caller-tools          { tools: [ wire tool + optional `returns` schema ] }   →   204
POST /call/<tool>           →   { callerTools: { call, requests: [{ id, tool, args }] } }   or the ordinary reply
POST /caller-tool-answers   { call, answers: [{ id, result }] }   →   the same two replies
```

`result` is `{ ok: true, value }` or `{ ok: false, error, rejected }`.

- An agent built before this feature answers `POST /caller-tools` with a 404, and `connect` then fails with one sentence. This is how scopes are negotiated. `PROTOCOL_VERSION` stays at 1, and Connect's request and reply do not change.
- A connection registers its caller tools once. A second registration gets a 409.
- A caller with no caller tools sends exactly the requests it sends today.
- Only names, descriptions, parameter schemas, markers and the return schema are sent. Bound arguments and code never are.

### 2. The calling side

`connect` describes each function, registers the descriptions before List, and keeps the functions on the held connection. The held connection is saved in every checkpoint, so its copy, schema, merge and restore paths all learn the new field, and the functions go through the function-reference reviver.

`_callAgentTool` then does this, in Agency code:

```
send the Call once
while the reply asks for caller tools:
    fork over the requests, sharing globals
        check the tool's name and arguments against the function itself
        run it in a new empty thread
    post one batch of results
return the final reply
```

- A request for a name the caller did not lend, or with arguments the function does not take, gets a failure as its result. The function does not run. The other requests of the batch still run.
- A reply with two requests of one id, or more than 64 requests, fails the call. So does a call that asks for more than 1,000 in total.
- The functions run under the handlers around the call to the remote tool. A handler around `connect` alone does not apply.
- A connection with no caller tools takes the code path it takes today.

### 3. The serving side

`callerTool(caller, name)` reads `caller.tools`, and builds a callable with `createTool` around this proxy:

```agency
export def _callCallerTool(toolName: string, returns: any, args: Record<string, any> = {}): Result {
  const answer = raise std::callerTool("Ask the caller to run ${toolName}?", { tool: toolName, args: args })
  return _callerToolResult(toolName, returns, answer)
}
```

With both schemas, `callerTool` first compares them with what the caller described, and fails when they differ. The comparison ignores descriptions and the order of keys. It keeps types, required fields and constraints. It also checks each returned value against the expected schema.

When a run pauses, `pausedCalls.ts` sorts its interrupts:

- An interrupt is a request for the caller when its effect is `std::callerTool`, it has no `from`, and its run serves a tool or a chat turn of a connection with caller tools. An interrupt with a `from` came from another agent or a child process, and goes the ordinary way.
- A request for a name the caller did not register is answered at once with a failure, and is never sent.
- Every other interrupt goes to the owner, by the rules of today. The caller's request stays open while the owner is asked. An owner's rejection drops a chat turn here, before anything is sent to the caller.
- The pause is then stored beside the connection with the owner's answers, and the reply carries only the caller's requests.

`POST /caller-tool-answers` checks the call id and that the answers name each waiting request exactly once, before it takes the pause. It resumes the run once, in the order of the original interrupts. The next pause goes through the same sorting. `POST /answers` never takes such a pause.

### 4. What is left out

- A caller that holds `parent`.
- A total limit on bytes. The existing limits on a reply apply.
- Expected functions, child processes, deferred calls and job notifications.

## Risks

- **A function that pauses on the caller.** The serving run stays stored while the caller's own run pauses. The test restores the caller in a fresh runtime, checks that a handler can still reject, and counts calls to show nothing ran twice.
- **A lost reply.** When the reply to posted answers is lost, the call fails and nothing is sent again. A side effect that already happened stays. Authors who need more use an idempotency key.
- **A model that calls `chat` twice in one reply.** The second Chat takes the place of a turn that waits on a caller tool, and the first call fails.
- **Disk.** Each paused run is a file with a checkpoint. `pausedRunLimit` caps how many one connection keeps.
- **Text from the caller.** `caller.tools` holds descriptions the caller wrote. A program that gives those tools to a model puts that text in its tool list.

## Expected files, largest changes first

| Files | Change |
| --- | --- |
| `lib/serve/agent/callerToolPauses.ts` (new), `pausedCalls.ts`, `agentHandler.ts`, `agentChat.ts` | Sorting a pause, storing it, the two routes |
| `tests/agency-js/connection-caller-tools/` (new), `lib/serve/agent/callerTools.integration.test.ts` (new) | End-to-end cases |
| `stdlib/connect.agency`, `lib/stdlib/connect.ts`, `lib/stdlib/callerTools.ts` (new) | `callerTools`, `callerTool`, the loop, the proxy |
| `lib/runtime/connections/messages.ts`, `agentClient.ts`, `heldConnections.ts`, `checkedArgs.ts` (new) | Wire shapes, requests, held functions, shared argument check |
| `lib/serve/agent/connectionStore.ts`, `scopes.ts`, `createAgentHandler.ts` | Stored descriptions, the pause record, `pausedRunLimit`, the `parent` refusal |
| `lib/runtime/state/checkpointStore.ts`, `context.ts`, `schemas.ts` | Held functions in a checkpoint |
| `lib/backends/typescriptBuilder.ts`, `returnSchema.test.ts` | Return schemas for private defs |
| `docs/site/guide/connecting-agents.md`, `docs/dev/hosting/agent-connections.md` | The two examples and the rules above |

## What was built differently

Four things came out differently from the outline above.

- **Lending raises an effect of its own.** The plan did not say what `connect` raises when it is given `callerTools`. It raises `std::connectWithCallerTools`, with the function names in its data. A rule saved for a plain `std::connect` to an address therefore does not approve lending that agent functions. This follows `std::connectWithScopes`, which exists for the same reason.
- **`callerTools` is typed `any[]`,** as `tools` is in `std::workflow`. A list of function types does not accept a function that takes arguments. Each entry is checked at run time: only a function the runtime built is lent.
- **A failure from a lent function is answered in Agency code.** A failure passed to a function as an argument skips that function's call, so `runCallerTool` reads the failure itself and calls `_callerToolRefused` with its message.
- **A child process's raise is told apart by a mark of its own.** The plan relied on `from`, and a child process's own raise has none. `surfacedFromChildProcess` now marks every interrupt a child hands back with `fromChildProcess`, and `sortPause` sends nothing that has the mark.
- **`listen` takes `pausedRunLimit` too.** `agency listen` has no flag for it yet.

`lib/runtime/state/checkpointStore.ts` and `schemas.ts` needed no change: the held connection's own schema carries the list, and `restoreState` in `context.ts` revives it.
