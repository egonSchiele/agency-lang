# Greps never ask a person

Revised after `2026-12-15-greps-never-ask-review.md`. The table at the end of "The design" says how each finding was settled.

> **For agentic workers:** use superpowers:executing-plans to carry out this plan task by task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** When an agent runs under an approval policy, a grep either runs or is refused with a message that tells the model what to write instead. It never waits for a person.

**Scope:** Greps only: a search command in a shell line, and the `grep` tool. When some other command in the line is what needs a person, the line still asks.

## Where things stand

I ran 121 search commands through the current planner and the built-in `recommended` policy, with no sandbox. Two of them are a lone `sed` and a lone `awk`, which are out of scope. The other 119 are in the appendix.

| | Today | After |
|---|---|---|
| Run without asking | 33 | 65 |
| Refused with a message | 0 | 54 |
| Ask a person | 86 | **0** |

Those are forms I thought of, one of each, so they say nothing about how often each is written. Three days of local logs do. 50 logged lines with a grep got the broad `std::bash` question:

| Why | Lines | After this plan |
|---|---|---|
| An unquoted `--include=*.ts` or `--exclude=*.ts` | 22 | The grep no longer makes the line ask |
| The line does not parse (`$(...)`, `for`, a typed-in script) | 14 | Refused |
| Every command is part of a search | 2 | Refused |
| Another command is the reason (`gh`, `ln`, `export`, a delete) | 12 | Asks, unless its grep has no rule either |

**Pass mark for the replay in Task 4:** no line asks because of its grep, and at least 18 of the first 22 no longer get the broad question. The logs hold no `-R`, no `| cut`, no `| awk`, no `{a,b}` and no `xargs grep`, so none of those needs to move from refused to running.

## Background

### How a shell line gets its questions

Safe Bash reads a shell line and works out what it does. If it understands every command, it asks narrow questions. A grep asks `std::grep` with the folder it searches, and `recommended` approves that inside the project. If it does not understand some part, it asks one broad question, `std::bash`, about the whole line. `recommended` has no rule for `std::bash`, so a person has to answer, unless the line runs in the sandbox.

So a grep reaches a person in four ways:

1. Safe Bash does not understand the line, and asks `std::bash`.
2. The line uses another search program, such as `rg`, and asks `std::exec`.
3. The grep is understood, but it searches a folder no rule approves.
4. The line is only a search, but something around it asks. For example, `grep -rn foo lib > hits.txt` asks to write a file.

The `grep` tool is separate from the shell, and it can reach a person the third way too.

### How the runtime settles a question

Every handler in the chain is asked. A rejection wins, then "ask a person", then an approval. When nothing settles the question, the run pauses and the program that started it has to answer.

One kind of run cannot pause: a served function call. For those the runtime turns "nothing settled it" into a rejection, after every handler has been asked (`ctx.cannotPause` in `renderVerdict`). This plan lets a single raise ask for the same treatment.

## The design

### Part 1: run the common forms

Safe Bash already writes its own version of a grep that searches folders, with the flags first and the values quoted. So it can take more forms safely.

| Form | How it runs |
|---|---|
| `--include=*.ts`, `--exclude=*.test.ts` unquoted | The value is written quoted. |
| `-m N`, `-q`, `-L`, `-x`, `-a`, `-I` | Added to `GREP_FLAGS`. `-m` must be a number. |
| `-R` | Runs as `-r`, which follows no link. |
| `-5` | `-C 5`, through the existing `digitFlag`. |
| `--ignore-case`, `--recursive`, `--context=3`, `--regexp=x` and the other long names | Mapped to the short flag. |
| `--color`, `--color=auto`, `--color=always` | `--color=never`. |
| `-e foo -e bar` | Both are written. The question shows the patterns joined by a newline, which grep reads as alternatives. |
| `egrep`, `fgrep` | `grep -E`, `grep -F`. |
| `grep -rn foo dist \| sort` | The searched folder's own name is left out of the excludes. `.git` still has no rule. |
| `cat f \| grep foo -A2` | A grep that reads a pipe is rewritten too, so a late flag is safe. |
| `git grep` with `-h`, `-A`, `-B`, `-C`, `-r` | Added to `GIT_GREP_FLAGS`. `-r` is dropped, since git grep always recurses. |
| `git grep foo -- 'lib/*.ts'` | Asks `std::grep` for the folder before the glob, here `lib`. |

`git grep --cached` stays without a rule. It reads the index, which can hold a file that is not on disk, so the walk in Part 3 could not see it.

I checked the grep flags, several `-e`, the rewritten pipe form and the git pathspec against the macOS grep and git. CI covers GNU grep.

### Part 2: refuse a grep nobody approved

**The runtime.** `interruptWithHandlers` takes one new option:

```ts
/** Reject with this text when no handler settles the interrupt, where it
 *  would otherwise pause the run to ask. Every handler is still asked. */
unanswered?: string;
```

`renderVerdict` checks it where it checks `cannotPause`. It names no effect and no tool. A stdlib helper calls it for Agency code:

```ts
export async function _raiseOrRefuse(raise: {
  effect: string; message: string; data: unknown; origin: string; refusal: string;
}): Promise<ResultSuccess | ResultFailure>
```

An approval returns success. A handler's rejection returns a failure flagged `rejected`, as a `raise` does. Nobody answering returns a plain failure with the refusal text. Such a raise never pauses, so it needs no resume code.

This means Safe Bash does not guess who will answer. A `handle` block that approves greps in one folder still approves them, and so does an approve-all policy or the sandbox's rule.

**The terminal handler is different.** `cliPolicyHandler` asks the person from inside the chain, so "nobody answered" never happens. Its policy is known, though, and it prompts whenever that policy has no answer. `std::policy` gets a function that says so, and Safe Bash refuses before raising when it is true.

**When this applies.** Only under a policy: the run has one, `cliPolicyHandler` is installed, or the program is a child process, whose parent holds the policy. A program with no policy asks as it does today.

**Which questions are refused when nobody answers:**

| Question | When |
|---|---|
| `std::grep` | always |
| `std::exec` | the program is a search program |
| `std::write`, `std::read` | every command in the line is part of a search |
| `std::bash`, line parses | every command is part of a search, or a search in the line has no rule of its own |
| `std::bash`, line does not parse | the text runs a search program |

A line asks about its searches first, so nobody approves a commit and then sees the line refused for its grep.

**What counts as a search.** The command word, by its last path segment: `grep`, `egrep`, `fgrep`, `zgrep`, `rg`, `ag` or `ack`. Also `git grep`, and the program a wrapper runs: `xargs`, `env`, `timeout`, `command`, `sudo`, `nice`, `nohup`, and `find`'s `-exec`. An argument does not count, so `cd ag`, `man grep` and `git commit -m "fix grep"` are not searches. When the line does not parse, the same names are looked for at the places a command can start.

**The messages** come from one function, `searchAdvice`. A broad question that a person or a policy rejects already explains itself (`broadExplanation`), and it now adds the same advice, so both paths say the same thing.

For a search Safe Bash cannot read:

```
This line was not run, and nobody was asked about it. <the existing reason>
Write the search as one plain command: grep -rnE 'pattern' folder --include='*.ts'. Write real paths and patterns in place of variables and $(...). Use 'a|b' for several patterns, and list several folders. You may pipe it to grep, head, tail, sort, uniq, wc, tr or cut -d ':' -f 1.
```

When the line does other work too, it starts with "Run the other commands in a line of their own." When the line does not parse, it says "Write simpler commands that do the same thing, or write the script to a file and run the file", since the line may be more than a search.

For a folder nobody approved:

```
This search was not run, and nobody was asked about it: your approval policy does not cover `/usr/include`. Search a folder it covers, or tell the user which folder you need so they can add it to the policy.
```

For a folder an Ask rule covers, adding the folder would change nothing, so the message differs:

```
This search was not run: a rule in your approval policy says to ask a person about searches of `/x`, and a search does not wait for a person. Search another folder, or tell the user, who can change the rule.
```

**The grep tool** raises through the same helper with the same two folder messages. `std::policy` imports `exists` from `std::shell`, so importing `std::policy` there would make the two import each other. `std::policy` uses `exists` once, and will call the TypeScript `_exists` instead.

### Part 3: an approved grep must not show a refused file

More greps will run with nobody looking, so the leak in issue #1647 matters more. An agent can bind file limits such as `disallowedFiles: ["**/secret.json"]`. The grep Safe Bash runs itself keeps to them. The one it hands to bash does not, and neither does `git grep`.

Just before such a step runs, Safe Bash walks the folders it will search and finds the names the limits refuse. It adds an exclude for each one. `checkedStep` already plans each step again at that moment, and background jobs go through it too, so the walk belongs there.

grep's excludes match names, and the limits match paths. The walk sees both, so the step stops when an exclude would be wrong or would not work:

- **An allowed entry has a refused entry's name.** With `config/secret.json` refused and `docs/secret.json` allowed, excluding the name would hide the allowed file.
- **The searched folder has a refused name.** Excluding it would skip the whole search.
- **More than 100 different names are refused**, as `allowedFiles: ["src/a.ts"]` could cause.
- **The walk passes 100,000 entries.** As built it takes about 45 microseconds an entry: 1.6 seconds on a `node_modules` of 37,000 entries. It does not count toward the line's timeout, so it needs its own limit.

Each stop tells the model to use a plain `grep -rn`, which Safe Bash runs itself and checks by full path.

A name from the disk is escaped with `_escapeGlob` and quoted by `astToBash`. I ran a file named `it's $(touch PWNED).pem` through both, and nothing in it ran.

The walk skips the same names the command excludes. That matters for `grep -rn foo dist | sort`, which reads a `dist` inside `dist`.

### Interrupts, isolation and checkpoints

- **Interrupts:** Nothing is approved that a handler or a policy does not approve.
- **Handlers:** Every handler is asked, in the same order, and a rejection still wins. The new option is read after the chain has finished.
- **Isolation:** No module state is added.
- **Checkpoints:** Nothing new is saved.

### How each review finding was settled

| Finding | What changed |
|---|---|
| 1. Safe Bash cannot tell who will answer | It no longer guesses. The runtime refuses after every handler has been asked. A host that answers after the run pauses is listed below. |
| 2. Rejected broad questions explain themselves | One function writes the advice for both paths. |
| 3. Ask rules | They have their own message. The change in meaning goes in the PR's first paragraph. |
| 4. "Holds a grep" matched arguments | It matches the command word and what a wrapper runs, and the six lines are tests. |
| 5. Lines that do other work | They are refused only when their search has no rule, and the advice says to split the line. |
| 6. Allow lists | More than 100 names stops the step. |
| 7. Allowed file, refused name | The step stops. |
| 8. `git grep` on a commit or the index | `--cached` is out. A search of a commit is listed below. |
| 9. Cost of the walk | Measured on two `node_modules` folders, and capped. |
| 10. Measure first | Done, with a pass mark. |
| 11. Minor | The forms come first, so no commit has a failing test. `judgeGate` is unchanged. Hosts are told to drop an Ask rule that existed because of #1647. |

### As built

The design held, with these differences:

- **The terminal handler sees that the raise does not wait for a person.** Where no rule matches it has no opinion, so a `handle` block inside it can still approve. For an Ask rule it asks for a person, and the search is refused. Safe Bash does not predict what that handler will do, and it works when the handler is in a parent process.
- **A child process is told whether its parent is under a policy.** With no policy anywhere, its greps ask as before.
- **A line that changes a file is never only a search.** `sed -i`, `find -delete`, `xargs rm` and `echo x > f` beside a grep still ask.
- **One folder message, not two.** "The approval policy does not approve searching `X`" is true with no rule and with an Ask rule.
- **`std::shell` does not import `std::policy`.** That import would have added about 80 ms to the start of every program that uses `std::shell`. `cliPolicyHandler` notes that it was built among the run's own globals.
- **A search's paths are read from the folder it runs in.** The replay showed a line refused for its grep when a `git log` flag was the reason, because the grep's path was looked up before the line's `cd`.
- **`cut` was already allowed** as `cut -d ':' -f 1`. Only `cut -d: -f1` fails, in the shell parser.

## What will still be true afterwards

1. **A program with no policy at all still asks.**
2. **A host that answers after the run pauses never sees these greps.** They are refused first. A host that wants to judge them itself can do it in a handler.
3. **An Ask rule that covers a grep now refuses the grep.** Someone who wrote "ask me" for a folder is no longer asked about greps there, including in a terminal session.
4. **The terminal agent can no longer add a folder from a grep prompt**, because that prompt no longer appears. The user adds it to the policy, or approves it when a read of that folder asks.
5. **A line whose other commands need a person still asks**, such as `export X=1; node a.js | grep foo`.
6. **A refused model may try something that is not a grep**, and that can ask.
7. **A refused file created between the walk and the grep can still be read.**
8. **`git grep foo HEAD` can show a refused file that is in the commit.** It asks `std::git::show`, whose approval already covers reading any file of any commit.

## Global constraints

- No new dependency, no dynamic import, objects instead of maps, arrays instead of sets, types instead of interfaces.
- No new parameter on `safeBash`, `startJob` or `grep`.
- Do not edit `CHANGELOG.md`. The owner writes it at release.
- Do not run `agency fmt -i` on existing `.agency` files.
- Save the output of every test run to a file.

All paths below are relative to `packages/agency-lang`.

---

## Task 1: Run the common forms

**Files:** `stdlib/safeBash.agency`, `tests/agency/safeBash.agency` and `.test.json`

- [ ] **Step 1: Write a test of the text that runs.** Next to `grepRunsWhatItAsked`, pin the rebuilt command for one line of each row in the Part 1 table.
- [ ] **Step 2: Add two options to `FlagSpec`.** `aliases?: Record<string, string>` maps a long flag, with or without its value, to the spelling the table knows. `globValues?: boolean` accepts an unquoted glob as a long flag's value, and only the grep table turns it on.
- [ ] **Step 3: Extend `GREP_FLAGS`** and rewrite its comment, which says why `-m`, `-R` and the long names were left out. Leave `SHELL_FREE_GREP_FLAGS` alone: a form it does not know goes to bash.
- [ ] **Step 4: Rewrite a grep that reads a pipe**, with no paths. The refusal of a late flag goes.
- [ ] **Step 5: Map `egrep` and `fgrep`**, and leave a searched folder's own name out of the excludes.
- [ ] **Step 6: Extend `git grep`** with the flags and the glob pathspecs. A pathspec that starts with `:` still has no rule.
- [ ] **Step 7: Update old expectations** that pin these forms as broad. Change only those, and list each in the PR.
- [ ] **Step 8: Commit.**

## Task 2: Refuse a grep nobody approved

**Files:** `lib/runtime/interrupts.ts` and its test, `lib/stdlib/policy.ts`, `stdlib/policy.agency`, new `stdlib/safeBash/search.agency`, `stdlib/safeBash.agency`, `stdlib/shell.agency`, new `tests/agency/grepNeverAsks.agency` and `.test.json`

- [ ] **Step 1: Write the runtime tests.** With `unanswered` set: no handler gives a rejection with the text; a handler that passes gives the same; a handler that propagates gives the same; an approval is an approval; a rejection keeps its own message.
- [ ] **Step 2: Add the option and `_raiseOrRefuse`.**
- [ ] **Step 3: Write the Agency tests** in `grepNeverAsks.agency`.

| Node | What it does | Expected |
|---|---|---|
| `everyForm` | Plans each appendix line and compares the answer with its list | `[]` |
| `refusalNeverPauses` | Runs `find . -name '*.md' \| xargs grep foo` under a policy | a failure with the advice, not flagged `rejected` |
| `handlerStillApproves` | A `handle` block approves `std::grep`, and the policy has no rule for the folder | it runs |
| `handlerRejectionWins` | The same with a handler that rejects | the handler's message, flagged `rejected` |
| `noPolicyStillRaises` | The same line with no policy, under a handler that records | `["std::bash"]` |
| `approveAllStillRuns` | `D=.; grep -rn foo $D` under approve-all | it runs |
| `askRuleMessage` | An Ask rule for the folder | the Ask-rule message |
| `notASearch` | `cd ag`, `mkdir ack`, `git checkout rg`, `man grep`, `which rg`, `brew install ack`, `git commit -m "fix grep"` | none is a search |
| `otherWorkStillAsks` | `export X=1; node a.js \| grep foo` | asks `std::bash` |
| `grepToolRefuses` | The `grep` tool on an uncovered folder | the folder message |
| `grepToolHandlerApproves` | The same under a handler that approves | it runs |
| `jobRefuses` | `startJob("rg foo .")` | no job |
| `rejectedLineGetsAdvice` | A rejecting policy rule for `std::bash` | the same advice |

- [ ] **Step 4: Add `search.agency`** with what counts as a search, and the messages.
- [ ] **Step 5: Build each question in one place.** `bashQuestion` already does this for `std::bash`. Add the same for grep, exec, read and write, and have `raiseOne` use them.
- [ ] **Step 6: Wire it into `raiseAll`**, searches first. Skip the judge for a line that will be refused. Log each refusal with `_debug`.
- [ ] **Step 7: Wire it into the `grep` tool.**
- [ ] **Step 8: Commit.**

## Task 3: Keep a real grep to the file limits

**Files:** `lib/stdlib/shell.ts` and its test, `stdlib/safeBash.agency`, `tests/agency/searchLimits.agency`, `tests/agency/jobs.agency`

- [ ] **Step 1: Write the failing tests.** Seven lines that leak today, `git grep`, odd file names, an allowed namesake, the four stops, and a background job.
- [ ] **Step 2: Add `_refusedNamesUnder`** to `shell.ts`:

```ts
export async function _refusedNamesUnder(
  folders: string[],
  limits: FileLimits,
  baseDir: string,
  skipped: string[],
): Promise<string[]>
```

It walks with `walkDir` and throws for each stop above. `WalkOptions` gains the names to skip and a callback for a refused entry. The walk ignores `.gitignore`, because a real grep does.

- [ ] **Step 3: Carry the limits to the second planning.** `LineState` gains `limits` and `limitsBase`, the names `StepsState` already uses. `freshLine` sets them to no limits, so the first plan walks nothing.
- [ ] **Step 4: Write the excludes** in `grepSearchRule` and `gitGrepRule`.
- [ ] **Step 5: Commit.**

## Task 4: Check, document and open the PR

- [ ] **Step 1: Build, and run** the touched vitest files and these Agency tests with `--check-capabilities`: `grepNeverAsks`, `searchLimits`, `jobs`, and every `safeBash*`. Run `typecheck` and `lint:structure`.
- [ ] **Step 2: Replay the 50 logged lines** against the pass mark. Keep the script and the lines out of the repository, because the logs are private.
- [ ] **Step 3: Update the docs.** `safe-bash.md` gets a section, "A grep never waits for a person", and changes to the grep, git grep and file-limits sections. `approval-policies.md` says an Ask rule refuses a grep. `interrupts.md` describes the new option.
- [ ] **Step 4: Open the PR.** The first paragraph says that a grep nobody approved is now refused, Ask rules included.

This needs an agency-lang release before any program sees it.

---

## Appendix: the 119 lines

### `RUNS` (65)

These 33 already run:

```
grep -rn foo lib
grep -rn foo lib | sort
grep -rn foo lib --include="*.ts"
grep -rn foo lib --include='*.{ts,tsx}'
grep -rn foo lib --exclude-dir=node_modules
grep -rnE 'foo|bar' lib
grep -rhoE 'foo' lib
git grep -n foo
git grep -nE 'a|b'
git grep -c foo
git grep foo HEAD -- lib
grep -rn foo node_modules
grep -rn foo dist
grep -rn foo dist/lib -A2
grep -n foo lib/stdlib/*.ts
grep -n foo nothere.ts
grep -rn foo nothere
grep -rn foo lib nothere
git ls-files | grep foo
grep -rn foo lib || true
grep -rn foo lib 2>/dev/null | sort
grep -rn foo lib 2>&1 | sort
grep -rn foo lib | sort -u
grep -rn foo lib | sort | uniq -c
grep -rn foo lib | wc -l
grep -rn foo lib | sed -n '1,20p'
grep -rn foo lib | grep -v test | sort
grep -rn foo lib | tr a b
cat package.json | grep -A2 foo
LC_ALL=C grep -rn foo lib
timeout 10 grep -rn foo lib
nl -ba package.json | grep foo
grep -rn foo lib; sed -n '1,5p' package.json
```

Part 1 makes these 32 run:

```
grep -rn foo lib --include=*.ts
grep -rn foo lib --exclude=*.test.ts
grep -Rn foo lib
grep -rn foo lib -m 5
grep -rnm1 foo lib
grep -rL foo lib
grep -rq foo lib
grep -rx foo lib
grep -ra foo lib
grep -rI foo lib
grep -rnI foo lib
grep --recursive foo lib
grep -rn --ignore-case foo lib
grep -rn --color=auto foo lib
grep -rn --color foo lib
grep -rn -5 foo lib
grep -rn --context=3 foo lib
grep -rn -e foo -e bar lib
grep -rn --regexp=foo lib
egrep -rn foo lib
fgrep -rn foo lib
git grep -rn foo
git grep -n foo -- '*.ts'
git grep -n foo -- "lib/*.ts"
git grep -h foo
git grep -A3 foo
grep -rn foo dist -A2
grep -rn foo dist | sort
cd dist && grep -rn foo . -A2
grep -q foo package.json && echo yes || echo no
cat package.json | grep foo -A2
cat package.json | grep -m1 foo
```

### `REFUSED` (54)

The test leaves out the three `node_modules/tarsec` lines, since what they reach depends on how the checkout was installed.

```
grep -rn foo lib --include=*.{ts,tsx}
grep -rn foo lib --exclude-dir={node_modules,dist}
grep -rnP 'foo\d' lib
grep -rZl foo lib
grep -rb foo lib
grep -rn -f pats.txt lib
git grep --cached foo
zgrep foo x.gz
rg foo lib
rg -n foo lib
ag foo lib
grep -rn foo node_modules/tarsec
grep -rn foo node_modules/tarsec/dist
grep -rn foo node_modules/tarsec/dist | sort
grep -n foo lib/*/shell.ts
grep -n foo lib/**/*.ts
grep -n foo lib/stdlib/{shell,fs}.ts
grep -n foo .*.json
grep foo lib
P=foo; grep -rn "$P" lib
D=lib; grep -rn foo $D
grep -rn "$HOME" lib
grep -rn foo $HOME
grep -rn foo ~/.agency-agent
grep -rn "foo" $(ls -d lib)
grep -n foo $(git ls-files '*.ts')
for f in a b; do grep -n $f package.json; done
find lib -name '*.ts' | xargs grep -n foo
find lib -name '*.ts' -exec grep -n foo {} +
find lib -name '*.ts' -exec grep -l foo {} \;
git ls-files | xargs grep -n foo
if grep -q foo package.json; then echo y; fi
grep -rn foo lib &> out.txt
grep -rn foo lib | awk -F: '{print $1}'
grep -rn foo lib | cut -d: -f1
grep -rn foo lib | sed 's/a/b/'
grep -rl foo lib | xargs sed -n '1p'
grep -rn foo lib | tee out.txt
grep -rn foo lib | python3 -c 'print(1)'
grep -rn foo lib | column -t
grep -rln foo lib | while read f; do echo $f; done
grep -rn foo lib > hits.txt
grep foo < package.json
grep -n foo <<< "foo"
(grep -rn foo lib; grep -rn bar lib) | sort
diff <(grep foo a) <(grep foo b)
time grep -rn foo lib
command grep -rn foo lib
\grep -rn foo lib
/usr/bin/grep -rn foo lib
sudo grep -rn foo lib
grep -rn foo /usr/include
grep -rn foo ../examples | sort
grep -n foo /tmp/x.log
```

The three `node_modules/tarsec` lines are refused in this repository because pnpm links that folder to one outside the package, which the policy does not cover.
