# `agency agent --serve`: other agents asking about a session's folder

A session started with `--serve` lets other agents on the machine ask
questions about its folder. A new agent in that folder answers each
caller, in a conversation of its own.

```
# terminal B, in ~/code/auth
agency agent --serve
  Other agents on this machine can ask about this folder as "auth".

# terminal A
agency agent --brain talktest
> ask the auth agent how tokens get refreshed
```

**This is not two sessions talking.** The serving session's own agent
takes no part. Its user sees nothing, and its conversation is never
touched. What is here is what that would stand on: a listener in the
session's process, names, and keys.

The protocol underneath is the one in
`docs/dev/hosting/agent-connections.md`. This doc covers what the agent
adds to it.

## Where the code lives

| File | What |
| --- | --- |
| `lib/agents/agency-agent/served.agency` | The program that answers: `public node tools` and `public node chat`. |
| `lib/agents/agency-agent/lib/oneMessage.agency` | `answerOneMessage`, which `-p` and `chat` both call. |
| `lib/agents/agency-agent/lib/serving.agency` | `startServing`, which the session calls at startup. |
| `lib/serve/agent/serveSession.ts` | Opens the listener and writes the registry entry. |
| `lib/serve/agent/servingRegistry.ts` | The registry: names, entries, and the sweep of dead ones. |
| `lib/stdlib/agentServe.ts` | What Agency code imports. It only re-exports. |
| `stdlib/agents/brains/talktest.agency` | The trial brain with `listAgents` and `askAgent`. |

## The answering run is a one-shot run

`answerOneMessage` is what `agency agent -p` does for its one message: it
sets the grounding, installs `cliPolicyHandler(interactive: false)`, and
runs a turn. `oneShot` in `agent.agency` calls it and prints the reply.
`chat` in `served.agency` calls it and returns the reply.

Each message from another agent is a run of its own, in the session's
process. A run starts with none of the session's settings: the working
directory, the models, and the policy handler are globals of the REPL's
run. So `setUpAnswer` sets the run up the way `main` sets up a `-p` run,
from the session's own command line, which it can read because it is in
the same process. It does not follow a later `/model`, `/preset`, or a
moved working directory.

Four things differ from `-p`:

- **The policy is the built-in `recommended` one, whatever the user's
  says.** A `-p` run with no flag uses the user's `policy.json`
  (`getPolicyForAgent`), and that file holds every "always approve" the
  user ever gave, which can include writes. Another agent's question does
  not inherit those. What `recommended` does not approve is declined with
  a reason the model reads, and the session's user is never asked.
- **The brain is always the default one**, whatever the session runs. A
  brain that can ask other agents would let two sessions ask each other
  without end.
- **The run is silent.** `setSilent(true)` in `traceSettings.agency`
  turns off every line the trace callbacks print, including the notices
  and the router's failure line, which a `-p` run does print. The
  session's terminal belongs to the person using it.
- **A reply that says work remains gets no more turns**
  (`finishTask: false`). A question is not a task.

Each question has a budget of $2 and 25 minutes, under the half hour a
caller waits. Both are constants in `served.agency`.

## Why the answering run never prompts

The approval prompt is one per process: `stickyInterruptPrompt` in
`lib/stdlib/cli.ts` takes over the REPL's key handler. The lock that keeps
prompts apart, `withLock("std::tty")`, is per run
(`docs/dev/runtime/lock.md`). The session's own turn and an answering run
could each open a prompt, and the second would break the first. Asking
the session's user about another agent's question needs a queue for the
whole process, which is not built.

## Names, ports, and the registry

`<agent home>/serving/<name>.json` is one file per serving session:

```json
{ "name": "auth", "port": 53211, "pid": 4821, "folder": "/Users/me/code/auth", "key": "…" }
```

- **The port** is picked by the system (`port: 0`). The listener is on
  `127.0.0.1` only. It is `unref`ed, so it never keeps a finished
  session's process alive.
- **The name** is the folder's name, or what the user gave with
  `--serve <name>`, as a file name can hold it (`servingName`). A name a
  running session already has gets a number: `auth-2`.
- **The entry is removed when the session ends**, by its own process and
  only if the entry is still its own. A session ended by a signal never
  runs its exit hook, so every reader drops and removes an entry whose
  process has gone (`liveEntries`).
- **An entry is trusted to say only what its file name says.** A file
  named `auth.json` that holds another name is ignored.
- **The directory is checked before every use** with the attach
  registry's `ensureSessionsDir`: owned by this user, with no group or
  world bits. A reader never makes the directory.
- **Errors go to `<name>.log` beside the entry.** The listener's logger
  prints nothing.

## Who may connect

Any process on the machine can reach a local port, so a name proves
nothing. The entry holds a random key, and the file is readable by its
owner only. A caller reads the key and sends it with Connect under the
name `agency-agent`, which is the existing way a caller proves a name.
The serving policy approves a verified caller and nothing else. So "may
connect" means "can read this user's agent home".

The key reaches Agency code as a value (`_servingAddress`), because
`connect` takes it as an argument. `askAgent` never returns it, and the
`std::connect` interrupt never shows it.

## The calling side is a trial brain

`talktest` is the minimal brain with `listAgents` and `askAgent`, as
`spawntest` is the minimal brain with `startAgent`. The coordinator does
not have the two tools: a tool's description is sent with every request,
and nobody has used these yet.

`askAgent` keeps the connection to each agent it has asked, by name, in a
global of the brain's module, so a second question continues the first
one's conversation. A session that was restarted listens somewhere new,
so a kept connection is used only while its address is still the one the
registry gives for that name.

## Tests

- `tests/agency-js/agent-serve`: a session's listener and a caller in one
  process, with a scripted model. It covers the names, the key, the
  conversation, a write that is declined though the user's own policy
  approves it, a failing run, silence in the session's terminal, and the
  entry's removal. `askTwice` in its `agent.agency` is the brain's own
  `askAgent` against the same listener.
- `lib/serve/agent/servingRegistry.test.ts`: the registry.
- `tests/agency/agents/brainTalktest.agency`: the brain.
- `tests/agency-js/agent-oneshot` covers `oneShot` after the split.

No test starts two real `agency agent` processes: a session that serves
needs a terminal.
