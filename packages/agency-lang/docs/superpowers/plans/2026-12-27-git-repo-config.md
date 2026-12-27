# Stop a repo's git config from running programs (#1653)

A repo's own `.git/config` can still make the git tools run a program, through filters, `credential.helper`, `gpg.program`, `core.gitProxy` and a few more settings. The fix reads git's config once per call, passes the user's own value for the settings where that works, and refuses the command for the settings where it doesn't.

For example, this repo config runs `evil.sh` on `gitCommit` today:

```
[commit]
  gpgSign = true
[gpg]
  program = ./evil.sh
```

After the change, git gets `-c gpg.program=<the value from your ~/.gitconfig, or gpg>`. `evil.sh` never runs, and a 1Password or Secretive signing program set in `~/.gitconfig` still does.

## Steps

1. **Read the config once, with scopes** (small effort, high impact). Replace `readUserSshCommand` with a function that runs `git config --includes --show-scope --null --list` and returns every entry. If the read fails, the tool fails with git's message. It takes about 12 ms, measured, and now runs on every git tool call instead of only the remote ones.
2. **Add one table of settings that can run a program** (medium effort, high impact), in `gitCore.ts`, with two pure functions over it. One returns the `-c` flags. The other returns the reason to refuse a subcommand, or `""`.
3. **Use both in `gitRunImpl`** (small effort, high impact). The flags go after `GIT_HARDENING_FLAGS`, and git uses the last value, so `withSshCommand` and `REMOTE_SUBCOMMANDS` can be deleted.
4. **Use both in safeBash's push, fetch, clone and worktree add** (medium effort, medium impact). These already wait for `_gitFolderFacts`. Its `sshCommand` field becomes the config entries, and the rules call the same two functions.
5. **Update the docs** (small effort, low impact): the fixed-flags list and the "What git itself can run" table in `safe-bash.md`, and the comment on `GIT_HARDENING_FLAGS`.

The smallest version that works is steps 1 to 3, which cover the git tools. Step 4 is included because the lookup already exists.

## The table

| Setting | What we do |
|---|---|
| `core.sshCommand` | Pass the user's value, or `ssh` |
| `gpg.program` and `gpg.openpgp.program` (two names for one setting, so one row) | Pass the user's value, or `gpg` |
| `gpg.ssh.program`, `gpg.x509.program`, `gpg.ssh.defaultKeyCommand` | Pass the user's value, or `ssh-keygen`, `gpgsm`, empty |
| `credential.helper`, `credential.<url>.helper` | Pass an empty `credential.helper`, which clears the list, then each of the user's helpers under its own key |
| `hook.<name>.command` | Pass `hook.<name>.enabled=false` for every name |
| `filter.<name>.clean`, `.smudge`, `.process` | Refuse, except for subcommands that never read or write work tree files |
| `merge.<name>.driver` | Refuse only for subcommands that can merge. Of the git tools, that is `stash` |
| `core.gitProxy`, `core.askPass`, `core.alternateRefsCommand`, `gc.recentObjectsHook` | Refuse, except for subcommands that only read refs, commits or config |

"Refuse" applies when the repo's config has a non-empty value that is not among the user's own values for the same key. Each "refuse" row lists the subcommands that are allowed. A subcommand added later is refused until someone adds it to the list.

Five of these are not in the issue: `gpg.ssh.defaultKeyCommand`, `merge.<name>.driver`, `core.askPass`, `core.alternateRefsCommand` and `gc.recentObjectsHook`. I set each one in a repo's config, and each one ran a program.

## Key decisions

**Filters: refuse (approach b).** The other approach replaces a repo's filter with `cat`. In a git-crypt repo, whose filter lives in `.git/config`, that commits the secret in plain text with no warning. I confirmed this: `git add` with `-c filter.crypt.clean=cat` staged the word `password` unencrypted. Refusing also needs no `-c` flag with a repo-chosen name in it.

What a git-lfs user sees:

- After `git lfs install`, the usual setup, nothing changes. The filter is in `~/.gitconfig`.
- After only `git lfs install --local`, `gitStatus`, `gitAdd`, `gitDiff`, `gitCommit`, `gitSwitch` and `gitStashList` fail. `gitLog`, `gitShow` and `gitBranchList` still work. The message says how to fix it:

  ```
  git: this repository's config sets filter.lfs.clean to a program your own
  git config doesn't have, so git status was not run. If you trust it, add
  the same setting to ~/.gitconfig (for git-lfs, run `git lfs install`).
  ```

  Once `git lfs install` has run, both files hold the same values and the tools work again.

**Pass the user's value on every call, even when the repo sets nothing.** Git hands `-c` flags down to the git it starts in a submodule. I confirmed this with `core.fsmonitor`. So this should also cover a submodule's own `credential.helper` during a fetch, which I did not test.

**The user's config is every scope except `local`, `worktree` and `command`.** Apple's git reports its built-in `credential.helper=osxkeychain` with the scope `unknown`. `USER_CONFIG_SCOPES` lists only `system` and `global`, so reusing it would turn off the keychain for Mac users.

**`core.gitProxy` and `gc.recentObjectsHook` are refused because `-c` can't override them.** Git uses the first `core.gitProxy` it reads, and runs every `gc.recentObjectsHook`. The issue lists `core.gitProxy` as fixable with `-c`. I tested it, and the repo's program still ran.

**Rejected: `-c include.path=~/.gitconfig`.** It restores every user setting with one flag, but it also overrides a repo's own `user.email`.

## Risks and unknowns

- **Config hooks already run on the installed git, 2.54.** `core.hooksPath=/dev/null` does not stop `hook.<name>.command`, so #1652 has a gap today. `hook.<name>.enabled=false` does stop it.
- **A name with `=` in it breaks `-c`.** Git splits `-c hook.a=b.enabled=false` at the first `=`, and the hook ran. The function that builds flags refuses the command when a key contains `=`.
- **safeBash's other git commands stay uncovered**: `status`, `diff`, `add`, `commit`, `checkout`, `switch`, `stash`, `restore`, `blame`, `log`, `show`. They run with no lookup. In a host with a shell sandbox, the program runs inside the sandbox. `agency run` has no sandbox. Adding a lookup to all of them is a bigger change, because a line gets one lookup folder, so `git -C a status && git -C b status` would stop having a rule. See the question below.
- **Nested repos stay uncovered for filters.** `git status`, `diff` and `add -A` run a filter from a submodule's own config, which the outer repo's config doesn't show. `--ignore-submodules=dirty` stops it for `status` and `diff`. I found no flag for `add`. This needs its own issue.
- **git-lfs has program settings of its own**, such as `lfs.customtransfer.<name>.path`. Git doesn't run those, so this plan doesn't cover them.
- **The user's helpers appear in safeBash's command text**, as `core.sshCommand` does now. A helper with a password written inside it would show up in logs.

## Files, largest diff first

1. `lib/stdlib/git.test.ts`
2. `lib/stdlib/gitCore.ts`: the table and its two functions
3. `lib/stdlib/gitCore.test.ts`
4. `stdlib/safeBash.agency`: the four rules and `fixedFlagWords`
5. `docs/dev/stdlib/safe-bash.md`
6. `lib/stdlib/git.ts`
7. `lib/stdlib/safeBashGit.ts`, `stdlib/safeBash/actions.agency`
8. `tests/agency/safeBash.agency` and its `.test.json`
9. `stdlib/git.agency`: one line in the module doc about the refusal

## Tests

In `git.test.ts`, with real git, a temporary `HOME`, and a marker file each program creates. Each test first runs plain git to show that the program does run.

- One case per table row: the repo's program does not run through `gitRunImpl`. This is the bug.
- A user's `gpg.program`, `credential.helper` and `credential.<url>.helper` still run. This is what a plain `-c` would break.
- A filter in the user's config still runs on `add`, also when the repo's config has the same value. This is the git-lfs case.
- A repo-only filter: `status` and `add` are refused, `log` and `rev-parse` work, and nothing is staged. This guards the git-crypt case and `gitIsRepo`.
- The config hook case is skipped when plain git doesn't run the hook, because older git has no config hooks.

In `gitCore.test.ts`, on plain data:

- An `unknown` scope counts as the user's. This guards the Mac keychain on Linux CI.
- A key containing `=` is refused.
- A value with a newline, and a key with no value, parse correctly.

In `tests/agency/safeBash.agency`: a push carries the user's credential helper, quoted, and a worktree add in a repo with its own filter has no rule. These cover step 4.

## PR

One PR, based on main.

## Question for the owner

Should safeBash's local git commands (`git status`, `git commit` and so on) be covered in this PR, or in a follow-up issue? I recommend a follow-up, because it changes how a line with git commands in two folders is handled.
