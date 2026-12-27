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

1. **Add the flag and the target kind** (small effort, high impact). `--no-agent-statelog` is valid only with `--agent-cmd`. `resolveEvalTarget` returns a third kind, `commandWithoutStatelog`, with the same `tokens` and `label` as `command`. The `{input}` checks cover both. The `run` row records `flags.agentStatelog: false`, the way `--no-workdir-snapshot` records `workdirSnapshot: false`.
2. **Run the command without the Agency setup** (small, high). `runCommandInSpawn` still does the spawning, time limit, and process-group kill. For the new kind it also returns stdout and stderr. It removes `AGENCY_CONFIG_OVERRIDES` and `AGENCY_TRACE_ID` from the environment, so an `agency` program the agent starts cannot write into this run. It leaves `NODE_OPTIONS` alone, because a 512 MB heap limit would crash many Node tools. The workdir gets only the test's files, without the project's `agency.json` and `.env`.
3. **Write the statelog in the harness** (medium, high). A new `lib/eval/run/harnessStatelog.ts` uses `StatelogClient` and existing event types:
   - `agentStart` with the input, before the command starts;
   - `debug` with the end of stderr;
   - `evalOutputRecorded` with stdout, minus trailing newlines, or nothing when stdout is empty;
   - `error` when the command fails, with the exit code and the end of stderr;
   - `agentEnd` with the duration.

   These are written after a timeout or a non-zero exit too, so the workdir is kept and `gradeWhenAgentFails` works. The command string is already on the `run` row as `flags.agent`.
4. **Refuse graders that need the agent's own statelog** (medium, high). `GraderOptions` gets `needsAgentStatelog`, beside `needsWorkdirToItself`. `count` graders set it, and so do `number` graders other than `agentSeconds`. The graders are already loaded before any agent runs, so `runSuite` checks them there and lists every test and grader that cannot work in one error. `eval grade --suite` makes the same check before it grades.
5. **Protect `graders.ts`** (small, medium). The harness cannot see what a function reads. On these runs, reading `record.events`, `record.metrics.costUsdTotal`, or similar fields throws an error that names the flag, and that grader fails with the message. Times and output stay readable. An author can set `needsAgentStatelog: true` to be refused before the run instead. Set it on the graders in `evals/` that read these fields.
6. **Show unknown cost as unknown** (medium, medium). `RunSummary` and the batch statistics get an optional `usageUnknown: true`, read from the `run` row. `runs list`, the runs explorer, and the trial lines leave cost, LLM calls, and tool calls blank. `eval run` prints "total LLM cost: unknown".
7. **Say which limits apply** (small, medium). At the start, print that `maxCostUsd` and `maxBatchCostUsd` cannot be enforced and only the time limit applies. The missing-statelog error for ordinary `--agent-cmd` runs names the new flag.
8. **Docs** (small, medium). Update the user guide and the four eval developer docs.

## Key decisions

- **A flag, with no detection.** If a missing statelog meant "not an Agency program", an Agency agent run with a stray `--log` would be graded without its cost and tool calls. A suite cannot set this, since suites never name the agent.
- **The harness writes a statelog, and there is no new output file.** The alternative is an empty statelog plus `stdout.txt`. That would need special cases in workdir storage, grading, labeling, the viewer, and upload. Its drawback is that a zero count could look real, which steps 4 to 6 prevent.
- **`usageUnknown` is an added field.** Making `costUsd` nullable would be stricter, but statelog's website validates and sums it as a number. With the added field, `runs list --json` still has `costUsd: 0` beside `usageUnknown: true`, and the website shows $0.00 until it reads the new field.
- **Long stdout keeps its end.** The log holds about 100,000 characters per value, and the final answer usually comes last.
- **Left out:** reading cost from a tool's own JSON output, and the flag in `agency-eval-daytona`. Both can follow separately.

## Safety

The command comes only from the user's command line. The only text from a test folder that reaches it is `input`, which becomes part of one argument after the command is split. No shell runs unless the user names one. The docs will show the safe form, `sh -c 'mytool "$1" 2>/dev/null' _ {input}`, and warn against `{input}` inside the script text, where the test's text would run as code.

A test's `files/` can also hold settings another agent obeys, such as `.claude/settings.json`. That is the same trust a suite already gets for `graders.ts` and `setup`, and the docs will say so.

## Risks and unknowns

- **Existing suites.** Six of the 11 tests in `evals/agency-agent` have a grader that reads LLM or tool counts, so step 4 refuses them for Claude Code. See the question below.
- **Project files can leak in.** By default the workdir is under `runs/` inside the project, and some agents read instruction files from parent folders. The docs will suggest an `--out` outside the project. I have not tested this with a real agent.
- **Limits.** The default time limit of 60 seconds is short for these agents, and memory is not limited. The docs will say both.
- **The `ended` label can be wrong.** `endedFrom` searches the error message, which includes stderr, so a failed command that prints "interrupted" is labeled `killed`. This happens today, and the score is the same either way.

## Files, largest diff first

`lib/eval/run/harnessStatelog.ts` (new), `lib/eval/run/runAgent.ts`, `lib/eval/run/spawnRunner.ts`, `lib/eval/grading/gradeRun.ts`, `lib/eval/run/runSuite.ts`, `lib/runDirectory/list.ts`, `lib/eval/batchStatistics.ts`, `lib/agentTarget.ts`, `lib/eval/grading/gradingModule.ts`, `lib/eval/gradersJson/build.ts` and `load.ts`, `lib/eval/grading/baseGrader.ts` and `types.ts`, `lib/cli/runDirectory/list.ts`, `lib/cli/eval/formatGrade.ts`, `lib/runsExplorer/rows.ts`, `lib/eval/run/subprocess.ts`, `lib/eval/runTypes.ts`, `lib/cli/eval/run.ts`, `scripts/agency.ts`, four grader files in `evals/`. Docs: `docs/site/cli/eval.md`, and `eval-command-agents.md`, `eval-grading.md`, `graders-json.md`, and `run-directory.md` in `docs/dev/evals/`.

## Tests

No test calls an LLM. The commands are small `node -e` scripts.

- **`agentTarget.test.ts`:** the flag gives the new kind, and is an error without `--agent-cmd`, where it would do nothing.
- **`spawnRunner.test.ts`:** the two Agency variables are absent and `NODE_OPTIONS` is unchanged, because either one would silently change the agent. Long stdout keeps its end.
- **`runAgent.test.ts`:** success, exit code 3, and a timeout each leave a statelog with the input and output. `.env` is not copied into the workdir.
- **`runSuite.test.ts`:** a real command is run and graded with a `command` grader, which covers the issue. A suite with `llmCalls` and `count` graders is refused, names both, and never starts the command.
- **`gradeRun.test.ts`:** a function that reads `costUsdTotal` fails with the clear message, and one that reads `durationMs` passes. This stops the free full marks from coming back.
- **`list.test.ts`, `batchStatistics.test.ts`, `rows.test.ts`:** cost is blank for these runs and still `$0.00` for an Agency run that made no LLM call.
- **`group.test.ts`:** a run from this flag can be labeled, since labeling skips runs without a trace.

After `make build`, run the example suite above once through the built CLI with an `sh` command.

## Delivery

One pull request, based on main.

## Question for the owner

When a grader that needs the agent's statelog is not `mustPass`, should the run be refused, or should that grader be left out? This plan refuses, so scores always mean the same thing. Leaving it out would let Claude Code run the `evals/agency-agent` tests whose only such grader is the small "rounds-used" one, but its scores would come from fewer graders than the Agency agent's.
