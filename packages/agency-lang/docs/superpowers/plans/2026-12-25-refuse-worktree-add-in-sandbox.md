# Refuse a `git worktree add` that would stay in the sandbox, with advice that works

**Problem.** The sandbox blocks `git worktree add`, but only after Git has made the new branch. 0.61.1 refuses such a line before it runs, but only when Safe Bash has a rule for every command in it. Of 678 lines that agents sent, eleven mixed a worktree add with other commands in the sandbox, and 0.61.1 refuses two. The others run, fail and can leave a branch behind.

**Solution.** Find the add by reading the line's commands. Refuse it, and say what to send next. Also change two pieces of advice that tell an agent to put its script in a file.

This is the Agency part of Perry's command simplification plan. The owner approved it as three pieces: lines Agency can't read, `git -C`, and the rejection wording.

## Outline

- **1. Read the commands, not the plan's questions** (effort: small, impact: high)
- **2. Say what to send next, and make sure it works** (effort: medium, impact: high)
- **3. Stop advising a script file** (effort: small, impact: medium)

## 1. Read the commands

A broad line's plan names no git question, so the old check found nothing. `worktreeRefusal` in `stdlib/safeBash.agency` looks for `git worktree add` among the parsed commands. `afterGitLead` skips `-C <folder>`, so `git -C <folder> worktree add` is found too.

A line the parser can't read counts only when it starts with the add, after at most `cd <folder> &&`. Further in, the words can be text, as in a commit message.

**Still missed:** a line the parser can't read with another command before the add (`set -e; git worktree add …; ls {a,b}`), `git -c key=value worktree add`, and `bash -c '…'`.

## 2. Say what to send next

The first of these that fits decides:

| The line | What happens |
|---|---|
| up to its last add, leaves the sandbox | Refused, quoting that much of the line |
| has a `cd` in a group, in a pipe or beside `\|\|` | Refused, with the forms that leave |
| its first add leaves by itself | Refused, quoting that add, and saying to send any earlier commands first |
| is only an add, and its folder has files in it | Runs, so Git's own error reaches the agent |
| anything else: `--force`, no branch, a path outside | Refused, with the reason and the forms that leave |

The first version of this plan told every such line to "run git worktree add in a call of its own". A review found that wrong for a lone add with no rule: the agent would send the same call again and get the same refusal.

A review of the code found two more problems, both fixed here:

- **Earlier commands were dropped.** `git fetch origin main && git worktree add … origin/main && pnpm install` was answered with the add alone, "then the other commands". That makes the worktree from an old `origin/main`. Now the quoted call keeps the fetch.
- **An existing folder let the whole line run.** A second add in the line would still leave its branch, and Git accepts an empty folder. Now only a lone add into a folder with files runs. An agent that sends the same add twice reads Git's "a branch named 'x' already exists".

A job of several commands never leaves, so a job is told to send the quoted call in the foreground.

## 3. Stop advising a script file

`SEARCH_ADVICE.unparsed` and `judgeRejection` said to "write the script to a file and run the file". That is the same script with a new question. Both now use one constant, `SIMPLER_COMMANDS`.

## Decisions

- **One check replaces the old one.** Every line the old one refused can be parsed, so the new one finds it.
- **Nothing is approved that wasn't before.** The refusal is a plain failure before any question.
- **A line with a `cd` in a group or a pipe, or beside `||`, gets no quoted add.** Such a `cd` may not move the commands after it, so the call could name the wrong folder.

## Tests

- `tests/agency-js/safe-bash-sandboxed`: each kind of line, on a host that runs nothing, and the quoted call itself.
- `lib/stdlib/safeBashGit.test.ts`: what counts as starting with the add.
- `tests/agency/safeBash.test.json` and `safeBashJudge.test.json`: the new wording.

## Files, largest change first

1. `tests/agency-js/safe-bash-sandboxed/fixture.json` and `agent.agency`
2. `stdlib/safeBash.agency`
3. `docs/dev/stdlib/safe-bash.md`
4. `lib/stdlib/safeBashGit.ts` and its test
5. `stdlib/safeBash/search.agency`
6. The generated pages in `docs/site/stdlib/`
