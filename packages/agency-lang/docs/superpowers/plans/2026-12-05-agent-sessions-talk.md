# Agent sessions that talk to each other: plan

This waits for the owner's approval. Nothing here is built.

## What the user sees

```
# terminal B, in ~/code/auth
agency agent --serve
  Other agents on this machine can reach this session as "auth".

# terminal A, in another project
> ask the auth agent how tokens get refreshed
  ⏺ askAgent(auth): "How do tokens get refreshed?"      ← A approves this, as any tool
  ⏺ The auth agent says tokens are refreshed in refresh.ts by ...
```

B keeps working as normal the whole time. Nothing appears in B's terminal.

## Decisions already made

- A connection gets its own conversation, kept on B's side. B's current thread is never touched.
- B is not a server only. Serving happens beside the session.
- A caller waits longer than five minutes.

## What I checked, and what it means

**1. Would an answering run print into B's terminal? Yes, if it imported the trace file.** The trace lines come from top-level callbacks in `lib/agents/agency-agent/lib/trace.agency`. They print when `isInteractive()` is true, and that setting defaults to true (`lib/traceSettings.agency`). So the answering node lives in a file of its own that does not import `trace.agency`. `traceSettings.agency` says in its header that it was split out for this.

**2. Can two runs share the approval prompt? No.** The prompt is one per process: `stickyInterruptPrompt` in `lib/stdlib/cli.ts` takes over the REPL's key handler. The lock that keeps prompts apart, `withLock("std::tty")`, is per run (`docs/dev/runtime/lock.md`). B's own turn and an answering run could each open a prompt, and the second would break the first. So in this plan the answering run never prompts. Asking B is a later step, and it needs a queue for the whole process.

**3. What does an answering run share with B's session? Almost nothing.** The agent's working directory, its models, and its policy handler are globals of the REPL's run, so a new run starts without them. No code calls `process.chdir`. The MCP connections are per process and are only read. So the answering node sets itself up: the folder the process started in, and the models the session's own flags and `settings.json` resolve to (`startModels` in `lib/session.agency`, which is written for a front end with no terminal). It does not follow a later `/model` or a moved working directory.

## Names and ports

- **Each serving session needs its own port**, because each is its own listener. The system picks a free one. The user never sets it or sees it.
- **Each needs a name**, which is what the other agent's user says. The default is the folder's name, such as `auth`. A second session in the same folder gets `auth-2`. The user can pick one: `agency agent --serve billing`.
- **A small registry maps names to ports.** `<agent home>/serving/<name>.json` holds the name, the port, the process id, the folder, and a key. The file is removed when the session ends. An entry whose process is gone is ignored and removed by the next reader.

## Who may connect

Any process on the machine can reach a local port, so the name alone proves nothing. The registry entry holds a random key, and the file is readable by its owner only. A calling session reads the key from the registry and sends it with Connect, which is the existing way a caller proves its name. B accepts verified callers and refuses the rest. So "may connect" means "can read this user's agent home". The server listens on `127.0.0.1` only.

## What the answering agent may do

It runs under the built-in `recommended` policy: reads inside the folder, public web reads, and sandboxed code. Everything else is rejected, with nobody asked. So it cannot write files or run shell commands that the policy does not approve, and it cannot collide with what B is doing.

It has no way to call other agents, so two sessions cannot ask each other in a loop.

Each question has a budget: `--serve-max-cost`, default $2, and a time limit just under the caller's.

## What gets built

### PR 1: a caller can wait thirty minutes

A coordinator turn often runs longer than five minutes. The limit comes from Node's `fetch`, which gives up when no response headers arrive for 300 seconds, and again when the body is silent for 300 seconds.

- **The server keeps the reply alive.** Once a tool or chat run has started, `agentServer.ts` sends the response headers and then one space every 20 seconds until the reply is ready. Leading spaces are valid JSON, so `response.json()` on the calling side reads the reply unchanged. I measured this on Node 25.1: a server that sent its headers at once, a space every 20 seconds, and its JSON after 330 seconds was read correctly by `fetch` and `response.json()`. The same reply with nothing sent before it failed at 301 seconds.
- **Every reply after a run has started is a 200.** The status is sent with the headers, before the result is known. This is already true for a tool's result and a chat's. The one exception is the 500 for a reply that could not be built, which becomes `{ success: false, error }` with a 200.
- **The handler tells the listener when the run starts.** `AgentRequest` gets `onRunStarted?: () => void`. An app with its own listener can do the same, or keep the five-minute limit.
- `CALL_LIMIT_MS` becomes 30 minutes, and the offering side keeps a paused call as long.

Tests: a reply held for 25 seconds arrives with spaces before it and parses; a request refused before a run starts (401, 404, 400, 409) still gets its own status; `CALL_LIMIT_MS` is 30 minutes.

### PR 2: `agency agent --serve`, and asking another session

**The answering side.**

- `lib/agents/agency-agent/served.agency`: `public node tools(caller)` returns nothing, and `public node chat(caller, message)` sets up the folder and the models and returns `agencyAgent(message, maxCost: ..., maxTime: ...)`.
- `lib/stdlib/agentServe.ts`: starts the listener with `createAgentHandler` on the compiled `served` file, writes the registry entry, and removes it on exit.
- `--serve [name]` and `--serve-max-cost` in `lib/args.agency`. The header line says the name. `--incognito` and `-p` refuse `--serve`.

**The calling side.** Two tools in `cliTools()`, in `lib/agents/agency-agent/lib/otherAgents.agency`:

- `listAgents()` returns the names and folders in the registry, without this session.
- `askAgent(name, message)` finds the port and key, connects with `std::connect`, and sends the message to that agent's chat. It keeps the connection for the rest of the session, so a second question continues the same conversation. If the connection is gone, it connects again.

Both go through `connect` and the chat tool, so A's policy sees `std::connect` and `std::agentCall` as for any connection.

**Docs.** A dev doc `docs/dev/agents/agent-serving.md`, a section in `docs/site/guide/connecting-agents.md`, and the flag in `docs/site/cli/agent.md`.

Tests:

1. Two agent processes, started with the test harness the agent's own tests use: one serves, and the other's `askAgent` gets an answer from a scripted model.
2. A second question on the same connection sees the first in its history.
3. The answering run writes nothing to the serving process's terminal.
4. A write the answering model tries is rejected, and B is not prompted.
5. A caller with no key, or a wrong one, is refused.
6. Two sessions in one folder get different names, and a dead process's entry is ignored.
7. `listAgents` leaves out the session that calls it.
8. The registry file is readable by its owner only, and is removed on exit.

## What is left out

- **Asking B.** An answering run that wants something the policy does not cover is rejected. Showing B a prompt needs the process-wide prompt queue from finding 2.
- **Changes on B's side.** The answering agent cannot write.
- **Sessions on other machines.** The registry and the key are local files.
- **`/serve` in a running session.** Serving starts with the flag.
- **Following `/model`, `/preset`, or a moved working directory.**
- **B asking A back**, and **reaching B's own conversation**.

## Decisions for the owner

1. **The answering agent is read-only and never prompts B.** The alternative is to build the prompt queue now and let B approve writes.
2. **The default name is the folder's name.**
3. **Thirty minutes** for a caller's wait.
4. **$2** for one question's budget.
5. **Verified by a key in the registry**, so any process that can read your agent home may connect.
6. **Two PRs**, with the longer wait first.
