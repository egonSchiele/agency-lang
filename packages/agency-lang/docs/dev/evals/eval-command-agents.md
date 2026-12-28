# Command agents: running a CLI under `agency eval run`

`--agent-cmd '<command with {input}>'` runs a CLI as the agent instead of
compiling an `.agency` file (the positional `<agent>` argument) — the way
the bundled `agency agent` is benchmarked. This page is the architecture; user-facing rules live in
`docs/site/cli/eval.md` ("Command agents").

## The target union

`resolveEvalTarget` (`lib/agentTarget.ts`) returns a discriminated union:

```ts
type EvalTarget =
  | { kind: "file"; agentFile: string; node: string; label: string }
  | { kind: "command" | "commandWithoutStatelog"; tokens: string[]; label: string };
```

"What runs and what evidence it produces" is a property of the target
kind. `command` is an Agency CLI, which writes its own statelog.
`commandWithoutStatelog` is any other program, chosen with
`--no-agent-statelog` (see "Commands that write no statelog" below).

Commands come ONLY from the CLI flag, never from suite content: suites can
be remote git sources, and a suite that named its own agent command would
be remote code execution by suite. (Graders are the deliberate exception —
they are test-side code, and pulling a suite means trusting it.)

## Tokenize, then substitute

The command string is tokenized by a tarsec grammar
(`lib/eval/run/commandLine.ts`): whitespace splits, single/double quotes
group, adjacent chunks join (`--flag="a b"` is one token), and NOTHING
shell-like — no expansion, operators, or escapes, because no shell ever
runs. `{input}` substitution happens AFTER tokenization, per token, so a
hostile task is inert bytes inside one argv entry. `{input}` is required
exactly when the tests carry an input, and refused when they carry none —
`assertTargetMatchesInputs` (`lib/agentTarget.ts`) checks that once, before
any run, for command and file agents alike; an object task substitutes as
JSON. Two hard-won notes. Tarsec's
`between(char, char, manyWithJoin(noneOf))` takes ~14s to FAIL on an
unclosed quote, so `commandLine.ts` uses `quotedString` behind a
first-char guard instead. And `spawnRunner.ts` caps the argv byte total
before spawning, because the OS's own failure is an opaque E2BIG.

The input is inert to the harness, but the command can still read an argument
that starts with `-` as an option. `inputsReadAsOptions` finds such inputs
when no `--` comes before `{input}`, and `runSuite` prints a warning. It does
not refuse, because only the command knows how it reads its arguments.

## One pipeline, two runners

`runAgent` (`lib/eval/run/runAgent.ts`) serves both kinds; only two steps
branch. Seeding: command targets copy the input's `files` plus the
invoking cwd's `agency.json`/`.env` (`commandFilesToCopy`) and compile
nothing. Execution: file jobs fork over IPC (`makeSubprocessRunner`),
command jobs spawn (`runCommandInSpawn`, `lib/eval/run/spawnRunner.ts`).
A `commandWithoutStatelog` gets the input's `files` alone
(`testFilesToCopy`) and runs through `runCommandWithoutStatelog`. Both
command runners share `runCommand`, which owns the process.
Extraction, salvage, and error-writing are one shared path — that is the
reason to branch inside one pipeline rather than fork a parallel runner
class.

## The statelog handoff (why the eval record is the agent's record)

The spawn runner sets two env vars:

- `AGENCY_CONFIG_OVERRIDES` → `{ observability, log.logFile: <harness
  statelog path> }`. Every compiled Agency process applies this at
  RuntimeContext construction, and the var inherits through intermediate
  processes (the `agency` CLI wrapper is not a compiled agent; the
  `agent.js` it spawns is). So the agent's own record — tool calls, cost,
  interrupts, its whole process tree — lands exactly where the harness
  folds it into the run directory, and grading/judging work unchanged.
  This holds for a program that names its own log file for a run, such as
  a host that keeps a log in its own folder: the harness's path wins.
- `AGENCY_TRACE_ID` (`lib/config/config.ts`) → one trace id for the whole tree,
  ROOT INCLUDED: the harness mints the id (`runSuite`), and
  `resolveInvocation` (`lib/runtime/invocationOptions.ts`) uses it for a
  fresh run below an explicit per-invocation `traceId` and above `nanoid()`
  (before 2026-08-18 only the context-level client honored it, so the root
  run of a command agent minted its own id and the harness could not key
  its workdir). IPC descendants inherit identity anyway; the env var covers
  descendants started WITHOUT IPC (an agent shelling out to `agency run`).
  The eval FORK runner deletes this var from file-target child env
  (`evalForkOptions`) and passes the minted id as `identity.runId` on the
  run instruction instead, so a stray value cannot merge unrelated runs.
  A command that passes its own `traceId` writes its trace under that id.
  The fold refuses it, and `placeOrRecordRefusal` (`runSuite.ts`) records
  the test as an error run, keeps its staging folder, and lets the suite go
  on.

Two sharp edges, both mitigated: `runBundledAgent` merges flag-derived
config overrides ONTO the inherited env value ("env first, flags on top"),
so `--trace` in a command survives the handoff — but an explicit `--log`
still wins the logFile key, and the resulting missing-statelog error names
that cause. Concurrent line-appends to the shared statelog stay parseable
(per-event `appendFileSync`); writes are sequential in the dominant case
(parents block on children).

One more consequence of "the record is the agent's record": grading reads
the agent's OUTPUT from the statelog too, never from stdout. A grader's
`output` is the last `evalOutputRecorded` event (`lastOutput` in
`lib/eval/run/runAgent.ts`; `gradeRun` reads `evalOutputs` the same way).
So a command agent must call `evalOutput(reply)` (and `evalValue(prompt)`
for the input) from `std::statelog`, or every judge sees `output: null`.
The Agency agent does this in `oneShotAgent` (`agent.agency`), which also
keeps the recorded output clean — the `Session cost` trailer is printed
after the reply is recorded.

## Commands that write no statelog

`runCommandWithoutStatelog` (`lib/eval/run/harnessStatelog.ts`) writes the
statelog for a program that cannot. It uses `StatelogClient` and existing
event types: `agentStart` with the input, `evalOutputRecorded` with stdout,
`debug` with the end of stderr, `error` for a failure, and `agentEnd`. A trace
therefore exists, and storing the workdir, grading, labeling, listing, and
uploading need no special case. A `runMetadata` tag,
`written-by-eval-harness`, marks the file for anyone who reads it away from
its run directory.

- **A user says so with a flag.** The harness does not detect it. An Agency
  agent run with a stray `--log` also leaves no statelog, and it must not be
  graded without its cost and tool calls.
- **A command that never started leaves no statelog.** `agentStart` waits for
  the child's `spawn` event. With `gradeWhenAgentFails`, a trace would send
  the graders to a workdir no agent touched.
- **Stdout keeps its end.** `extractEvalRecord` keeps the *start* of a value
  over `EVAL_MAX_VALUE_BYTES`, counted as JSON. `keepEnd` cuts to that same
  limit first (`lib/eval/valueCap.ts` holds both), so graders see the final
  answer.
- **The environment is the caller's, without the caller's run.**
  `withoutCallerRun` (`lib/config/config.ts`) removes the trace id, the config
  overrides, and the IPC variables, as `std::spawn` does. An `agency` program
  the agent starts then cannot write into this run. There is no
  `NODE_OPTIONS` heap cap.

The trace has no LLM calls, tool calls, tokens, or cost, so every count in it
is 0 whatever the agent did. The `run` row says so with
`flags.agentStatelog: false`, and `ranWithoutAgentStatelog`
(`lib/runDirectory/annotations.ts`) is the one function that reads it. The
summary then carries `usageUnknown: true`. Graders that need a count are
refused; `eval-grading.md` has the rules.

The trace's one `error` event is the harness's own. The agent's errors were
never logged, so `record.errors` is unknown to a grader too. A grader reads
how the run ended from `ended` and `error`, which come from the `run` row.

The `run` row's `reported` field is a different thing. It holds the usage and
times an importer read from another harness, for a run with no trace.
`withReported` (`lib/runDirectory/list.ts`) ignores it once a run has any
events. Reading cost from a tool's own output would mean writing it to
`reported` and changing `withReported`.

`agency logs traces` and `agency logs outline` still show "0 calls" for these
runs, because they read the statelog alone.

## Process-group lifecycle (the part that bites)

The spawned command is `detached: true` — its own process group — and
every kill is a GROUP kill (`kill(-pid)`): wall clock, cost cap, and
signal forwarding. The bug this fixed: killing only the direct child left
the CLI wrapper's grandchild (the actual agent) running and spending for 8
more minutes, holding the harness's pipes open so `close` never fired.

A run does not wait for `close` to settle, because a process in another group
can hold the pipes for good:

- At a limit, `runCommand` sends SIGTERM, waits five seconds, sends SIGKILL,
  and settles.
- When the command itself exits, it waits one second for the rest of the
  output, kills what is left in the group, and settles with the command's own
  exit code. A background process the agent left behind does not turn a
  finished run into a timeout.

A process that moved to its own group survives the kill and can outlive the
run.

Detaching removes the tree from the terminal's foreground group, so the
harness's forwarding IS the delivery mechanism: SIGINT, SIGTERM, and
SIGHUP are forwarded as group kills, and a `process.on("exit")` hook reaps
the group with SIGKILL on any harness death. That forwarding lives in
`lib/eval/run/childSupervisor.ts`, shared with the forked file-target
children, and installs its listeners only while a child is live. A second
terminating signal is a force quit: SIGKILL to every live child, then exit. The one hole no supervisor
can close is SIGKILL of the harness itself — the orphaned tree's remaining
protection is EPIPE on its next write to the dead pipes. (File targets are
safer here: IPC children carry a disconnect watchdog and die with their
parent no matter how it dies; that chain covers every money-spending
descendant.)

Limits: `wallClock` from `eval.limits.wallClockSec` (per-test `timeoutSec`
overrides it), enforced by a SIGTERM-then-SIGKILL timer. Memory from
`eval.limits.memoryMb` (default 512) via
`NODE_OPTIONS --max-old-space-size`, so every Node process the agent
starts inherits the same cap — V8 heap of Node processes only,
weaker than the fork sandbox, acceptable because `command` targets are
Agency (Node) CLIs. A `commandWithoutStatelog` has no memory limit. Stdout is drained always (an unread pipe blocks a
chatty agent at ~64KB) and capped for display only — a deliberate
divergence from the fork runner, which FAILS the run at its stdout limit;
a benchmark must not zero a chatty-but-correct agent.

## Cost

The cost cap (`eval.limits.maxCostUsd`, default $50) has two feeds sharing
`makeCostCapTracker` (`subprocess.ts`): the fork runner adds up the `invocationUsage`
messages its child sends, one after each paid call with that call's spend
(`docs/dev/hosting/invocation-usage-accounting.md`), and
the spawn runner tails the statelog (`makeStatelogCostTailer`,
`lib/eval/run/costTail.ts` — promptCompletion events carry per-call cost).
The same tailer feeds the parallel status board's live cost column.
Enforcement lags by one LLM call; it is an accident stopper, not a budget.
A `commandWithoutStatelog` has no feed, so neither this cap nor
`maxBatchCostUsd` can stop it, and `runSuite` says so before the first test.
The fork runner stops its child with `stopChild`, so the child exits by
its own code and kills the commands it is running ("Stopping a child" in
`docs/dev/runtime/subprocess-ipc.md`).

## Provenance

Every run row a suite writes carries the target's label as its `agent`
flag. For a command target that label is the command string, verbatim.
Keep credentials in the environment, never in argv. The row's annotator
id is `agency-eval@<harness version>` (`harnessVersion()` in
`runSuite.ts`). This trades away file targets' sha-comparability (#733);
the harness version is what anchors comparisons over time.
