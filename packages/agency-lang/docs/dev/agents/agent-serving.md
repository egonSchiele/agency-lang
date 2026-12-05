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
| `lib/agents/agency-agent/lib/serving.agency` | `startServing`, which the session calls at startup, and `servingProblem`, which refuses the flags that cannot serve. |
| `lib/serve/agent/serveSession.ts` | Opens the listener, claims the name, and holds what answering runs are given. |
| `lib/serve/agent/servingRegistry.ts` | The registry: names, entries, and the sweep of dead ones. |
| `lib/stdlib/agentServe.ts` | What Agency code imports. It only re-exports. |
| `stdlib/agents/brains/talktest.agency` | The trial brain with `listAgents` and `askAgent`. |

## The answering run uses none of the terminal agent's code

Each message from another agent is a run of its own, in the session's
process, for a caller that is another program. `chat` in `served.agency`
answers it by calling `agencyAgent` from `std::agents/agency`, which reads
none of the user's files, installs no handler, and prints nothing
(`agent-brains.md`).

**`served.agency` imports nothing from `lib/agents/agency-agent/lib/`, and
must not.** That code was written for a person at a terminal. Run again
for each question, it does these things to the person using the session:

- `setUpSession` reaches `pickGuidedLocalModel` for a session started with
  a bare `--local`. It opens a model menu in the middle of the REPL, and
  `_exit`s the process when the menu is cancelled.
- `configureSearch` and the `loadSettings` checks print a warning for a
  search backend with no key, or an old setting, once per question.
- `groundingText` makes a scratch folder under the agent home for each
  run, and nothing removes it.
- A turn goes through `expandSlash` and `checkForAttachments`, so the
  caller's message could run the user's slash commands and attach files.

So the session hands over what an answering run needs as plain data, once,
when it starts to serve. `answeringSettings` in `serving.agency` takes the
main model the session resolved and the user's instructions.
`_startServing` keeps them in a process slot, and `chat` reads them with
`_servedSettings()`. A node is given only the caller and the message, so
there is no other way in. An answering run does not follow a later
`/model` or `/preset`.

What an answering run runs under:

- **Its own policy, and never the user's.** `ANSWERING_POLICY` is the
  built-in `recommended` policy with every write declined: `std::write`,
  `std::writeBinary`, `std::edit`, `std::mkdir`, `std::remove`,
  `std::copy`, and `std::move`. The user's `policy.json` holds every
  "always approve" they ever gave, which another agent's question must
  not inherit. `recommended` itself approves writes in the agent's
  scratch folders, the session's own among them, which is why the writes
  are declined by name.
- **What is left approved:** reads in the folder, public web reads,
  read-only shell commands, and sandboxed code.
- **Whatever the policy does not approve is declined** with a reason the
  model reads (`decide`). Nobody is asked. A `std::guard` interrupt is
  passed on, because a budget trip belongs to the guard that raised it.
- **The default brain**, with none of the terminal agent's own tools. It
  has no tool that asks another agent, so two sessions cannot ask each
  other without end.
- **A budget** of $2 and 25 minutes for each question, under the half
  hour a caller waits. Both are constants in `served.agency`.

## Which sessions can serve

`servingProblem` refuses `--serve` with:

- `-p`, because a one-shot run ends at once;
- `--incognito`, because a served conversation is kept on disk;
- `--trace`, because the trace setting is the process's, and an answering
  run would write into the session's own trace file.

A resumed session serves too. `serveIfAsked` runs before `resumeSession`,
because a restore goes on from inside the REPL and never comes back
through `interactive`. The listener is the process's, so the restore
leaves it running.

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
- **A name is taken and its entry written in one step** (`claimEntry`).
  The entry is written beside its place and linked in, and a link fails
  when the name is taken. Two sessions started together in one folder
  both want the folder's name. Checking first and writing afterwards
  would give both the same one, and the second entry would replace the
  first.
- **The entry is removed when the session ends**, by its own process and
  only if the entry is still its own. A session ended by a signal never
  runs its exit hook, so every reader drops and removes an entry whose
  process has gone (`liveEntries`).
- **An entry is trusted to say only what its file name says.** A file
  named `auth.json` that holds another name is ignored.
- **The directory is checked before every use** with the attach
  registry's `ensureSessionsDir`: owned by this user, with no group or
  world bits. A reader never makes the directory.
- **Errors go to `<pid>.log` in the same directory**, which is removed
  when the session ends. The listener's logger prints nothing.

## Who may connect

Any process on the machine can reach a local port, so a name proves
nothing. The entry holds a random key, and the file is readable by its
owner only. A caller reads the key and sends it with Connect under the
name `agency-agent`, which is the existing way a caller proves a name.
The serving policy approves a verified caller and nothing else. So "may
connect" means "can read this user's agent home".

The key reaches Agency code as a value (`_servingAddress`), because
`connect` takes it as an argument. `askAgent` never returns it, and the
`std::connect` interrupt never shows it. It is in a local variable while
`connect` asks for approval, so a checkpoint taken there holds it, as
every checkpoint already holds the secret of each connection the run has
(`agent-connections.md`, "The connections a run holds").

## The calling side is a trial brain

`talktest` is the minimal brain with `listAgents` and `askAgent`, as
`spawntest` is the minimal brain with `startAgent`. The coordinator does
not have the two tools: a tool's description is sent with every request,
and nobody has used these yet.

`askAgent` keeps the connection to each agent it has asked, by name, in a
global of the brain's module, so a second question continues the first
one's conversation. A session that was restarted listens somewhere new,
so a kept connection is used only while its address is still the one the
registry gives for that name. It does not connect again when the other
side stops accepting a connection at the same address. That takes a
serving session whose connection store was cleared while it ran.

## Tests

- `tests/agency-js/agent-serve`: a session's listener and a caller in one
  process, with a scripted model. It covers the names, the key, the
  conversation, and the session's context reaching the model. The model
  tries a write in the serving session's scratch folder, which
  `recommended` would approve and the user's own policy approves, and it
  is declined. It also covers a failing run that leaves the process up,
  silence in the session's terminal, no scratch folder made, none of the
  terminal agent's tools offered, and the entry's removal. `askTwice` in
  its `agent.agency` is the brain's own `askAgent` against the same
  listener.
- `lib/serve/agent/servingRegistry.test.ts`: the registry, and claiming a
  name.
- `lib/agents/agency-agent/tests/serving.agency`: which flags can serve.
- `tests/agency/agents/brainTalktest.agency`: the brain.

No test starts a real `agency agent --serve`: a session that serves needs
a terminal. So the call in `agent.agency`, on the fresh path and the
resume path, is not covered.
