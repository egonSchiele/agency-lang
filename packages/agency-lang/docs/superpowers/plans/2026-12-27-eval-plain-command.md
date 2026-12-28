# Eval: run a command that is not an Agency program (#754)

**Goal.** Let `agency eval run` run, grade, and list an agent such as Claude Code or Codex, which writes no statelog. The user says so with one new flag, and the harness writes a short statelog itself, so grading and every later command work on the run.

```bash
agency eval run --agent-cmd 'claude -p {input}' --no-agent-statelog --suite my-suite --grade
```

```text
my-suite/writes-hello/test.json      { "input": "Write hello to out.txt", "timeoutSec": 600 }
my-suite/writes-hello/graders.json   [{ "kind": "command", "name": "file-exists", "command": "grep -q hello out.txt" }]
```

Paths below are relative to `packages/agency-lang`.

## What is true today

I checked main at `65e72ba34`. None of this is built.

- **The failure is as reported.** I ran `sh -c 'echo hello > out.txt; echo done' {input}` against a small suite. The command succeeded, but the run ended `error` with "run completed but wrote no statelog" and scored 0. `gradeWhenAgentFails` did not help, because it needs a trace.
- **The work is lost.** The run directory holds an empty `statelog.jsonl` and the `run` row. `out.txt` is gone, because a workdir is stored only beside a trace. Stdout is not stored either.
- **Later commands need a trace too.** `agency label` skips a run without one, and the logs viewer says "No events found." `runs list` and `eval upload` accept it, with no input, output, or time.
- **A short statelog is enough.** I made a test command write the events in step 3 with `StatelogClient`. Grading, `gradeWhenAgentFails`, `--trials`, the stored workdir, `runs list`, and the input and output that `agency label` shows all worked with no code changes.
- **That test also showed the main problem.** Graders for LLM calls, cost, and repeated tool calls all passed with full marks, because the counts were 0.

What each grader reads:

| Grader | Reads | On these runs |
|---|---|---|
| `command`, Agency test pairs | workdir | works |
| `goal`, `checklist`, exact match, contains, similarity | output | works on stdout |
| `number` with `agentSeconds` | start and end times | works |
| `number` with any other measure, `count` | LLM and tool events | refused before the run |
| `graders.ts` function | anything | works unless it reads usage or events |

## Steps

1. **Add the flag and the target kind** (small effort, high impact). `--no-agent-statelog` is valid only with `--agent-cmd`. `resolveEvalTarget` returns a third kind, `commandWithoutStatelog`, with the same `tokens` and `label` as `command`. The `{input}` checks cover both. The `run` row records `flags.agentStatelog: false`, the way `--no-workdir-snapshot` records `workdirSnapshot: false`. One shared function reads that marker everywhere.
2. **Make the time limit hold** (medium, high). `runCommandInSpawn` waits for every process that holds the output pipes, which causes two bugs. Both affect Agency command agents today, so the fix covers both kinds.
   - A command that starts a process in its own process group outlives the limit. With a 3-second limit, one that started a 12-second `sleep` returned after 12 seconds. At the limit, the run will end at the SIGKILL without waiting for the pipes.
   - A command that exits 0 and leaves a background process is recorded as a timeout. When the command itself exits, the harness will wait one second for remaining output, kill the process group, and use the command's own exit code.
3. **Run the command without the Agency setup** (small, high). The new kind shares the spawning code. Its environment leaves out the variables that tie a process to its caller's run, using the list `std::spawn` already has. An `agency` program the agent starts then cannot write into this run. `NODE_OPTIONS` stays as it is, because a 512 MB heap limit would crash many Node tools. The workdir gets only the test's files, without the project's `agency.json` and `.env`.
4. **Write the statelog in the harness** (medium, high). A new `lib/eval/run/harnessStatelog.ts` uses `StatelogClient` and existing event types:
   - `agentStart` with the input, once the process exists;
   - `runMetadata` with a tag saying the eval harness wrote this file;
   - `debug` with the end of stderr;
   - `evalOutputRecorded` with stdout, minus trailing newlines, or nothing when stdout is empty;
   - `error` with type `runtimeError` when the command fails, holding the exit code and the end of stderr;
   - `agentEnd` with the duration.

   These are written after a timeout or a non-zero exit too, so the workdir is kept and `gradeWhenAgentFails` works. A command that never started (not found, or over the argument size limit) leaves no statelog, so no grader scores a workdir that no agent touched.
5. **Keep the end of long output** (small, high). `capValue` in `extract.ts` keeps the start of an output and allows 100,000 bytes of JSON. The harness cuts stdout from the front to fit that same limit, measured the same way, and starts it with a note saying how much was dropped. Both read one constant, in a new `lib/eval/valueCap.ts`.
6. **Refuse graders that need the agent's own statelog** (medium, high). `GraderOptions` gets `needsAgentStatelog`, beside `needsWorkdirToItself`. `count` graders set it, and so do `number` graders other than `agentSeconds`. The snapshot taken before any agent runs carries their names, and `runSuite` lists every test and grader that cannot work in one error. This applies to every such grader, whether or not it is `mustPass`. `eval grade --suite` makes the same check before it grades.
7. **Protect `graders.ts`** (small, medium). The harness cannot see what a function reads. On these runs, the fields listed below throw when read. That ends the grading pass with nothing recorded, and the message names the test, the grader, the field, and `needsAgentStatelog: true`. The run directory is kept, so the author can fix the grader and run `eval grade --suite`. With `--no-workdir-snapshot` the run cannot be graded again, and the message says so. Graders in `evals/` that read these fields set the option.
8. **Show unknown cost as unknown** (medium, medium). `RunSummary` and the batch statistics get an optional `usageUnknown: true`, read from the `run` row. A batch's cost is unknown if any run's cost is. `runs list` and the runs explorer leave cost, LLM calls, and tool calls blank. The trial lines and `eval run` print that the cost is unknown.
9. **Say what applies** (small, medium). At the start, print that `maxCostUsd` and `maxBatchCostUsd` cannot be enforced and only the time limit applies. Warn when a test's input starts with `-` and the command could read it as an option. The missing-statelog error for ordinary `--agent-cmd` runs names the new flag.
10. **Docs** (small, medium). Update the user guide and the five eval developer docs.

### Which record fields throw

| Part of the record | Throws | Readable |
|---|---|---|
| Top level | `events`, `threads`, `interrupts`, `incomplete` | `durationMs`, `startedAtMs`, `evalValues`, `evalOutputs`, `errors`, and the rest |
| `metrics` | `llmCalls`, `toolStarts`, `toolEnds`, `toolCounts`, `models`, `tokensInTotal`, `contextTokensTotal`, `tokensOutTotal`, `costUsdTotal` | `promptWaitMs` |

`agentSeconds` reads `durationMs` and `promptWaitMs`, so it keeps working. `errors` holds the harness's own error. The lists are typed by the record's own keys, so a field added later does not compile until someone decides which side it is on.

## Key decisions

- **Refuse at load.** Decided. A grader that needs the agent's own statelog stops the run before it starts, so a score always means the same thing. The alternative is to leave such graders out. That would let four more of the `evals/agency-agent` tests run for another agent, with scores that come from fewer graders than the Agency agent's.
- **A flag, with no detection.** If a missing statelog meant "not an Agency program", an Agency agent run with a stray `--log` would be graded without its cost and tool calls. A suite cannot set this, since suites never name the agent.
- **The harness writes a statelog, and there is no new output file.** The alternative is an empty statelog plus `stdout.txt`. That would need special cases in workdir storage, grading, labeling, the viewer, and upload. Its drawback is that a zero count could look real, which steps 6 to 8 prevent.
- **The `run` row's `reported` field does not replace this.** `reported` holds the usage and times an importer read from another harness, for a run with no trace. Workdir storage, grading, and labeling all need a trace, so it is not enough here. `withReported` in `lib/runDirectory/list.ts` also ignores it once a run has any events. A later change that reads cost from a tool's own output should put it in `reported`, and will have to change `withReported`.
- **`usageUnknown` is an added field.** Making `costUsd` nullable would be stricter, but statelog's website validates and sums it as a number. With the added field, `runs list --json` still has `costUsd: 0` beside `usageUnknown: true`, and the website shows $0.00 until it reads the new field.
- **An input that starts with `-` is a warning.** The harness cannot know how a program parses its arguments. `tool --prompt {input}` is usually safe, and `claude -p {input}` is not. There are no quoting rules.
- **Left out:** reading cost from a tool's own JSON output, the flag in `agency-eval-daytona`, and `logs traces` and `logs outline`, which still show "0 calls" for these runs.

## Safety

The command comes only from the user's command line. The only text from a test folder that reaches it is `input`, which becomes part of one argument after the command is split. No shell runs unless the user names one. The docs will show `{input}` as a script's argument, `sh -c 'mytool -- "$1" 2>/dev/null' _ {input}`, and warn against `{input}` inside the script text, where the test's text would run as code.

A program can still read that argument as an option. `node {input}` with the input `--version` printed Node's version. The examples put `--` before `{input}`.

The command inherits every environment variable, provider keys included, because the agent needs its own key. Leaving `.env` out of the workdir does not hide them. The docs will say so.

A test's `files/` can also hold settings another agent obeys, such as `.claude/settings.json`. That is the same trust a suite already gets for `graders.ts` and `setup`, and the docs will say so.

## Risks and unknowns

- **Existing suites.** Six of the 11 tests in `evals/agency-agent` have a grader that reads LLM or tool counts, so step 6 refuses them for Claude Code.
- **Project files can leak in.** By default the workdir is under `runs/` inside the project. Some agents read instruction files from parent folders, and `git` commands there act on the user's repository. The docs will suggest an `--out` outside the project. I have not tested this with a real agent.
- **Escaped processes.** A process that moved to its own group can outlive the run. The docs will say so.
- **Killing leftovers is new for Agency command agents.** A process an Agency command leaves in its own group is now killed when the command exits. Before, the harness waited for it if it held the pipes, and otherwise left it running.
- **Limits.** The default time limit of 60 seconds is short for these agents, and memory is not limited. The docs will say both.
- **The `ended` label can be wrong.** `endedFrom` searches the error message, which includes stderr, so a failed command that prints "interrupted" is labeled `killed`. This happens today, and the score is the same either way.

## Review

The review is in `2026-12-27-eval-plain-command-review.md`. I reproduced its four must-fix findings before changing the plan, and rejected none:

1. **Long output.** A 100,000-character tail and a 90,000-character tail with quotes both lost their final line in the record graders read.
2. **Time limit.** Both cases in step 2 happened with the built runner.
3. **Throwing graders.** An existing test in `gradeRun.test.ts` asserts that a grader that throws scores 0.
4. **`agentSeconds`.** `MEASURES` in `lib/eval/gradersJson/build.ts` reads `metrics.promptWaitMs`.

## Files, largest diff first

New: `lib/eval/run/harnessStatelog.ts`, `lib/eval/grading/agentStatelog.ts`, `lib/eval/valueCap.ts`. Changed: `lib/eval/run/spawnRunner.ts`, `runAgent.ts`, `runSuite.ts`, `seed.ts`, and `subprocess.ts`; `lib/eval/grading/gradeRun.ts`, `gradingModule.ts`, `baseGrader.ts`, and `types.ts`; `lib/eval/gradersJson/build.ts` and `load.ts`; `lib/eval/extract.ts`, `batchStatistics.ts`, and `runTypes.ts`; `lib/runDirectory/list.ts` and `annotations.ts`; `lib/agentTarget.ts`; `lib/config/config.ts` and `lib/stdlib/spawn.ts`; `lib/cli/eval/run.ts`, `grade.ts`, and `formatGrade.ts`; `lib/cli/runDirectory/list.ts`; `lib/runsExplorer/rows.ts`; `scripts/agency.ts`; four grader files in `evals/`. Docs: `docs/site/cli/eval.md`, and `eval-command-agents.md`, `eval-grading.md`, `eval-tracking.md`, `graders-json.md`, and `run-directory.md` in `docs/dev/evals/`.

## Tests

No test calls an LLM. The commands are small `node -e` and `sh -c` scripts.

- **`agentTarget.test.ts`:** the flag gives the new kind, and is an error without `--agent-cmd`, where it would do nothing.
- **`spawnRunner.test.ts`:** a child in its own process group does not hold up the time limit, and a command that exits 0 and leaves a background process is a success.
- **`harnessStatelog.test.ts`:** the Agency variables are absent and `NODE_OPTIONS` is unchanged, because either one would silently change the agent. Output past the cap reaches the eval record with its last line. A command that does not exist leaves no statelog.
- **`runAgent.test.ts`:** success, exit code 3, and a timeout each leave a statelog with the input and output. `.env` is not copied into the workdir.
- **`runSuite.test.ts`:** a real command is run and graded with a `command` grader and `agentSeconds`, which covers the issue. A suite with `llmCalls` and `count` graders is refused, names both, and never starts the command. A missing command with `gradeWhenAgentFails` scores 0 and runs no grader.
- **`gradeRun.test.ts`:** a function that reads `costUsdTotal` ends the pass with the clear message and records nothing, and one that reads `durationMs` passes.
- **`grade.test.ts`:** `eval grade --suite` refuses before it grades any run.
- **`list.test.ts`, `batchStatistics.test.ts`, `rows.test.ts`:** cost is unknown for these runs and still `$0.00` for an Agency run that made no LLM call.

After `make`, run a small suite through the built CLI: a passing command, a refused grader, a timeout, and long output.

## Delivery

One pull request, based on main.
