# A rejected MCP tool call becomes a rejection like any other (#508)

**Problem.** When a policy or a person rejects an MCP tool call, `gate()` in `lib/stdlib/mcpGate.ts` returns the sentence "The MCP call to s/echo was not approved by the policy.", and the tool loop treats that sentence as a successful result.

**Fix.** `gate()` returns the same failure a rejected Agency function returns, `runtimeFailure(reason, { rejected: true })`, which the tool loop already recognizes. The change is in agency-lang only. The `@agency-lang/mcp` package needs no release.

All paths are relative to `packages/agency-lang`.

## What happens today

I ran these with the v0.61.2 build, a scripted model, and a copy of the agent's fake MCP package. Its server is named `s` and its tool `echo`. `mcpGate.ts` and the tool loop are the same on main at `65e72ba34`. Each handler rejected with `reject("no thanks")`, and the model then made the identical call again.

An Agency function was rejected. The model read:

```
Tool call rejected: no thanks
Do not call this tool with the same arguments again; the call will not be executed.
```

and for the repeated call:

```
This exact call to nativeTool was already rejected and will not be executed. Do not retry it.
```

An MCP tool was rejected. The model read this, three times:

```
The MCP call to s/echo was not approved by the policy.
```

| | Agency function | MCP tool | Matters to a user? |
|---|---|---|---|
| The reason | The model reads it. | **It is lost.** A person who types "use the staging project" is never heard, and the model is told a policy refused. | Yes, most of all |
| Identical call again | Refused without asking. | Asks again. The person was asked three times before the repeat guard refused the fourth call. | Yes |
| Five rejections in a row with different arguments | The tool is removed for the rest of the `llm()` call. | Never removed. A sixth call asked again. | Yes |
| The agent's trace line | `✗ Tool failed`, with the reason | `✓ Tool finished`, with the sentence | Yes |
| `agency logs` | `interrupt rejected`, and the trace counts `1 rejected` | `completed`, and no count | Yes, when debugging |
| `onToolCallEnd` | A failure with `rejected: true` | A plain string | To programs with callbacks |
| Called directly from Agency code | A failure, so `isFailure(result)` is true | A plain string, which reads as success | Yes |
| Counts of past rejections and failures | The rejection count goes up. | Both counts go back to zero, as for a success. | Rarely |

These are the same for both kinds of tool:

- The handlers that are asked.
- Other tool calls in the same round still run.
- The turn does not stop.
- A resume does not run the rejected call again or repeat its message.

**When no handler answers.** An Agency function pauses the run so a person can answer. An MCP call does not pause. The model reads the "not approved by the policy" sentence and the run goes on, while the log shows the interrupt as `pending`. This happens in a TypeScript program or a served node that uses `std::mcp` with no handler. It also happens in the REPL of `agency agent`, which the first version of this plan got wrong; see "Found while building".

## Steps

1. **Return the rejection from `gate()`** (small effort, high impact). Approval stays the only branch that calls the server. A handler's rejection returns `runtimeFailure(response.value ?? "interrupt rejected", { rejected: true })`, the same expression the interrupt templates use.
2. **Give an unanswered call the same shape** (small effort, medium impact). It returns a rejection with the text the runtime already uses for a call that cannot pause: `Nobody approved "mcp::call", and this call cannot pause to ask.` That text comes from `nobodyToAsk` in `interrupts.ts`, which needs an `export`. `gate()` also logs `interruptResolved` with the outcome `rejected`. Without that event, the log shows the tool as "awaiting interrupt response" in a run that has moved on. `gate()` reads `currentRun()` on its first line, because `currentRun()` throws after an `await`.
3. **Widen one parameter type** (small effort, no behavior change). `mcpToolToAgencyFunction` accepts a function returning `Promise<string | ResultFailure>`. `McpCallTool` keeps `Promise<string>`, because the package exports it as `CallTool`. A function returning `Promise<string>` still fits, so the package compiles as it does now.
4. **Tests and docs** (medium effort). See below.

I tried steps 1 and 2 on a scratch copy of the build. The MCP tool then gave the same text as the Agency function in the rejection, repeat, and five-in-a-row cases, and the log showed `1 rejected` in both the rejected and the unanswered case. With a policy rule, the model read `Tool call rejected: A rule in the approval policy rejected this call.`

**A reason a person types reaches the model exactly as it does for an Agency function.** At a `cliPolicyHandler` prompt a person rejects with "use the staging project", and the model reads `Tool call rejected: The user rejected this call and wrote you this message:` with their text on the next line. A test types the same reason for an Agency function and for an MCP tool, and expects the two messages to be equal.

## Every caller of `gate()` and of the widened type

I checked that none of them treats the new failure as a successful string.

- **`gate()`** has two callers, both in `lib/stdlib/mcp.ts`: `_loadMcpToolsForServer` and `toServerState`. Each passes the gated function straight to `mcpToolToAgencyFunction` and never calls it. Every loader in `std::mcp` goes through one of the two: `_loadMcpTools`, `_loadMcpToolsWithStatus`, `_connectMcpServers`, `_mcpServerStates`, `_finishMcpLogin`, and `_reconnectMcpServer`.
- **`mcpToolToAgencyFunction`** has four callers:
  - The two above. It returns the result as it came. `AgencyFunction.invoke` passes a well-formed failure through unchanged.
  - `mcp()` in `packages/mcp/src/mcp.ts`. It passes the manager's own `callTool`, which returns strings and raises no interrupt, so it never sees the new failure.
  - `mcpShapedTool` in `lib/runtime/promptTestHelpers.ts`, a test helper that returns strings.
  - Tests: `lib/runtime/mcpTool.test.ts` and `packages/mcp/tests/mcp.integration.test.ts`. Both pass functions that return strings.
- **Who calls the finished tools.** In `agency agent`, `getMcpTools()` puts them in the coordinator's tool list, so only the tool loop calls them, and it checks for a rejected failure before anything else. The agent's trace (`lib/trace.agency`) checks for a failure and prints its text. The `/mcp` menu reads only their names and descriptions. A user's own program gets a failure, as from any Agency function.

## Decisions and trade-offs

- **Change what `gate()` returns, and keep it wrapping `callTool`.** The issue proposed building a separate Agency function. That is no longer needed: `mcpToolToAgencyFunction` now lives in agency-lang and passes a returned failure through unchanged.
- **Return a failure, though the loop also accepts the raw `reject(...)` value.** Agency code that calls the tool directly can then use `isFailure`. The raw value is a plain object to that code, so the rejection would still look like success.
- **Do not use `_raiseOrRefuse`**, the helper searches use. It tells `cliPolicyHandler` not to ask the person, so an MCP call with no matching rule would be refused without a question.
- **Do not make MCP calls pause here.** I tried it. The run paused, but after the answer the call failed with `Function "s__echo" from module "mcp:s" crossed a serialization boundary into a process that never loaded its module`. A checkpoint cannot restore an MCP tool. That needs its own design and issue.

## Handler safety

- `gate()` raises through the same `agency.interrupt` call. Every handler in the chain is still asked, including the parent's in a subprocess. In a run where an inner handler approved and an outer one rejected, the outer rejection won and the server was not called.
- Only `isApproved(response)` reaches the server. Any other response returns a rejection, so an unexpected value still blocks the call.
- The repeat refusal and the tool removal can only block calls. A call with new arguments still asks.
- The effect `mcp::call`, the message, the data `{ server, tool, args }`, and the origin do not change, so existing policies and "always" answers still match.

## Risks and unknowns

- **Agency code that compares the old sentence will stop matching.** Nothing in this repo does. The changelog should mention it.
- **A tool can now be removed.** Five rejections in a row of one MCP tool remove it for the rest of that `llm()` call. `maxToolRejections` changes the limit, as for any tool.
- **A separate bug, not fixed here (#1730).** After any pause inside an `llm()` call, that call's MCP tools stop working, for the reason in the last decision above. In my run an Agency function paused, was approved, and the next MCP call failed with `It takes no arguments`.

## Found while building

**The agent's REPL never asks a person about an MCP call (#1741).** I ran the built agent in a terminal with the fake MCP package, a scripted model, and no rule for `mcp::call`. The call was refused with no prompt. v0.61.2 does the same.

While a REPL line runs, `cliPolicyHandler` leaves an undecided interrupt unanswered, so the run can pause, save the session, and then ask (`deferUndecided`). An MCP call cannot pause, so `gate()` refuses it. This pull request changes only the text the model reads there. A person can use MCP tools in the REPL by approving `mcp::call` in a policy.

I tried one possible fix on the build and then removed it: in `answerByPolicy` (`stdlib/policy.agency`), do not defer `mcp::call`, and ask in place, as the handler already does for an interrupt a subprocess raised. The prompt appeared, and a typed reason reached the model. It changes when the approval handler asks, so it is not in this pull request.

## Files, largest diff first

- `tests/agency-js/mcp-tool-rejection/` (new)
- `lib/stdlib/mcpGate.test.ts`
- `lib/stdlib/mcpGate.ts`
- `docs/dev/agents/agent-mcp.md` ("Interrupts") and `docs/dev/agents/tool-loop-guards.md` ("Rejected calls")
- `lib/runtime/mcpTool.ts` (one type)
- `lib/runtime/result.ts` (the comment on `rejected` says only the interrupt templates set it)
- `lib/runtime/interrupts.ts` (one `export`)

## Tests

- **`mcpGate.test.ts`.** These are the safety cases:
  - A rejection returns a failure with `rejected: true` and the handler's reason, and the server is not called.
  - A rejection with no reason reads `interrupt rejected`.
  - An inner approval with an outer rejection does not call the server.
  - No answer returns a rejection, does not call the server, and logs `rejected`.
  - The handler receives the same effect, message, data, and origin as today.
- **`tests/agency-js/mcp-tool-rejection`.** This runs the real tool loop with a scripted model and the existing `lib/agents/agency-agent/tests/fakeMcpPackage.mjs`, found through `AGENCY_MCP_PATH`. It needs no MCP server and no real model.
  - A rejected call shows the model the reason. The identical call is refused, and the handler is asked once.
  - A person types a reason at the `cliPolicyHandler` prompt, once for an Agency function and once for the MCP tool. The model reads the same text for both.
  - An inner approval with an outer rejection reaches the model as the outer rejection.
  - A `cliPolicyHandler` reject rule shows the model the policy text, which proves existing policies still match.
  - The statelog has a rejected interrupt and no `toolCall` event for the call. This is the test the issue asks for.
  - An approved call still returns the server's text.
- **Not repeated here:** removal after five rejections, and a rejection beside a paused call. `tests/agency-js/tool-rejection` covers both, and the loop handles them the same way once it receives a rejection.

One pull request, based on main. The owner decided that a call no handler answers stays refused and is reported as a rejection (step 2). The pull request says so in a section for the owner to read before merge.
