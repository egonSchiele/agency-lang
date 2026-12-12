# The list of agents on this machine, `listen`, and `agency agent --listen`

A program on this machine adds itself to a list with `listen`. Another
program on the same machine, run by the same user, finds it there by
name and connects with the key in the list. `agency agent --listen` is
one such program: a session that lets other agents ask about its folder.
A new agent in that folder answers each caller, in a conversation of its
own.

```ts
// BMO's server
import { listen } from "agency-lang/serve";
await listen(new URL("../agent/served.js", import.meta.url), {
  name: "bmo",
  description: "BMO, the household assistant.",
  port: 8701,
  keepKey: true,
});
```

```agency
// Perry's tools
import { askAgent, listAgents } from "std::connect"
const tools = [listAgents, askAgent.partial(callerName: "perry")]
```

```
# terminal B, in ~/code/auth
agency agent --listen
  Other agents on this machine can ask about this folder as "auth".

# terminal A
agency agent --brain talktest
> ask the auth agent how tokens get refreshed
```

**`agency agent --listen` is not two sessions talking.** The serving
session's own agent takes no part. Its user sees nothing, and its conversation is never
touched. What is here is what that would stand on: a listener in the
session's process, names, and keys.

The protocol underneath is the one in
`docs/dev/hosting/agent-connections.md`. This doc covers the list, the
list key, `listen`, the functions in `std::connect` that read the list,
and what `agency agent --listen` adds.

## Where the code lives

| File | What |
| --- | --- |
| `lib/serve/agent/listen.ts` | `listen`, exported from `agency-lang/serve`: the key, the list rule, the listener, the entry. |
| `lib/runtime/connections/agentList.ts` | What an entry holds and how one file is read. It imports no Node module, so the reader and the writer share it. |
| `lib/serve/agent/servingRegistry.ts` | The writing side of the list: claiming a name, removing an entry, the folder check. Node only. |
| `lib/stdlib/agentList.ts` | The reading side, through the host: `_servingAgents` and `_listEntry` for `std::connect`. |
| `lib/serve/agent/provesName.ts` | Which key a caller sent: the one held for its name, the list key, or neither. |
| `stdlib/connect.agency` | `listAgents`, `connectByName`, `chat`, `askAgent`, `talkRules`, and the effect `std::agents::askAgent`. |
| `lib/agents/agency-agent/served.agency` | The program `agency agent --listen` serves: `public node tools` and `public node chat`. |
| `lib/agents/agency-agent/lib/serving.agency` | `startServing`, which the session calls at startup, and `servingProblem`, which refuses the flags that cannot serve. |
| `lib/serve/agent/serveSession.ts` | `_startServing`: calls `listen` for the session, and holds what answering runs are given. |
| `lib/stdlib/agentServe.ts` | What `agency agent`'s Agency code imports to serve. It only re-exports. |
| `stdlib/agents/brains/talktest.agency` | The trial brain: the minimal brain with `listAgents` and `askAgent`. |
| `lib/cli/serveAgent.ts` | `agency listen`, which calls `listen` on 127.0.0.1. |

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

- **Its own policy, and never the user's.** The user's `policy.json`
  holds every "always approve" they ever gave, which another agent's
  question must not inherit. The answering policy
  (`lib/serve/agent/answeringPolicy.ts`) is the built-in `recommended`
  policy cut down to the effects in `ANSWERING_EFFECTS`, each with
  `recommended`'s own rules.
- **It is a list of what to keep, not of what to decline.** `recommended`
  approves more than reads: writes in the agent's scratch folders (the
  session's own among them), the user's memory, the toolbox's files, the
  clipboard, notifications, and `agency doc`, which writes its output
  files. Those are in `NOT_FOR_ANSWERING`. A test fails when `recommended`
  approves an effect that is in neither list, so an effect added to
  `recommended` later reaches no answering run until someone decides it
  should.
- **What is left approved:** reads in the folder, git and GitHub reads,
  public web reads, read-only shell commands inside the shell sandbox, and
  sandboxed code, whose own effects come back through this same policy.
- **Whatever the policy does not approve is declined** with a reason the
  model reads (`decide`). Nobody is asked. A `std::guard` interrupt is
  passed on, because a budget trip belongs to the guard that raised it.
- **The default brain**, with none of the terminal agent's own tools. It
  has no tool that asks another agent, so two sessions cannot ask each
  other without end.
- **A budget** of $2 and 25 minutes for each question. A caller has no
  time limit of its own, so this is what bounds the work another agent
  asks for. Both are constants in `served.agency`.

## Which sessions can serve

`servingProblem` refuses `--listen` with:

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

## The list

`<agency home>/agents/<name>.json` is one file per listening program.
The agency home is `AGENCY_HOME`, or `~/.agency`
(`lib/runtime/agencyHome.ts`).

```json
{ "name": "auth", "description": "An agent in /Users/me/code/auth. It can read that folder and cannot change it.", "port": 53211, "pid": 4821, "folder": "/Users/me/code/auth", "key": "…" }
```

- **The list is for every Agency program.** It used to be in
  `<agent home>/serving/`, which belongs to `agency agent`. Nothing moves
  files from the old folder: a session started on 0.53 keeps writing
  there until it restarts.
- **The description** is one line, at most 200 characters, with control
  characters replaced (`entryDescription`). `listAgents` returns it to a
  model, which reads it to choose which agent to ask. `agency agent
  --listen` writes "An agent in <folder>. It can read that folder and
  cannot change it."
- **The port** is the one `listen` was given, or one the system picked
  (`port: 0`). The listener is on `127.0.0.1` only.
- **The name** is what the program asked for, as a file name can hold it
  (`servingName`). A name a running program already has gets a number:
  `auth-2`.
- **A name is taken and its entry written in one step** (`claimEntry`).
  The entry is written beside its place and linked in, and a link fails
  when the name is taken. Two sessions started together in one folder
  both want the folder's name. Checking first and writing afterwards
  would give both the same one, and the second entry would replace the
  first.
- **The entry is removed when the program ends**, by its own process and
  only if the entry is still its own, and by `close()`. A program ended
  by a signal never runs its exit hook, so every reader drops and removes
  an entry whose process has gone.
- **An entry is trusted to say only what its file name says.** A file
  named `auth.json` that holds another name is ignored (`parseEntry`).
- **A reader cleans what a model or an approval shows.** `parseEntry`
  replaces control characters in the description and the folder, and
  puts each on one line. Any program this user runs could have written
  the file.
- **The folder is checked before every use.** The writer uses the attach
  registry's `ensureSessionsDir`. The reader uses the host's
  `privateDir` on a folder that exists. Both require a folder owned by
  this user with no group or world bits. A reader never makes the folder.
- **Errors of `agency agent --listen` go to `errors.log` in the same
  folder**, each line naming the folder and the process it came from.
  The listener's logger prints nothing, so this file is the only record
  of an answer that failed. It holds no key.

### Two readers, one format

The writer is Node only: it links files into place and sweeps dead
entries with `fs`. The reader is in `std::connect`, which also runs in a
browser bundle. So the reader goes through the host (`host.files`,
`host.subprocess.processState`), and returns an empty list where there
is no list to read. Both import the schema and `parseEntry` from
`lib/runtime/connections/agentList.ts`, which imports no Node module.
`pnpm run lint:structure` fails if `std::connect` reaches a Node-only
file.

## `listen`

`listen(compiled, options)` in `lib/serve/agent/listen.ts`, in order:

1. Gets the key. With `keepKey: true`, it reads
   `<agency home>/agents/<name>.key`, or makes a 48-character key and
   saves it there with mode 0600. Otherwise it makes a new key. The key
   file is named for the name asked for, so a second copy that gets
   `bmo-2` uses `bmo.key`. A key file that is a link is refused.
2. Adds the list rule after the policy's own `std::incomingConnection`
   rules, in memory (`withListRule`). It writes no file.
3. Makes the handler with the policy, `keys`, `keyHashes`, and the list
   key. The list key goes in through `createAgentHandlerWith`, so the
   exported `AgentHandlerOptions` do not change.
4. Starts the listener on `127.0.0.1`. The key is in a file on this
   machine, so it proves nothing about a caller on another one.
5. Claims the name and writes the entry.
6. Removes the entry at process exit and in `close()`. `close()` runs
   once: a second call, or the exit hook after `close()`, does nothing.
   So it cannot remove an entry a later `listen` in the same process
   wrote under the same name. The host has no way to remove an exit hook,
   so each `listen` leaves one small hook behind.

It returns the `AgentHandle`, plus `name`, `port` and `close`.
`startListening` is the same function for Agency's own callers. It also
returns the `http.Server`: `agency listen` keeps the process alive with
it, and `_startServing` calls `unref` on it.

`agency listen` calls it when it listens on `127.0.0.1`, the default.
Its name is `--name`, or the file's base name, and its description is
`--description`. With `--no-list`, with any other `--host`, and on
Windows, it builds the handler itself as before and joins no list.

## Who may connect

Any process on the machine can reach a local port, so a name proves
nothing. The entry holds a random key, and the file is readable by its
owner only. A caller that sends that key arrives as
`{ verified: false, sameUser: true }`, under any name it chose. So
"may connect" means "can read this user's agency home".

- **`verified` keeps its meaning.** It is true only when the caller sent
  the key held for its name in `keys` or `keyHashes`.
- **The list rule approves `sameUser`:**
  `{ match: { sameUser: "true" }, action: "approve" }`. It comes after
  the policy's own rules, and the first rule that matches decides. A
  program's rule that rejects a name still rejects it. A `"*"` rule is
  checked only after every `std::incomingConnection` rule, so a `"*"`
  reject does not stop a `sameUser` caller.
- **The list key never stands in for a name with its own key.**
  `misusesListKey` refuses such a Connect with a 403, whatever the
  policy says. `keyStillHolds` ends a stored `sameUser` connection once
  its name gets a key of its own.
- **The connection stores the hash of the key that let it in.**
  `provesName` returns `{ by: "name" | "list", keyHash }`, and Connect
  stores `keyHash`. Every later message compares it with the key held
  now: the name's key for a `verified` caller, the list key for a
  `sameUser` one. With `keepKey`, the list key is the same after a
  restart, so a saved connection still works.
- **A stored connection from before `sameUser` existed** reads as
  `sameUser: false` (`callerSchema`).

The key reaches Agency code as a value (`_listEntry`), because `connect`
takes it as an argument. No tool returns it and no interrupt shows it.
Before it asks the user, `askAgent` reads only the folder and the pid
(`_listedAgent`), so a checkpoint taken while the question waits holds no
key.

**No failure holds the key.** Every failure records the arguments of the
function that built it, in its `args` field. That field is kept in the
run's state, and so in checkpoints. `connect`, `connectTo` and `sendTo`
have the key among their arguments. So they build their failures with
`failedWith(reason)`, whose only argument is the reason. A rejection is
returned as it is: it records no arguments. The `agent-list` test checks
that a declined connect through `askAgent` and `connectByName` returns a
failure without the key. Once the run has connected, every checkpoint holds the connection's
secret, as it does for every connection a run has
(`agent-connections.md`, "The connections a run holds").

## The calling side, in `std::connect`

- `listAgents()` returns `{ name, description, folder }` for each running
  program in the list, without the calling process's own.
- `connectByName(agent, callerName)` reads the entry and calls
  `connectTo(entry, callerName)`, which calls `connect` with the entry's
  address and key. With no entry it fails before any interrupt.
- `chat(connection, message)` fails when `connection.chat` is false.
  Otherwise it gets the `chat` tool and calls it.
- `askAgent(agent, message, callerName)` is the tool for a model.
  `talktest` offers it with `callerName` bound, so its schema has only
  `agent` and `message`.

### What the user is asked

`askAgent` raises `std::agents::askAgent` with the agent's name, its
folder, and the message: "Ask the agent auth?". Its `@always` pins the
name and the folder. The effect kept its name when it moved from the
`talktest` brain, so rules already saved for it still match.

Under it, `connect` raises `std::connect` and the call raises
`std::agentCall`. Both name only the address, `http://127.0.0.1:<port>`,
which the user cannot match to an agent, and the port of an
`agency agent --listen` session changes each time it starts, so an
"always approve" pinned to it would stop applying. So `askAgent` handles
the two itself: it approves them when their address is the one in the
entry it read for this call, and passes on everything else. Every other
handler still sees both effects, and a rejection from any of them still
wins.

When `askAgent` was given `scopes` or `groups`, its connect raises
`std::connectWithScopes` in place of `std::connect`. `askAgent` approves
that one for the same address, and only with the scopes and groups it was
given. See "`connect`" in `docs/dev/hosting/agent-connections.md` for why
it is an effect of its own.

### Connections

`askAgent` keeps the connection to each agent, by name, in
`connections`, a global of `std::connect`. A global is in the run's
checkpoints, so a second question continues the first one's
conversation, even after the calling program restarts.

- **The entry is read again after the approval.** An approval can wait
  for a long time, and a run can resume it in another process the next
  day. By then the agent may have moved, and any local program may have
  taken its old port. So `askAgent` reads `_listEntry` again once the
  question is approved, and goes on only when the entry names the same
  folder and the same pid as before. A new pid under the same name fails
  with "<agent> restarted while you were being asked, so nothing was sent.
  Ask again.", so the model asks again, and the user is asked again. A
  name that is gone fails with "No agent named <agent> is running". The address it connects to, the key
  it sends, and the address its handler approves all come from that
  second read.
- **A new address gets a new connection.** `askAgent` uses the kept
  connection only while its address is the entry's. Without the check, a
  chat would keep sending to an old port, and could send the connection's
  secret to whatever program listens there now.
- **One connection per agent and caller name.** `connections` is keyed by
  both, so a run that offers `askAgent` under two caller names gets two
  connections, and the other agent sees the right name on each.
- **A refused connection is made again once.** When the message fails,
  `askAgent` calls `checkConnection`. On `"refused"` it connects again,
  sends the message once more, and starts its result with "<agent> did
  not have this chat's earlier questions, so it started over." On
  `"accepted"` or `"unreachable"` it returns the first failure as it
  was. A rejected call is returned at once, with its rejected flag, and
  no check is sent.

## The calling side is also a trial brain

`talktest` is the minimal brain with `listAgents` and `askAgent`, as
`spawntest` is the minimal brain with `startAgent`. It imports both and
`talkRules` from `std::connect`. The coordinator does not have the two
tools: a tool's description is sent with every request, and nobody has
used these yet.

## Tests

- `lib/serve/agent/listen.integration.test.ts`: `listen` over real HTTP
  in a temporary agency home. The entry and its mode, two messages on a
  list-key connection, a wrong key, `keepKey` across a restart on the
  same port, `bmo-2`, a policy that rejects a name, a name with its own
  key, and a name that gets a key after it connected.
- `lib/cli/serveAgent.spawn.test.ts`: `agency listen` writes the entry on
  127.0.0.1 and not on 0.0.0.0, and keeps `--policy` and `--keys`.
- `tests/agency-js/agent-list`: `listAgents`, `connectByName`, `chat`,
  and `askAgent` against a program served with `listen`. `askAgent`
  pauses between two questions while `stage.js` restarts the listener on
  a new port, on the same port with a new key, or stops it.
- `tests/agency-js/agent-serve`: a session's listener and a caller in one
  process, with a scripted model. It covers the names, the key, the
  conversation, and the session's context reaching the model. The model
  tries a write in the serving session's scratch folder, which
  `recommended` would approve and the user's own policy approves, and it
  is declined. It also covers a failing run that leaves the process up,
  silence in the session's terminal, no scratch folder made, none of the
  terminal agent's tools offered, and the entry's removal. Its
  `agent.agency` runs `askAgent` against the same listener: two questions
  with only `std::agents::askAgent` approved, a rejected `std::connect`
  that still wins, and what the question shows.
- `lib/serve/agent/provesName.test.ts`: which key matched.
- `lib/serve/agent/answeringPolicy.test.ts`: every effect `recommended`
  approves is sorted into kept or declined, and the kept ones have
  `recommended`'s rules.
- `lib/serve/agent/servingRegistry.test.ts`: claiming a name, and the
  description.
- `lib/stdlib/agentList.test.ts`: reading the list through the host.
- `lib/agents/agency-agent/tests/serving.agency`: which flags can serve.
- `tests/agency/agents/brainTalktest.agency`: the brain.

No test starts a real `agency agent --listen`: a session that serves needs
a terminal.
