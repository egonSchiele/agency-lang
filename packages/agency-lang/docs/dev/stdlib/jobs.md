# Background jobs

A background job is a shell command that keeps running while the program
does other work, and after the program has ended.

```agency
startJob("./run-comparison.sh")      // "Started job-3fa9c1. ..." at once
jobOutput("job-3fa9c1")              // what it printed so far, and "running"
jobOutput("job-3fa9c1", wait: 300)   // returns when it ends, or after five minutes
stopJob("job-3fa9c1")                // stops it and everything it started
```

The same jobs through handles, for Agency code:

```agency
const job = start(shellJob("./run-comparison.sh", label: "comparison"))?
output(job)
stop(job)
```

Each read returns only the output this run has not read before. When the
job has ended, the report has its exit code.

## Where the code lives

| File | What |
| --- | --- |
| `lib/runtime/jobs/jobRecord.ts` | The record's schema, the id check, the file names, and reading and changing a record. |
| `lib/runtime/jobs/jobRunner.ts` | What the runner process does: run the command, copy its output, watch for `stop`, write the ending. |
| `lib/runtime/jobs/detachedJobs.ts` | What a starter or a reader calls: launch, status, read output, stop, list, clean up. |
| `lib/runtime/jobs/heldJobs.ts` | The list of jobs a run holds, and how a checkpoint's list is merged in. |
| `lib/runtime/jobs/jobEndWatcher.ts` | The watch the REPL runs to print a line when a job ends. |
| `lib/runtime/jobs/progressText.ts` | Keeps a progress bar's last state: the text after the last carriage return on each line. |
| `lib/stdlib/jobs.ts` | The helpers the Agency side calls, each reading the run. |
| `stdlib/jobs.agency` | `std::jobs`: `shellJob`, `start`, `status`, `output`, `stop`, and the tools `jobOutput`, `stopJob`, `listJobs`. |
| `stdlib/safeBash.agency` | `JobHandle`, `startShellJob`, and `startJob`, beside `safeBash`, because all go through `approvedPlan`. |
| `lib/cli/jobs.ts` | `agency jobs`, `agency jobs output <id>`, `agency jobs stop <id>`, and `agency jobs clean`. |
| `lib/stdlib/agentDriver/jobControl.ts` | What a front-end outside any run calls: a session's jobs, and every job on the machine. |
| `lib/stdlib/cliJobLine.ts` | The line the REPL prints when a job ends. |

## The folder

Each job has a folder, `<agency home>/jobs/<id>/`, which is
`~/.agency/jobs/<id>/` unless `AGENCY_HOME` says otherwise. It holds:

- `record.json`: the command, its label and folder, its time limit, its
  state, how it ended, the pid and start time of the runner and of the
  command, and the job's token.
- `stdout.log` and `stderr.log`: everything the command printed.
- `claim`: made once, by the runner or by a starter that gave up waiting
  for it (see "The runner").
- `stop`: present when someone asked the job to stop.

The jobs folder and each job's folder are made with `privateDir`, mode
`0700`, and checked on every read as well as on the first write. Whoever
can write a job's folder can stop the job and forge its record.

A job's output stays on disk after the job ends, secrets and all, until
`agency jobs clean` removes the folder. Nothing else removes one.

**An id is checked before it is a path.** An id is `job-` and six hex
digits. `jobDir` throws for any other text, so an id from a command line
or a checkpoint, such as `../../x`, never becomes a path.

**A folder is never reused.** `launchJob` makes the folder with
`privateDir(..., { mustBeNew: true })` and picks another id when the
folder exists. Folders stay until someone cleans them, so after a few
thousand jobs a new id would otherwise match an old one, and the new job
would write into the old job's files and obey its `stop` file.

**A record is replaced whole.** Every write goes to a sibling file that is
renamed over the record, so a reader never sees half a record. The node
host checks, after it opens a file, that the path still names the file it
opened. A read that lands on a rename fails that check, so `readRecord`
and `changeRecord` try again (`RECORD_READ_ATTEMPTS`). Only a missing
record reads as null: a record that cannot be read throws, so a failed
read is never taken for a job that does not exist.

## The runner

A process of its own owns each job: the runner,
`node dist/lib/runtime/jobs/runnerMain.js <dir>`. Only a parent can learn
how its child ended, and the program that started the job may be gone by
then, so the runner is the command's parent. The runner is a small entry
file that loads only the Node host and `jobRunner.ts`. Starting the whole
`agency` command line took several seconds on a busy CI machine, which is
too long to wait for. `runnerScriptPath()` finds the file in the package's
build, under vitest too, so a test that starts a real runner needs a build
first.

`launchJob` writes the record, starts the runner with
`host.subprocess.startDetached`, and waits for the runner to write its
pid. Everything the runner prints goes to `runner.log` in the job's
folder. The wait lasts up to `START_WAIT_MS` (30 seconds) while the runner
process is alive, since node can start slowly on a busy machine. A runner
that exits before it claims the job ends the wait at once, and the start
fails with the end of `runner.log` in its message. The runner:

1. Runs nothing when the record no longer says `running`, a `stop` file is
   there, or it cannot take the claim.
2. Writes its pid and start time, opens the two output files, starts the
   command through the host, and writes the command's pid and start time.
   The pid is written, and the files opened, before the command starts, so
   a failure in either ends the job with a note and runs nothing.
3. Every quarter second, appends what the command printed to the two
   files, and aborts the command when a `stop` file appears. The host then
   sends `SIGTERM` to the command's process group, and `SIGKILL` two
   seconds later.
4. When the command ends, appends the last output and writes the ending:
   `ended` with the exit code, `stopped`, `timedOut` at the job's limit, or
   `ended` with a note naming the stream that passed 10 MiB.

**The claim decides who owns a slow start.** When the runner has not
written its pid in time, `launchJob` tries to take the claim. The claim is
a file created only if it is not there, which the platform does in one
step, so exactly one of the runner and the starter ever holds it. A
starter with the claim writes an `ended` record and reports the start
failed, and a runner that starts later finds the claim taken and runs
nothing. A starter without the claim learns that the runner got there
first, so the start succeeded. A read and a write of the record cannot
decide this, because another process can write between them, which is
why the claim is a file of its own. So a start the model was told had
failed never runs.

The record has one writer at a time: the starter until the runner holds
the claim, then the runner, and a reader only once the runner is gone.
There is no heartbeat, so a runner that is alive but stuck reads as
`running` until the job's time limit.

A limit in minutes times 60000 is often a hair off a whole number (4.1
minutes is 245999.99999999997 ms), so `launchJob` rounds it, and
`writeRecord` refuses a record the schema would refuse to read back.

## When the runner dies

The host starts every command in its own process group. A runner killed
with `SIGKILL`, or lost to a reboot, leaves its command running, with
nothing enforcing its limits and nothing collecting its output. So a job
with no runner is stopped.

Every reader applies the rule: `jobStatus`, `requestStop`, a listing, and
the REPL's watch. When a record says `running` and its runner is gone:

1. If the command's process is alive and its start time matches the
   record, its group is stopped through `host.subprocess.stopGroup`, and
   the note is `The job's runner died, so its command was stopped.`
2. If the start time cannot be read (no usable `ps`), nothing is signalled,
   and the note names the pid that may still be running.
3. The record is written as `ended`, but only if it still says `running`.
   A runner that wrote its real ending and exited a moment before keeps its
   exit code.

A runner is gone when its pid names no process, or names one whose start
time differs from the record's by more than two seconds: after a reboot
the system may have given the pid to another process. The start-time
check is `processStartedAt`, which `agency attach` uses for the same
purpose (`lib/host/node/processStartTime.ts`). A pid whose state cannot be
read is taken as alive.

The start-time check runs `ps`, which blocks the process until it
returns, and every status read of a running job would make one: the
REPL's watch reads each running job every second. So a runner that passed
the check is not checked again for `START_TIME_RECHECK_MS` (30 seconds).
The times are kept per process in a `processSlot`. A dead runner whose pid
was reused in that window is noticed up to 30 seconds late.

A record that says `running` with no runner pid is a launch in progress,
until it is older than two launch waits. Then either the starter died
while it waited, or the runner died after it took the claim and before it
wrote its pid. Either way the command never started, so a reader ends the
job.

## The jobs a run holds

A run keeps the jobs it started on its context, `heldJobs`: each job's
handle, how many characters of each stream this run has read, whether a
read has returned the job's ending, and the job's token. Reads move only
this run's positions, never anything on disk, so `agency jobs` or another
session can read the same job without moving this run's place.

**The token.** `launchJob` writes 128 random bits into the record, and the
run that started the job keeps them beside the id. It is kept off the
handle, which Agency code sees. Every read, wait, and stop goes through
`heldJobStatus`, which treats a job whose token is not the run's as a job
that does not exist, and does nothing to it. A checkpoint is a file a
person can edit, and a server that does not sign checkpoints hands them to
its clients. Without the token, adding another session's job id to a
checkpoint would let a run read that job's output and stop it with no
interrupt.

The list is on the context, not in an Agency global, because each branch
of a `fork`, and each parallel tool call, gets its own copy of a module's
globals. A job started in a parallel tool call would be forgotten when its
branch ended. The context is one for every branch of a run.

The list is saved in every checkpoint, beside `spawnCount`, and in
`checkpointSchema`, which drops any key it does not list. A resume in
another process gets the list back, and `jobOutput` carries on from the
saved positions. On a restore, `adoptHeldJobs` keeps every job the run
already holds and adds the checkpoint's, as a restore never lowers
`spawnCount`: a job is real work outside the run, and a list that forgot
it would leave it running with nothing to stop it. For a job in both, the
checkpoint's read positions win. They are run state, like the
conversation, so a rewind replays the reads made after it and returns the
same output again. An entry whose id is not a job id is dropped, since a
checkpoint is a file a person can edit.

The list never shrinks. A long session's list grows with every job, and so
does `listJobs()`.

**A held job with no record here.** A session moved to another machine
brings its list and not the jobs' folders. A held job whose record is not
on this machine reads as ended, with a note that says it may still be
running where it was started, or that its folder was cleaned. A read of
it is not marked as read, so when the session goes back to the machine
that has the job, its real ending still shows as unread. Naming the
machine on the handle (the spec's `where`) is left for the plan that
moves jobs between machines.

At most `MAX_RUNNING_JOBS` (8) of the held jobs may be running or starting
at once. `_launchJob` counts the running ones, which needs reads, then
checks the count plus `startingJobs` and raises `startingJobs` with no
`await` between the two, so of two parallel starts at seven running,
exactly one passes.

## Approvals

`startJob` raises exactly what `safeBash` raises for the same command. Both
go through `approvedPlan`, which plans the command, returns a refusal, and
raises every effect of the plan. `startShellJob` is the one path to a
launch: it starts the job only after `approvedPlan` returns success.
`_launchJob` runs a command with no interrupt of its own, as `_bash` does
in `runBash`, and it is safe for the same reason. Do not add a caller that
skips `approvedPlan`.

Only a plan that starts a shell becomes a job: a plan of kind `bash`, or a
narrow line of kind `steps` (`startsShell`). `startJob` runs every other
plan, such as a file read, `echo`, or an `agency` line, in the foreground
the way `safeBash` runs it, with a line in front of its output saying so.
`start` refuses such a plan and runs nothing; its approvals are still asked
first, because the plan's kind is known only after `approvedPlan`.

A job's line runs whole in the job's own process, where nothing checks it a
step at a time (`docs/dev/stdlib/safe-bash.md`, "Each step is checked just
before it runs"). So a narrow line becomes a job only when it is one
command, or a `cd` and one command (`jobShape`). `startJob("cd app && pnpm
dev")` asks `std::exec` for `pnpm dev` in `app`; at launch, `jobLaunch`
resolves the `cd` again and gives the step the check the runner gives a
foreground step (`checkedStep`). It starts nothing if the folder, or a path
the step names, now leads somewhere else, and otherwise starts `pnpm dev`
in `app`. Any other line of several
steps asks `std::bash` as a job and runs whole (`asJobPlan`), while the
same line keeps its narrow questions in the foreground.

An "always approve" rule pins `command` and `cwd` for `std::bash`, and
`command`, `args`, and `cwd` for `std::exec`. Neither pins `timeout`, so a
rule saved for a command in the foreground also approves it as a job.

`jobOutput`, `stopJob`, `listJobs`, `status`, `output`, and `stop` raise
nothing. A job exists only because its command was approved, its output is
what `safeBash` would have returned under the same approval, and stopping
it can only undo what that approval allowed. Each acts only on a job the
run holds, checked by the job's token, so a call never reaches a process
the run did not start, even from an edited checkpoint.
Stopping a job the run does not hold is a person's action, at a terminal
with `agency jobs stop`.

**A job cannot start inside a `run()` subprocess,** as `spawn` cannot. Code
in a `run()` child is sandboxed, and a job would outlive the child with
nobody holding it. `startShellJob` refuses before any approval is asked,
and `_launchJob` refuses again.

## The sandbox

On a host with a shell sandbox, a job's command runs in it, as a foreground
line does (`docs/dev/stdlib/safe-bash.md`, "The sandbox").

**Most programs have no sandbox, and their jobs run as they always did.**
A host has one only when the program that builds it passes one
(`nodeHost({ sandbox })`). `agency run`, `agency agent` and the default
host pass none. Off a Mac, or inside another sandbox, the host has none
even when given one. With no sandbox, `outsideSandbox` is ignored, no leave
question is raised, and the record carries no sandbox. So the way to opt
out is to build the host without a sandbox, and one job leaves it with
`outsideSandbox`.

- **The record carries the whole sandbox** (`JobRecord.sandbox`). The
  runner is a process of its own and knows nothing of the starter's host,
  so `runnerMain.ts` reads the record and builds its host with that
  sandbox. A record written before this has none and runs outside, as it
  always did. The record's schema is strict, so a field added to
  `ShellSandbox` must be added to `ShellSandboxSchema` in `jobRecord.ts`
  as well, or a sandboxed job's record will not read back. A test reads
  one back with every field.
- **A job meant for the sandbox never runs outside it.** `_launchJob`
  refuses when the host has no sandbox to put in the record, and the
  runner's host refuses a sandboxed run it cannot sandbox. The job then
  ends with that error as its note.
- **The proxy for the sandbox's sites runs in the runner**, so the job
  keeps its network after the program that started it ends.
- **A failed job says it ran in the sandbox.** A job returns "started" at
  once and fails later, in its log, where the note a failed foreground
  command gets never appears. So the runner writes it into the record's
  `note` (`sandboxedEnding`), which `jobOutput` returns: what the sandbox
  allows, and that the job can be started again with `outsideSandbox`. A
  site the proxy refused is named there too. The words come from
  `lib/host/sandboxNotes.ts`, which a foreground command's note also
  comes from.
- **The sites a job was refused are a field of the record**
  (`JobRecord.blockedSites`, and `blockedSites` on a job's summary and
  report, and on `MachineJob`, which is what a front-end that lists every
  job on the machine reads). A foreground command tells the front-end
  through the host's
  `onSandboxBlocked`. A job cannot: the runner builds its own host, in
  another process, and that callback belongs to the program that started
  the job. So a front-end that shows blocked sites reads them from the
  jobs it holds, without reading them out of the note's sentence. The
  field is written when the job ends, and is absent when no site was
  refused.
- **`outsideSandbox`** on `startJob`, `startShellJob` and `start` is the way
  out. It raises the leave question a foreground line raises. Without it a
  job that needs what the sandbox blocks could not run at all.
- **A sandbox in a record is trusted as written.** Anything that can write
  a job's folder can already replace its command, so the record's sandbox
  is no weaker a guard than the record's command.

## What stops a job and what does not

A job stops when it is stopped (`stopped`), when it reaches its time limit
(`timedOut`), and when it prints more than 10 MiB on one stream (`ended`,
with a note). A command that fails after it started ends as `ended` with
the error in the note.

A pause, the end of a turn, the end of the run, and the end of the program
do not stop a job. `cleanup()` stops nothing.

One kind of caller does stop jobs: a front-end that runs each turn of a
session as a new run, resumed from a checkpoint. A turn that is cancelled
or fails goes back to a checkpoint taken before the turn's jobs started,
and nothing would hold them. Such a front-end learns of each job as it
starts, through `InvocationOptions.onJobStarted`, and stops the jobs of a
dropped turn. Two files are kept for it, which nothing in this package
calls. `lib/stdlib/agentDriver/jobs.ts` reads the jobs a run holds from
the checkpoints of the interrupts it paused on (`heldJobsOf`, which merges
all of them, since two parallel tool calls can pause at different times).
`lib/stdlib/agentDriver/jobControl.ts` lists, reads and stops them
(`sessionJobs`, `sessionJobOutput`, `stopSessionJob`, `stopDroppedJobs`).
See "A front-end outside any run". `agency agent` needs
neither: its session is one run, which holds its own jobs. A program that starts a job
and returns exits at once and leaves the job running, so nothing in the
standard library may start a timer that outlives its call: the host
clock's timer keeps a process alive.

Escape and a guard trip do not stop a job either. They do end a
`jobOutput` wait:

- **Escape** throws `leafCancel(...)`, which keeps the cause, so the REPL
  still reads it as an interrupt and not a kill.
- **A time guard trip** returns from the wait without throwing, and the
  next step raises it as `std::guard`, so every handler sees it and can
  grant more time. `jobOutput` waits and reads in two statements, so a
  handler that rejects the trip leaves the output for the next read.

## `agency jobs`

`agency jobs` lists every job on the machine, newest first, with its state,
running time, and label. `agency jobs stop <id>` stops one, and refuses
text that is not a job id. `agency jobs clean` removes the folders of the
jobs that are not running. `agency jobs output <id>` prints everything a
job has written so far, standard output to standard output and standard
error to standard error, and exits. It does not follow a running job, and
it moves no run's read position. None of them runs Agency code, so they
need no run and no policy. A listing reads each job as any reader does, so
it ends a job whose runner has died, and stops its command.

`printJobOutput` sets the exit code and does not call `process.exit`. A
job's output can be megabytes, and an exit right after a write to a pipe
cuts the output short.

## A front-end outside any run

`std::jobs` is for code inside a run: each of its functions acts on the
jobs the calling run holds. A program that drives runs from TypeScript,
such as an app with a jobs screen, is outside every run. It imports
`agency-lang/stdlib-lib/agentDriver/jobControl.js`, which has two groups
of functions.

```ts
const result = await main(start);            // the run pauses and returns
const jobs = heldJobsOf(result.interrupts);  // the checkpoint's `heldJobs`

await sessionJobs(host, jobs);
await sessionJobOutput({ host, jobs, id, from: { stdout: 0, stderr: 0 }, maxChars: 65_536 });
await stopSessionJob({ host, jobs, id });
```

**The `session*` functions act on the jobs a session holds.** The
front-end passes the list of held jobs, which it reads from a paused run
with `heldJobsOf`. Each function checks the job's token, as the run does,
so a list built from an edited checkpoint reaches no one else's job.

```ts
await machineJobs(host);
await machineJob(host, id);
await machineJobOutput({ host, id, from, maxChars });
await stopMachineJob(host, id);
await removeEndedMachineJobs(host);
```

**The `machine*` functions act on any job on the machine.** They do what
the `agency jobs` commands do, and they take no token for the same reason:
they are a person's actions at their own screen. Nothing in this file is
reachable from Agency code, so a run still acts only on the jobs it holds.

- **`MachineJob` is built field by field from the record.** The token and
  the process ids never leave, and a field added to the record later is
  not sent until someone adds it to `machineJobOf`.
- **An id is checked before it is a path.** Each `machine*` function
  returns null for text that is not a job id. `jobDir` throws for such
  text, and a front-end's route should not have to catch that.
- **Reading output moves nothing.** `sessionJobOutput` and
  `machineJobOutput` take the positions to read from and return the
  positions to pass next time. The run's own read position is in its held
  job, so the model's next `jobOutput` still returns everything the model
  has not read.
- **A page ends at a line break.** A stream longer than `maxChars` comes
  back a page at a time, and each page's carriage returns are collapsed by
  themselves. So `pageFrom` in `detachedJobs.ts` ends a page after its
  last newline. A page that ended inside a line would show a progress
  bar's old state joined to its new one: `10%\r20%\n` cut after the `\r`
  reads as `10%` and then `20%`. A line longer than a page is cut at
  `maxChars`, but never between the two halves of one character.
- **The end of a running job's output can be half a line.** The newline
  rule covers the boundary between two pages. It does not cover the end of
  the file, where a running job is often in the middle of a line. A
  front-end that polls a live progress bar reads `10%\r` on one poll and
  `20%\r` on the next, and joined they read `10%20%`. Holding back a
  partial last line is no fix, since a bar that never prints a newline
  would never show. A screen that shows live output has to treat its last
  line as one the next poll may replace. Nothing here does that for it.
- **`maxChars` must be a whole number above zero.** Both readers throw for
  anything else. A page of nothing would never move the positions, and a
  NaN would come back as the next position.
- **`maxChars` caps what is returned, not what is read.** `jobOutputSince`
  reads the whole file and slices it. A front-end that asks once a second
  about a job with 10 MiB of output reads 10 MiB a second while that job
  is on screen.

## The agent

`jobTools()` returns `startJob`, `jobOutput`, and `stopJob`. In
`agency agent` the main agent and both coders carry them in the REPL
(`sessionJobTools()` in
`lib/agents/agency-agent/lib/cliTools.agency`, passed to `agencyAgent` in
`extraTools`). A one-shot run offers none: its turn is the whole run, so a
model that started a job could never read it. `agencyAgent` itself offers
no job tools. The main agent also gets `readSpill` and `grepSpill`,
because a long read is saved and previewed and the main agent has no shell
to read its path with.

**The jobs message.** `answerTurn` in `lib/agents/agency-agent/lib/answer.agency`
calls `addJobsNote()` before each turn's `agencyAgent` call. It adds a
system message, which expires when the turn's first `llm()` call returns,
listing each job that is running or ended and unread.

**The finish line.** The REPL calls `watchHeldJobs`, which reads the run's
held jobs every second and reports each one that ends since the watch
began, including a job that started and ended between two polls, by its
`endedAt`. A read that fails is tried again on the next poll. The terminal starts and stops the watch; the standard library never
does, for the reason under "What stops a job". The watch reads the list on
every poll, so a job started in any branch, or one that came back from a
checkpoint, gets its line. What `_runLineRepl` does with the line depends
on what owns the terminal. During a turn it writes the line. At the plain
prompt it clears every row of the prompt, writes the line, and draws the
prompt again with what was typed. While the slash menu, `/paste`, or
`$EDITOR` owns the terminal, it holds the line and prints it when the
prompt or a turn takes the terminal back.

**`/jobs`** lists the session's jobs, and `/jobs stop <id>` stops one. See
`docs/dev/agents/user-commands.md`.

`describeJobState` is the one place a state becomes words (`running`,
`exit 0`, `stopped`, `timed out`). Everything that shows a state uses it.
