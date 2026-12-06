# What Perry needs from agency-lang for jobs and for asking BMO

Written 2026-12-06 and approved the same day. It covers
every agency-lang change the two Perry specs need, so that one release
carries all of them:

- `~/perry/.worktrees/jobs-and-agents-specs/docs/superpowers/specs/2026-12-06-jobs-screen-design.md`
- `~/perry/.worktrees/jobs-and-agents-specs/docs/superpowers/specs/2026-12-06-perry-asks-bmo-design.md`

Paths are relative to `packages/agency-lang`.

## What needs no change

Most of what the two specs use is already here.

**For jobs:**

- `std::jobs` is the API for code inside a run. Perry's agent already
  uses it: `startJob`, `jobOutput`, `stopJob`, and `listJobs` for the jobs
  message.
- `agency-lang/stdlib-lib/agentDriver/jobs.js` reads the jobs a paused
  run holds (`heldJobsOf`, `jobsStartedBetween`).
- `agency-lang/stdlib-lib/agentDriver/jobControl.js` has `sessionJobs`,
  `stopSessionJob` and `stopDroppedJobs`. Perry imports the last one
  today. The first two give a chat's job list and a person's stop of a
  job that chat holds, and both are in 0.52.0.
- `InvocationOptions.onJobStarted` tells a front-end about each job as
  it starts.

**For asking BMO:**

- `std::connect` (`connect`, `tool`) and `createAgentHandler` are on
  main and in no release. Perry and BMO need only the release.
- `setSecret`, `readSecret` and `deleteSecret` in
  `agency-lang/stdlib-lib/keyring.js` take a host and a service name, so
  Perry can keep an agent's key in the keychain.
- The handler reads its `keys` object at every Connect. BMO can add and
  remove a key in the object it passed while the handler runs.

## Why `std::jobs` is not enough for Perry's engine

Every function in `std::jobs` acts on the jobs the calling run holds:

```agency
import { listJobs, jobOutput } from "std::jobs"

node main() {
  return listJobs()   // the jobs this run started: none, in a fresh run
}
```

Perry's engine is TypeScript. It is outside every run. A node it started
to call `listJobs()` would be a fresh run that holds no jobs, and a job's
token stops a run from reading a job it does not hold.

So the engine uses the TypeScript functions in `agentDriver/`. Those
cover a chat's list and a stop. Three things in Perry's jobs spec have no
function a package user can import, because `lib/runtime/jobs/` is not in
the package's exports:

| Perry needs | The runtime has | Importable today |
| --- | --- | --- |
| A job's output, read without moving the chat's read position | `jobOutputSince` | no |
| Every job on the machine | `listJobRecords` | no |
| Removing the folders of ended jobs | `removeEndedJobs` | no |

A person's stop of a job that no loaded chat holds is a fourth:
`requestStop` is not importable either, and `stopSessionJob` refuses a
job the given list does not hold.

## The changes

The plan was written as three PRs. The owner asked for one on
2026-12-06, since each part is small, so all three parts below are in one
PR. The headings keep their numbers.

### PR 1: functions for a front-end's jobs screen

All in `lib/stdlib/agentDriver/jobControl.ts`, beside the three functions
there.

**One function for a chat's own jobs.** It sits with `sessionJobs` and
`stopSessionJob`, takes the same list of held jobs, and checks the job's
token as they do:

```ts
/** The output of one of the session's jobs after `from` on each stream,
 *  at most `maxChars` of each, and the positions to pass next time. It
 *  moves no run's read position. */
export async function sessionJobOutput(args: {
  host: Host;
  jobs: HeldJob[];
  id: string;
  from: ReadPositions;
  maxChars: number;
}): Promise<{ kind: "output"; output: JobOutput } | { kind: "notHeld"; message: string }>;
```

A host gets the list of held jobs from a paused run with `heldJobsOf`,
which reads the checkpoint's `heldJobs` key. That key is one fixed place
in a checkpoint, named in `checkpointSchema`. It is not a variable of any
module.

**Five functions for every job on the machine.**

```ts
/** A job as a front-end shows it to a person. It has no token and no
 *  process ids. */
export type MachineJob = {
  id: string;
  label: string;
  command: string;
  cwd: string;
  maxMs: number;
  state: JobState;
  /** `describeJobState`'s words: "running", "exit 1", "stopped". */
  status: string;
  exitCode: number | null;
  note: string;
  startedAt: number;
  endedAt: number | null;
};

/** Every job on this machine, newest first. */
export async function machineJobs(host: Host): Promise<MachineJob[]>;

/** One job, or null when it has no record here. */
export async function machineJob(host: Host, id: string): Promise<MachineJob | null>;

/** The job's output after `from` on each stream, at most `maxChars` of
 *  each, and the positions to pass next time. Null when the job has no
 *  folder here. It moves no run's read position. */
export async function machineJobOutput(args: {
  host: Host;
  id: string;
  from: ReadPositions;
  maxChars: number;
}): Promise<JobOutput | null>;

/** Stops a job, as `agency jobs stop <id>` does. */
export async function stopMachineJob(host: Host, id: string): Promise<MachineJob | null>;

/** Removes the folder of every job that is not running, as
 *  `agency jobs clean` does. Returns their ids. */
export async function removeEndedMachineJobs(host: Host): Promise<string[]>;
```

Rules these keep:

1. **The `machine*` functions are a person's actions.** They take no token, as `agency jobs`
   takes none. A front-end calls them for a person at its own screen. A
   run still acts only on the jobs it holds: nothing here is reachable
   from Agency code.
2. **An id is checked before it is a path.** Each function returns null,
   or an empty list, for text that is not a job id. `jobDir` throws for
   such text today, and a route should not have to catch that.
3. **No token leaves.** `MachineJob` is built field by field from the
   record, so a field added to the record later is not sent until someone
   adds it here.
4. **A list is a reader.** `machineJobs` reads each job with `jobStatus`,
   so it ends a job whose runner died, as `agency jobs` does.
5. **The cap is on what is returned.** `jobOutputSince` reads the whole
   file and slices it. `machineJobOutput` cuts each stream to `maxChars`
   and returns the positions after the cut, so a caller that is behind
   asks again. Reading only the wanted bytes from disk is left for later.
   A front-end that asks once a second about a job with 10 MiB of output
   reads 10 MiB a second while that job is on screen.

Tasks:

1. Add the type and the six functions. `machineJobs` and the stop and
   clean functions are one call each to `detachedJobs.ts`.
   `sessionJobOutput` and `machineJobOutput` share the code that cuts a
   stream to `maxChars`.
2. Add `lib/stdlib/agentDriver/jobControl.test.ts`, with the memory
   host, as `lib/runtime/jobs/detachedJobs.test.ts` sets one up. Cover:
   the list's order, a record's token and pids absent from `MachineJob`,
   output across two reads with a cap smaller than the output, text that
   is not a job id, a stop of an ended job, and clean leaving a running
   job.
3. Add `agency jobs output <id>`. The command line can list, stop and
   clean jobs today, and it has no way to print one's output: a person
   has to find `~/.agency/jobs/<id>/stdout.log` themselves.

   ```
   agency jobs output job-3fa9c1
   ```

   It prints the job's standard output to standard output and its
   standard error to standard error, then exits. It refuses text that is
   not a job id, and says so when the job has no folder. It does not
   follow a running job. `lib/cli/jobs.ts` gets `outputJobCommand`, and
   `scripts/agency.ts` gets the subcommand.
4. Update `docs/dev/stdlib/jobs.md`: the paragraph under "What stops a
   job and what does not" that names the two files, the file table, and
   the section on `agency jobs`. Update `docs/site/cli/` where it lists
   the jobs commands.

### PR 2: a listener an app can start, and telling a lost connection apart

**Export the agent server.** BMO runs its agent inside its own server
process, so it calls `createAgentHandler`. It then needs a listener that
checks the `Host` header, passes a signal that fires when the caller
leaves, and keeps a slow reply alive. `startAgentServer` in
`lib/serve/agent/agentServer.ts` does all three, and `agency-lang/serve`
does not export it. Without the export, BMO writes those three again,
and the `Host` check is what stops a web page from connecting.

```ts
// lib/serve/public.ts
export { startAgentServer, DEFAULT_AGENT_PORT } from "./agent/agentServer.js";
export type { AgentServerConfig } from "./agent/agentServer.js";
```

**Tell a lost connection from any other failure.** Perry's `askAgent`
keeps a connection for each chat. When BMO stops accepting it, every
call fails with this text:

```
The agent at `http://bmo:8700` no longer accepts this connection. Connect again.
```

Agency code sees only that string, the same way it sees "BMO's tool
failed". `askAgent` has to connect again for the first and must not for
the second. Add one function to `std::connect`:

```agency
import { connect, isConnected } from "std::connect"

if (!isConnected(connection)) {
  connection = connect(address, name: "perry", key: key)?
}
```

- `isConnected(connection)` sends List, which is `GET /tools`, on the
  held connection. It returns false for a 401 and for a connection this
  run does not hold. It returns true for every other answer, including
  no answer at all: an agent that is unreachable has not refused the
  connection, and connecting again would not help.
- It raises no effect. It reads from an address the run already
  connected to, as `tool` does.

**Let a host keep hashes of its keys.** `createAgentHandler` takes
`keys`, an object of each caller's key by name. A host that makes keys
for its users, as BMO will, then has to store each key as plain text.
Anyone who can read that store can connect as the caller.

Add a second option that holds a hash of each key:

```ts
import { createAgentHandler, hashKey } from "agency-lang/serve";

// When a user adds an agent in BMO's settings:
const key = newRandomKey();                     // shown to the user once
await saveHash("perry", hashKey(key));          // BMO keeps only this

// When BMO starts:
const agent = await createAgentHandler(compiledPath, {
  policy,
  keyHashes: { perry: "9f2c…" },
});
```

- `hashKey` is the SHA-256 the handler already uses for the hash it
  stores on a connection (`heldKeyHash` in
  `lib/serve/agent/provesName.ts`).
- A caller proves a name in `keyHashes` when the hash of the key it sent
  equals the stored hash. The compare is constant-time, as today.
- A connection already stores the hash of the key that verified it, and
  `stillWelcome` compares hashes. With `keyHashes` that stored value is
  the entry itself, so changing or removing an entry still ends the
  connections it verified.
- The handler reads `keyHashes` at every Connect, as it reads `keys`, so
  a host adds and removes entries while it runs.
- A name in both `keys` and `keyHashes` is refused when the handler is
  made.
- A plain SHA-256 is enough only for a long random key. The doc says a
  host must generate the key and never take one a person typed.
- `agency listen --keys` keeps reading plain keys from its file.

Tasks:

1. Add the three exports to `lib/serve/public.ts`, and `hashKey`.
2. Add `isConnected` to `stdlib/connect.agency`, its helper to
   `lib/stdlib/connect.ts`, and the request to
   `lib/runtime/connections/agentClient.ts`, where List is already sent
   by `connect`.
3. Tests: `agentClient`'s existing scripted-network tests gain three
   cases for the new request (a 200, a 401, nothing answers). One
   `tests/agency-js` case calls `isConnected` on a connection whose
   server forgot it.
4. Add `keyHashes` to `AgentHandlerOptions` and to `provesName.ts`.
   Tests in `provesName.test.ts`: a right key, a wrong key, a name with
   no entry, a name such as `constructor`, and a name in both options.
   One handler test: removing an entry ends its connection.
5. Update `docs/dev/hosting/agent-connections.md`: "What a listener of
   an app's own must do" says an app can start the listener instead,
   "Connections" gains `keyHashes`, and "The calling side" gains
   `isConnected`.
6. Run `make` after the stdlib change, then `agency doc` for the
   `std::connect` page.

### PR 3: "listen" in place of "serve"

The owner chose the word on 2026-12-06. "Serve" names a transport, and
`agency serve http` and `agency serve mcp` already use it for a feature
with a different trust model. The calling side says `connect`, so the
other side says `listen`. None of this has been released, so the rename
breaks nobody.

| Today | Renamed |
| --- | --- |
| `agency serve agent bmo.agency` | `agency listen bmo.agency` |
| `agency agent --serve [name]` | `agency agent --listen [name]` |
| `startAgentServer`, `AgentServerConfig` | `startListener`, `ListenerConfig` |
| "This session is not serving", "is serving" in messages | "is not listening", "is listening" |

`agency listen bmo.agency` compiles the file and opens a listener for its
`public` nodes, on `127.0.0.1:8700` unless flags say otherwise. It runs
nothing at startup. Each message from a caller is a run of its own, and
the command waits for the next one until it is stopped. Its flags are the
ones `agency serve agent` has: `--port`, `--host`, `--allowed-host`,
`--policy`, `--keys`, `--interactive`.

What changes:

1. The command and the flag (`lib/cli/serveAgent.ts`, the command
   registration, `lib/agents/agency-agent/agent.agency`,
   `lib/agents/agency-agent/lib/serving.agency`).
2. Every message, docstring and diagnostic a person or a model reads.
   That includes `stdlib/connect.agency`, `stdlib/agents/agency.agency`,
   `stdlib/agents/brains/talktest.agency`, and the diagnostic
   explanations that name the command.
3. The exported listener names, which PR 2 then exports under the new
   names. PR 3 goes first, or the two are one PR.
4. The docs: `docs/site/guide/connecting-agents.md`,
   `docs/site/cli/agent.md`, `docs/site/cli/serve.md` if it names the
   command, `docs/dev/hosting/agent-connections.md`, and
   `docs/dev/agents/agent-serving.md`, which becomes
   `agent-listening.md` with its line in `CLAUDE.md`.

What stays:

- `agency serve http`, `agency serve mcp` and `agency local serve`.
- The folder `lib/serve/agent/` and the file names in it. They are not
  seen by a user, and moving them makes the diff hard to review.
- `<agent home>/serving/`, the registry's folder. Renaming it is one
  constant, and the owner can ask for it.

`/listen` inside a running session is not in this plan.

## Changed in review

The review of the PR changed four things in the sections above.

- **`isConnected` became `checkConnection`,** which returns `"accepted"`,
  `"refused"` or `"unreachable"`. The boolean answered true for an agent
  that could not be reached, which its name did not say.
- **It sends a new message, Check (`GET /connection`),** and no longer
  List. List runs the other agent's `tools` node. Check is answered from
  the connection alone.
- **A page of output ends at a line break,** and `maxChars` must be a
  whole number above zero.
- **A value in `keyHashes` must be a hash,** checked when the handler is
  made.

## Decided by the owner on 2026-12-06

1. PR 1 includes the machine-wide functions, and the command line gets
   `agency jobs output <id>` so it can do everything they do.
2. `isConnected` is added.
3. A host can keep hashes of its keys, through `keyHashes`.
4. The word is "listen".

## What this plan leaves out

- **A job's ending starting a turn.** Perry's engine can do this with
  what exists: it notices the ending and sends the chat a message.
- **Jobs that are Agency programs, and sub-agents as jobs.**
- **Reading only the wanted bytes of a job's output from disk.**
- **Following a running job's output from the command line.**
- **ADI-397,** `describe` failing on `std::jobs` and `std::safeBash`.
  Perry's tool picker leaves both out, and neither spec needs them
  there.
