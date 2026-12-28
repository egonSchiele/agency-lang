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

1. **Read the config once, with scopes** (small effort, high impact). `readGitConfig` replaces `readUserSshCommand`. It runs `git config --includes --show-scope --null --list`, which takes about 13 ms, on every git tool call. If the read fails, the tool fails with git's message.
2. **Add one table of settings that can run a program** (medium effort, high impact), `PROGRAM_SETTINGS` in a new pure file, `lib/stdlib/gitConfig.ts`. One function returns the `-c` flags. The other returns the reason to refuse a command, or `""`.
3. **Use both in `gitRunImpl`** (small effort, high impact). The flags go after `GIT_HARDENING_FLAGS`, and git uses the last value.
4. **Add three fixed flags** (small effort, high impact): `diff.submodule=short`, `submodule.recurse=false` and `fetch.recurseSubmodules=false`. They stop most commands from starting a git inside a submodule, where the submodule's own config names the programs.
5. **Use both functions in safeBash's push, fetch, clone and worktree add** (medium effort, medium impact). `_gitFolderFacts` works out the flags and a refusal for each of the four commands in TypeScript and returns only those.
6. **Update the docs** (small effort, low impact).

## The table

A row applies when the repo's config has a non-empty value that the user's own config doesn't have for the same key.

| Setting | What each git tool does |
|---|---|
| `core.sshCommand` | Passes the user's value, or `ssh` |
| `gpg.program` and `gpg.openpgp.program` (two names for one setting) | Passes the user's value, or `gpg` |
| `gpg.ssh.program`, `gpg.x509.program`, `gpg.ssh.defaultKeyCommand` | Passes the user's value, or `ssh-keygen`, `gpgsm`, empty |
| `core.askPass`, `core.alternateRefsCommand` | Passes the user's value, or empty, `true` |
| `credential.helper`, `credential.<url>.helper` | Clears the list, then passes the user's helpers in order, empty ones included |
| `hook.<name>.command` | Passes `hook.<name>.enabled=false` |
| `core.gitProxy` | Passes `protocol.git.allow=never`, so a `git://` remote fails |
| `gc.recentObjectsHook` | Passes `maintenance.auto=false`, so no cleanup starts after a commit or fetch |
| `filter.<name>.clean`, `.smudge`, `.process` | Refuses, except for a list of commands that never read or write work tree files |
| `merge.<name>.driver` | Refuses, except for a list of commands that never merge. Of the git tools, that refuses `gitStashPop` |
| `includeIf.<condition>.path` | Refuses `worktree add` (safeBash only), whatever the user's config has |

Refused for a filter: `gitStatus`, `gitDiff`, `gitBlame`, `gitAdd`, `gitCommit`, `gitCheckout`, `gitSwitch`, `gitRestore`, `gitStashPush`, `gitStashPop`, and safeBash's worktree add. Still allowed: `gitLog`, `gitShow`, `gitBranchList`, `gitBranchCreate`, `gitBranchDelete`, `gitRemoteList`, `gitStashList`, and safeBash's push, fetch and clone. A command added later is refused until someone adds it to the list.

## Key decisions

**Filters: refuse.** The other approach replaces a repo's filter with `cat`. In a git-crypt repo, whose filter lives in `.git/config`, that commits the secret in plain text with no warning. I confirmed this: `git add` with `-c filter.crypt.clean=cat` staged the word `password` unencrypted.

What a git-lfs user sees:

- After `git lfs install`, the usual setup, nothing changes. The filter is in `~/.gitconfig`.
- After only `git lfs install --local`, the refused tools above fail with this message:

  ```
  git status did not run: this repository's config sets filter.lfs.clean,
  filter.lfs.smudge, filter.lfs.process, which names a program your own git
  config doesn't have. If you trust it, add the same settings to your
  ~/.gitconfig (for git-lfs, run `git lfs install`).
  ```

  Once `git lfs install` has run, both files hold the same values and the tools work again.

**Only refuse where nothing else works.** The first version of this plan also refused `core.gitProxy`, `core.askPass`, `core.alternateRefsCommand` and `gc.recentObjectsHook` except for commands that read commits. The review showed that reading a commit can reach the network: in a partial clone, `git show` fetches a missing object and runs `core.gitProxy`. `-c` works for the second and third. For the other two, another setting stops the program: `protocol.git.allow=never` and `maintenance.auto=false`. So none of the four needs a list of commands.

**Pass a value only when the repo sets one.** The first version passed the user's values on every call, to cover submodules. The three fixed flags cover those now. A repo that names no program gets no extra flags, and the user's credential helpers stay out of safeBash's command text. `core.sshCommand` is the exception, because a fixed flag already replaces it.

**The user's own config hooks still run.** The first version turned off every config hook. Only the repo's are turned off now, by the same rule as every other row.

**The user's scopes are `system`, `global` and `unknown`.** Apple's git reports its built-in `credential.helper=osxkeychain` with the scope `unknown`. Every other scope counts as the repo's.

**Rejected: `-c include.path=~/.gitconfig`.** It restores every user setting with one flag, but it also overrides a repo's own `user.email`.

## The review

I reproduced every must-fix finding, and 5, 6, 7, 8 and the empty names in 10, in throwaway repos. None was rejected. What differs from the review's suggestions:

- **1:** `core.gitProxy` is turned off with `protocol.git.allow=never`. The review suggested a list of allowed commands.
- **8:** `lfs.extension.<name>.clean` went to the follow-up issue #1724.
- **10, `gpg.ssh.defaultKeyCommand`:** it is passed only when the repo sets it, like every other row.

## Risks and unknowns

- **Config hooks already run on git 2.54.** `core.hooksPath=/dev/null` does not stop `hook.<name>.command`, so #1652 had a gap.
- **A name with `=` in it breaks `-c`.** Git splits `-c hook.a=b.enabled=false` at the first `=`, and the hook ran. The function that builds flags throws when a key contains `=`.
- **A repo's own `credential.helper` is now ignored with no message.** Someone who set one for a single repo sees a login failure.
- **A user who turned on `submodule.recurse` or `diff.submodule`** doesn't get it through these tools.
- **Not covered:** safeBash's local git commands (#1723), and filters in a nested repo's own config and git-lfs's own settings (#1724).

## Files, largest diff first

1. `lib/stdlib/git.test.ts`
2. `lib/stdlib/gitConfig.ts` and `gitConfig.test.ts`, both new
3. `docs/dev/stdlib/safe-bash.md`
4. `lib/stdlib/git.ts`, `gitCore.ts`, `safeBashGit.ts`
5. `stdlib/safeBash.agency`, `stdlib/safeBash/actions.agency`, `stdlib/git.agency`
6. `tests/agency/safeBash.agency`, its `.test.json`, and the `safe-bash-sandboxed` fixture

## Tests

In `git.test.ts`, with real git and planted programs that write to a marker file. Each test first runs plain git to show that the program does run.

- Each signing setting, `credential.helper` and `core.askPass`: the repo's program doesn't run, and the user's does.
- `hook.<name>.command`, `core.gitProxy` through `git show` with a missing object, and a submodule's `diff.external` through `git show`: they don't run. The hook test is skipped on a git with no config hooks.
- A repo-only filter: file commands are refused, `show`, `stash list` and `rev-parse` work, and nothing is staged.
- The user's own filter still runs, also when the repo repeats it. This is the git-lfs case.
- A repo-only merge driver: `stash pop` is refused and `stash list` works.

In `gitConfig.test.ts`, on plain data: parsing, every row of the table, the `unknown` scope, names that are empty or hold a `=`, and that a refusal never contains a value.

In `tests/agency/safeBash.agency`: a worktree add has no rule in a repo with a filter or a conditional include, a push there still does, and a token in the repo's config never gets into the plan.

`gc.recentObjectsHook` and `core.alternateRefsCommand` have plain-data tests only. A real one needs thousands of loose objects, or a remote on disk that the fixed flags block. I checked both by hand.

Test safety: every test sets `HOME` and the git config environment to a temporary folder, so no test reads or writes the real `~/.gitconfig` or a real repo. Each planted program only creates a marker file inside that temporary folder. The folder is deleted with `safeDeleteDirectoryWithin`. Tests through `gitRunImpl` still read the machine's system config, because it removes `GIT_CONFIG*`.

## PR

One PR, based on main. It is not merged until the owner has read it, because of the trade-off below.

## For the owner to read before merge

- **Refusing filters costs some users their git tools.** git-crypt always keeps its filter in the repo's own config, so in a git-crypt repo `gitStatus`, `gitAdd`, `gitDiff`, `gitCommit` and the other tools that touch files fail until the person copies the filter setting to `~/.gitconfig`. The same holds after `git lfs install --local`. `nbstripout --install`, git-annex and transcrypt also keep a filter there, according to the reviewer, who did not test them. The alternative that fits the language better is to raise an interrupt that names the program and let the policy decide, which needs a new effect. This plan refuses, because it is the smaller change and it fails safe. The PR description states the trade-off.
- **The user's own credential helper can reach Agency values.** When a repo sets `credential.helper`, safeBash's push, fetch and clone carry the user's own helper in the command text, in checkpoints and in logs. A helper with a password written in it is then there in plain text. The PR description has a reproduction and three options. The PR review raised this, and the behaviour is unchanged until the owner decides.

## Decided without the owner

- **safeBash's local git commands (`git status`, `git commit` and so on) are not covered here.** Covering them changes how a line with git commands in two folders is handled. #1723 covers them. #1724 covers filters in a nested repo's own config and git-lfs's own settings.
