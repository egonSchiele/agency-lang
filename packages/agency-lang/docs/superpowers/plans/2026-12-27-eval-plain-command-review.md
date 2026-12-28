# Review: run a command that is not an Agency program (#754)

The approach is right. A statelog written by the harness is the smallest change that makes storage, grading, labeling, and upload work, and one PR is enough. Four things need fixing in the plan first. Two of them I reproduced with the built CLI, one I reproduced with the built extractor, and one follows from reading the grading code.

Paths are relative to `packages/agency-lang`.

## Must fix

### 1. Long output loses its end, which is the part the plan promises to keep

The plan keeps the last 100,000 or so characters of stdout, "since the final answer usually comes last". A second cap undoes that. `capValue` (`lib/eval/extract.ts:413`) limits every recorded output to 100,000 **bytes of JSON** and keeps the **start**. Quotes and escaped newlines count towards the limit, so a 100,000-character tail is always over it.

I logged a long stdout ending in `FINAL ANSWER: 42` with `StatelogClient`, then read it back with `extractEvalRecord`, which is what grading uses:

```text
kept 100,000 chars   the statelog ends with the answer: yes   graders see: "...line of pro…[truncated 5884 bytes]"
kept  90,000 chars   the statelog ends with the answer: yes   graders see: "...FINAL ANSWER: 42"
```

90,000 worked only because that text has few characters to escape. Output with many quotes, newlines, or non-English letters would still be cut.

**Change:** cut the tail by the byte length of its JSON, below the extractor's limit, and put a marker at the front saying how much was dropped. Share the limit with `extract.ts` instead of writing the number again.

**Test:** the planned test is in `spawnRunner.test.ts`, which never reaches the second cap and would pass with this bug. Test the output that a grader receives.

### 2. The time limit does not always stop the run, and a finished run can be recorded as a timeout

Step 2 relies on the existing time limit and process-group kill. `runCommandInSpawn` settles only on the child's `close` event (`lib/eval/run/spawnRunner.ts:165`), and `close` waits until every process holding the output pipes has exited. I ran two commands with a 6-second limit:

| Command | Result |
|---|---|
| Starts `sleep 25` in its own process group, then waits | Returned after 26 seconds. The group kill missed the `sleep`, and the harness waited for it. A process that never exits would hang the suite. |
| Writes `out.txt`, prints `done`, exits 0, and leaves `sleep 20 &` behind | Recorded as `timeout`, so it scores 0, although the command had finished. |

Coding agents often start dev servers and background shells, so this matters more here than it did for `agency agent`.

**Change:**
- At the limit, settle after the SIGKILL without waiting for `close`. `runShell` already does this, and its comment gives this reason (`lib/eval/shellCommand.ts`).
- When the command itself exits, wait briefly for the remaining output, kill the group, and settle with the command's own exit code.
- Say in the docs that a process which moved to its own group can outlive the run.

Add a test for each row of the table.

### 3. A `graders.ts` function that reads usage scores 0, which breaks the rule already decided

The decision is that a grader needing the agent's statelog stops the run, so a score always means the same thing. Step 5 makes such a function throw. `runGrader` catches the throw and returns a fail (`lib/eval/grading/gradeRun.ts:518-521`), and that fail is recorded and averaged in. The free full marks become a free zero, and the run's score still cannot be compared with an Agency agent's.

**Change:** throw a named error class that `runGrader` rethrows, so the pass ends with nothing recorded, the way `GradingInterrupted` does. The message should name the test, the grader, and `needsAgentStatelog: true`. The run directory is kept, so the author can fix the grader and run `eval grade --suite`.

With `--no-workdir-snapshot` there is no second chance to grade, so the message should say that too.

### 4. The plan does not say which record fields throw, and the obvious choice breaks `agentSeconds`

The plan says "`record.events`, `record.metrics.costUsdTotal`, or similar fields". The `agentSeconds` grader, which the plan lists as working, reads `record.metrics.promptWaitMs` (`lib/eval/gradersJson/build.ts:84`). Protecting all of `metrics` would break it.

**Change:** list the fields in the plan.
- **Throw:** `events`, `threads`, `interrupts`, `incomplete`, and in `metrics`: `llmCalls`, `toolStarts`, `toolEnds`, `toolCounts`, `models`, `tokensInTotal`, `contextTokensTotal`, `tokensOutTotal`, `costUsdTotal`.
- **Stay readable:** times, `metrics.promptWaitMs`, `evalValues`, `evalOutputs`, and `errors`, which holds the harness's own error.

Add a test that grades one of these runs with `agentSeconds`.

## Should fix

### 5. The plan does not mention `reported`, the existing record for agents that write no trace

The `run` row already has a `reported` field, described as "What the harness reported, for a run whose agent wrote no trace" (`lib/runDirectory/annotations.ts:123`). The Harbor importer fills it for Pi with models, tokens, cost, and times.

It cannot replace the harness-written statelog, because workdir storage, grading, and labeling all need a trace. But the two conflict: `withReported` ignores `reported` as soon as a run has any events (`lib/runDirectory/list.ts:232`). The follow-up the plan leaves for later, reading cost from a tool's own JSON output, would naturally use `reported` and would have no effect.

**Change:** add this to the key decisions, and say that the follow-up will change `withReported`. Also add `docs/dev/evals/eval-tracking.md` to the docs list, since it states the rules for runs with no trace.

### 6. A command that does not exist would look like an agent that ran

`agentStart` is written before the command starts, so a typo such as `cluade -p {input}` would leave a trace. With `gradeWhenAgentFails`, the graders would then score a workdir no agent touched, and any check that the starting files already satisfy would earn points. Today that run has no trace and scores 0.

**Change:** when the command never started (not found, or over the argument size limit), leave no statelog. Add a test.

### 7. Read the marker in one place

`flags.agentStatelog: false` on the `run` row is the right marker. It follows `workdirSnapshot: false`, and it travels with `eval upload`. Three places will read it: the run summary, `gradeRun`, and the `eval grade --suite` check. Give them one shared function.

The statelog file on its own has no marker, so a trace copied out with `agency logs extract` looks like an Agency run that made no LLM calls. `StatelogClient` already writes a `runMetadata` event when given `metadata: { tags: [...] }`, and one tag would make the file describe itself. I checked that the event is written. `logs outline` and `logs search` do not show it.

### 8. A test's input can be read as an option

The plan's example is `claude -p {input}`. The input stays one argument, but the program can still read it as an option. I ran `--agent-cmd "node {input}"` with the input `--version`, and it printed Node's version. A suite from a git URL could turn on an agent's options this way.

**Change:** where the tool supports it, use `--` before `{input}` in the examples, as the existing `agency agent ... -p -- {input}` example does. Explain why in the docs. The proposed `sh -c 'mytool "$1"'` form has the same gap.

### 9. Say plainly that the command gets every environment variable

Leaving `.env` out of the workdir does not hide keys. The command inherits the whole parent environment, including every provider key (`lib/eval/run/spawnRunner.ts`, the `env` object). That is needed, since the agent needs its own key, and the guide already says it for `--agent-cmd`. The Safety section should say it as well, because the program is now an arbitrary one.

Reuse the list of variables to remove. `NOT_INHERITED` in `lib/stdlib/spawn.ts` already holds these two for the same reason, along with the `AGENCY_IPC` prefix.

### 10. Smaller points

- **Loading graders (step 4).** The graders are loaded before the run, but `snapshot()` discards them and returns only files (`lib/eval/gradersJson/load.ts:24`, `lib/eval/grading/gradingModule.ts:75`). The snapshot needs to carry the names of the graders that need the agent's statelog.
- **Graders from another copy of agency-lang.** A suite can resolve an older installed copy whose graders lack the new method. Call it as `grader.needsAgentStatelog?.()`, as `externalFiles?.()` is called today.
- **Split characters.** `buf.toString()` on each chunk corrupts a multi-byte character that falls across two chunks. That was harmless for an error message, but stdout is now graded. Decode it as a stream.
- **The error type.** `error` needs a type from a fixed list. Name `runtimeError`: `traceEnding` and the viewer's `runStatus` treat only that one as a crash.
- **Mixed batches.** `--batch` can put Agency runs and these runs in one batch. Say that the batch cost is unknown if any run's cost is unknown.
- **The project's git repository.** The default workdir is inside the project, so `git` commands the agent runs can act on the user's repository. Add this beside the existing advice to use an `--out` outside the project.
- **The owner's question.** It is still open in the plan. Replace it with the decision, and give leaving such graders out as the alternative.

## What I checked and found correct

**What each consumer does with such a run.** I made a test command write the plan's events and ran the built CLI on the result.

| Consumer | Result |
|---|---|
| Grading, stored workdir | Works. A `costUsd` grader and an `errors` count also passed for free, as the plan says. |
| `runs list`, runs explorer (CSV) | Input, times, and status are right. Cost shows as 0, which step 6 fixes. |
| `logs traces`, `logs outline` | Show "0 calls" and "0 LLM calls" with a blank cost. A failed run shows its error. Step 6 does not cover these two. |
| `logs search` | Finds the error text. Does not find stdout or the `debug` event. |
| OpenTelemetry export | Sends nothing, because a turn with no model or tool call is left out. |
| Labeling, `eval upload` (read, not run) | Labeling needs only a trace. Upload sends the events and the `run` row, so the marker goes with them. |
| Optimizer | Not affected. It accepts only agent files. |

`eval-command-agents.md` names a third target kind as the place for this feature and gives no reason against it. Its description, "no statelog, output-only grading", needs updating.

**The flag.** `--no-agent-statelog` follows `--no-workdir-snapshot`, and the name says what is missing. Keeping it out of the suite is right: it describes the command, and suites never name one. Someone comparing two agents runs the suite twice, each time with that agent's flags.

**The grader list.** It is complete for the five kinds, the checklist judge, the goal judge, the match graders, and Agency test pairs. Only `number` and `count` read the trace. The counts of six tests out of 11 and four grader files in `evals/` are also right. `runSuite` is the right place for the refusal, since a broken grading module already fails there before any folder is created.

**Keeping `costUsd` a number.** I agree with the added field. Making `costUsd` null would break these:
- statelog's website, which validates it with `z.number()` and sums it, so one such run would make the whole list fail to load;
- `runs list` and `agency-eval-daytona`, which call `toFixed` on it.

The website's schema drops unknown fields, so `usageUnknown` is safe to add, but the site shows $0.00 until it is updated. The explorer's rows already allow a null cost. Document the pair of fields for people who read `runs list --json`.

**Safety.** Only `input` reaches the command line, after the command is split, and no shell runs. The working directory is the test's own workdir. `files/` and `setup` carry the trust a suite already has.

**Tests.** None needs a model. Most would fail on main. The `group.test.ts` case would pass on main if it builds its run from a fixture, because labeling any run with a trace already works, so drop it or make it use a real run. The `$0.00` check for Agency runs also passes on main, which is fine for a regression check.

**Size and repo rules.** One PR is reasonable. If it needs to shrink, the `debug` event can go first: a failed run's `error` event already carries the end of stderr. I found no conflict with the anti-pattern list or the rules on dynamic imports, objects, arrays, and types.
