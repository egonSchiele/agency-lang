# Plan: six Safe Bash gaps that turn ordinary lines into one std::bash question

Approved by the owner on 2026-12-04 ("yes, make the safebash updates").

## Why

A Perry chat reviewing a pull request asked about two whole lines:

```
cd <dir> && (test -d perry || gh repo clone egonSchiele/perry perry -- --depth 50 -q) && cd perry && gh pr checkout 143 -f >/dev/null 2>&1; git log --oneline -1
cd <dir>/perry && git fetch -q origin pull/143/head:pr143 && git checkout -q pr143 && git log --oneline -1 && sed -n 150,260p src/agency/turn.agency
```

`planFor` gave up on each because of one small part. When it gives up,
the question names the whole line, and "always" can only save that exact
line, so the next line asks again.

## What changes

1. **`test` and `[ … ]`** are file tests and comparisons. A path after a
   file operator (`-e`, `-f`, `-d`, …, and both sides of `-nt`, `-ot`,
   `-ef`) asks the question `stat` asks for it. Strings and numbers add
   nothing. `-a`, `-o`, `(` and `)` keep the line broad: `-a` is both a
   file test and "and", and a wrong guess would skip a path's question.
   `[` needs a final `]`. A variable has a rule only beside a string or
   number operator, where it can't turn into `-f`. tarsec 0.6.1 can't
   parse `[`, a lone `]`, `!` or `!=` as words; that fix is a tarsec PR,
   and the planner handles them already.
2. **`git checkout` and `git switch`** take `-q` and `--quiet`.
3. **`git fetch <remote> <src>:<dst>`** asks `std::git::fetch`, with the
   new field `into` naming `dst`. Both sides must be plain branch names.
   A `+` (force) stays broad, as does anything `plainBranchName` refuses.
4. **gh**: a word after `--` is not one of gh's flags, so `-q` there is
   not `--jq`.
5. **`git clone <url> [folder]`** asks a new effect, `std::git::clone`
   (`cwd`, `url`, `host`, `path`; "always" pins `host` and `cwd`, and it
   is in no effect set). It needs the network, so a line of clones
   leaves the sandbox by itself, as fetch does. The URL must be https or
   `git@host:owner/repo`: no `ext::`, no local path. Flags are an
   allowlist (`-q`, `--quiet`, `--depth N`, `--single-branch`,
   `--no-tags`, `-b`/`--branch <plain branch>`). `--template`,
   `--upload-pack`, `-c` and the rest stay broad: they can run code.
   The new folder is checked as a worktree's path is (inside the folder,
   new, no `.git` step, not in the hooks or git folder), so a clone asks
   for the lookup pass too.
6. **gh `--jq`** (own commit, can be dropped alone): allowed when every
   bare name in the expression is on an allowlist of jq builtins that
   only shape data. Not a denylist of `env`: the doc rejected that as "a
   denylist over a small language". `$ENV`, `$__…` variables, string
   interpolation, comments, `import`/`include`, and an expression that
   isn't literal text stay broad.

## Tests

One `planFor` test per item, in the Safe Bash test files, plus the two
lines above. `gh pr view 1 --json title -q 'env.HOME'` stays broad.
