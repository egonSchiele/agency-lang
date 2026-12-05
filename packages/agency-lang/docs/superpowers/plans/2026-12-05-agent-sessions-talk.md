# Agents asking the agent next door: plan

The owner approved this on 2026-12-05 as a stepping stone, with two changes: the architecture review in `2026-12-05-agent-sessions-talk-architecture-review.md` is applied, and the two calling tools go in a new trial brain.

## What this is, and what it is not

A session started with `--serve` lets other agents on the machine ask questions about its folder. A new agent in that folder answers each caller, in a conversation of its own.

It is not two sessions talking. The serving session's own agent takes no part, its user sees nothing, and its conversation is never touched. Those are later steps, and this plan builds what they stand on: a listener in the session's process, names, and keys.

## What the user sees

```
# terminal B, in ~/code/auth
agency agent --serve
  Other agents on this machine can ask about this folder as "auth".

# terminal A, in another project
agency agent --brain talktest
> ask the auth agent how tokens get refreshed
  ⏺ askAgent(auth): "How do tokens get refreshed?"      ← A approves this, as any tool
  ⏺ The auth agent says tokens are refreshed in refresh.ts by ...
```

B keeps working as normal the whole time. Nothing appears in B's terminal.

## What I checked before planning

1. **An answering run would print into B's terminal** unless it turns the trace off. The trace lines come from top-level callbacks in `lib/agents/agency-agent/lib/trace.agency`, and they print when `isInteractive()` is true, which is the default (`lib/traceSettings.agency`). The answering run calls `setInteractive(false)`, as a `-p` run does.
2. **Two runs cannot share the approval prompt.** It is one per process (`stickyInterruptPrompt` in `lib/stdlib/cli.ts`), and the lock that keeps prompts apart is per run (`docs/dev/runtime/lock.md`). So the answering run never prompts.
3. **An answering run shares almost nothing with B's session.** The working directory, the models, and the policy handler are globals of the REPL's run. No code calls `process.chdir`. So the answering run sets itself up, the way a `-p` run does.

## Names and ports

- **Each serving session has its own port**, picked by the system. The user never sets it or sees it.
- **Each has a name**, which is what the other agent's user says. The default is the folder's name, such as `auth`. A second session in the same folder gets `auth-2`. The user can pick one: `agency agent --serve billing`.
- **A registry maps names to ports.** `<agent home>/serving/<name>.json` holds the name, the port, the process id, the folder, and a key. The file is removed when the session ends. An entry whose process is gone is ignored and removed by the next reader. The check for a live process and the sweep are shared with the debugger's attach registry (`lib/debugger/attach/registry.ts`), which already does both.

## Who may connect

Any process on the machine can reach a local port. The registry entry holds a random key, and the file is readable by its owner only. A calling agent reads the key and sends it with Connect, which is the existing way a caller proves its name. B accepts verified callers and refuses the rest. So "may connect" means "can read this user's agent home". The server listens on `127.0.0.1` only.

## The answering agent

**What was built differs from this section, and the section below it is kept as the record of what was planned.** The answering run calls `agencyAgent` from the stdlib and uses none of the terminal agent's code. Building on `oneShot` was tried first and a review of the branch found it unsafe: run again for each question, the terminal agent's startup can open a model menu in the session's terminal and end the process, prints warnings, and makes a scratch folder. `docs/dev/agents/agent-serving.md` has the design as built.

### As planned: the one-shot agent

`oneShot` in `lib/agents/agency-agent/agent.agency` already answers one message with nobody to ask: it sets the grounding, installs `cliPolicyHandler(interactive: false)`, and runs a turn. It is split in two:

- `answerOnce(...)`, which returns the reply. It takes the policy to run under.
- `oneShot`, which calls it, prints the reply and the cost, and keeps the loop that gives an unfinished task more turns.

The `chat` node calls `answerOnce`. So an answering run gets the project's `AGENTS.md`, the user's instructions, learned tools, and skills, as a `-p` run does.

**It runs under the built-in `recommended` policy, whatever the user's own policy says.** A `-p` run with no flag uses the user's `policy.json` (`getPolicyForAgent`), and that file holds every "always approve" the user ever gave, which can include writes. Another agent's question should not inherit those. `recommended` approves reads in the folder, public web reads, and sandboxed code. Everything else is declined, with a reason the model reads.

It has no tools for calling other agents, so two sessions cannot ask each other in a loop. Each question has a budget of $2 and a time limit just under the caller's. Both are constants.

## What gets built

### PR 1: a caller can wait thirty minutes

A coordinator turn often runs longer than five minutes. The limit comes from Node's `fetch`, which gives up when no response headers arrive for 300 seconds, and again when the body is silent for 300 seconds.

- **The server keeps the reply alive.** Once a tool or chat run has started, `agentServer.ts` sends the response headers and then one space every 20 seconds until the reply is ready. Leading spaces are valid JSON, so `response.json()` on the calling side reads the reply unchanged. I measured this on Node 25.1: a server that sent its headers at once, a space every 20 seconds, and its JSON after 330 seconds was read correctly by `fetch` and `response.json()`. The same reply with nothing sent before it failed at 301 seconds.
- **Every reply after a run has started is a 200.** The status is sent with the headers, before the result is known. This is already true for a tool's result and a chat's. The one exception is the 500 for a reply that could not be built, which becomes `{ success: false, error }` with a 200.
- **The handler tells the listener when the run starts.** `AgentRequest` gets `onRunStarted?: () => void`. The dev doc says in one place what a listener of an app's own must do: pass `signal`, and keep the reply alive after `onRunStarted`, or live with five minutes.
- `CALL_LIMIT_MS` becomes 30 minutes, and the offering side keeps a paused call as long.

**The cost.** The limit is one number for every call through `std::connect`. A tool on a hung agent now holds its caller for thirty minutes, where it held it for five.

Tests: a reply held past the first beat arrives with spaces before it and parses; a request refused before a run starts (401, 404, 400, 409) keeps its own status; a reply that cannot be built is a 200 with a failure; `CALL_LIMIT_MS` is 30 minutes.

### PR 2: `agency agent --serve`, and the `talktest` brain

**The answering side.**

- `lib/agents/agency-agent/served.agency`: `public node tools(caller)` returns nothing, and `public node chat(caller, message)` calls `answerOnce`.
- `lib/stdlib/agentServe.ts`: starts the listener with `createAgentHandler` on the compiled `served` file, writes the registry entry, and removes it on exit.
- `--serve [name]` in `lib/args.agency`. The header line says the name. `--incognito` and `-p` refuse `--serve`.

**The calling side: a trial brain.** `stdlib/agents/brains/talktest.agency` is the minimal brain with two more tools, the way `spawntest` is the minimal brain with `startAgent`:

- `listAgents()` returns the names and folders in the registry.
- `askAgent(name, message)` finds the port and key, connects with `std::connect`, and sends the message to that agent's chat. It keeps the connection for the rest of the conversation, so a second question continues the same one. If the connection is gone, it connects again.

A trial brain is where the repo tries a tool before every session pays for it: `agency agent --brain talktest` has the tools, and the coordinator does not. The trial shows how the model uses them and what they cost in context.

The tools are in the stdlib, because that is where a brain lives. They go through `connect` and the chat tool, so A's policy sees `std::connect` and `std::agentCall`.

**Docs.** A dev doc `docs/dev/agents/agent-serving.md`, a short section at the end of `docs/site/guide/connecting-agents.md`, the flag in `docs/site/cli/agent.md`, and the brain in `docs/dev/agents/agent-brains.md`.

Tests:

1. One test with two real agent processes: one serves, and the other's `askAgent` gets an answer from a scripted model.
2. A second question on the same connection sees the first in its history.
3. The answering run writes nothing to the serving process's terminal.
4. A write the answering model tries is declined, and B is not prompted, even when the user's `policy.json` approves writes.
5. An answering run that throws does not end the session.
6. A caller with no key, or a wrong one, is refused.
7. Two sessions in one folder get different names, and a dead process's entry is ignored.
8. The registry file is readable by its owner only, and is removed on exit.
9. The brain: `tests/agency/agents/brainTalktest.agency`, as `brainSimple.agency` does for its brain.

All but the first run against the handler, the registry, and the brain directly.

## What is left out

- **B's own agent knowing it was asked**, and **reaching B's conversation**.
- **Asking B.** An answering run that wants something `recommended` does not approve is declined. Showing B a prompt needs a queue for the whole process.
- **A rule per caller**, such as "always approve this when perry asks".
- **Changes on B's side.** The answering agent cannot write.
- **Agents on other machines.** The registry and the key are local files.
- **The tools in the coordinator.** They are in the trial brain only.
- **`/serve` in a running session**, and a flag for the budget.
- **Following `/model`, `/preset`, or a moved working directory.**
