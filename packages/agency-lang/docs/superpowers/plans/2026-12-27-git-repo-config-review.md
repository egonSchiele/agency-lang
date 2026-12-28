# Review: Stop a repo's git config from running programs (#1653)

The approach works: read the config with scopes, pass the user's own value where `-c` wins, and refuse where it doesn't. The scopes can't be forged in any way I found. Four things must change first. Three of them let a repo's program run after the fix as written. The fourth puts secrets from the repo's config into checkpoints.

I ran everything on git 2.54.0 (Apple Git-157) in throwaway repos with a temporary `HOME`. "Fixed flags" below means the flags in `GIT_HARDENING_FLAGS`. Each planted program creates a marker file, and "ran" means the marker appeared.

## Findings

### 1. `git log`, `show`, `diff` and `blame` can reach a remote, so they still run `core.gitProxy` and `core.askPass` (must fix)

The plan refuses `core.gitProxy`, `core.askPass`, `core.alternateRefsCommand` and `gc.recentObjectsHook` "except for subcommands that only read refs, commits or config". Reading a commit is not safe. In a partial clone, git fetches a missing object from the remote when a command needs it. The repo's own config turns this on with `remote.origin.promisor=true`.

I set a `git://` remote, `promisor=true` and `core.gitProxy=<program>`, and ran each command with the fixed flags:

| Command | Program ran |
|---|---|
| `log -n1 -p`, `log --stat`, `show HEAD`, `diff HEAD~1 HEAD`, `blame HEAD -- f1`, `grep x HEAD` | yes, a file's content was missing |
| `log -n1 --oneline ghost`, `status`, `stash list`, `branch nn ghost`, `branch -D ghost`, `branch --merged`, `rev-parse ghost^{commit}` | yes, a branch, `HEAD` or the stash named a missing commit |
| `rev-parse --show-toplevel`, `--is-inside-work-tree`, `--is-bare-repository`, `remote -v`, `config --list`, `for-each-ref` and `branch --list` with the formats we use | no |

`core.askPass` also ran, from `git log` over http.

What the plan should say:

- Pass a value for `core.askPass` and `core.alternateRefsCommand` instead of refusing. `-c` wins for both. With `-c core.askPass=` the repo's program did not run on `fetch`. The same was true with `-c core.alternateRefsCommand=true`. Use the user's value first. Don't pass an empty `core.alternateRefsCommand` without testing it. I didn't.
- For `core.gitProxy`, allow only `rev-parse`, `remote`, `config` and `for-each-ref`. `_gitFolderFacts` also runs `branch --list`, but `branch` can't be allowed by its first word, because `branch -D` ran the program. Match on `branch --list`, or have the lookup use `for-each-ref`. `rev-parse` is safe only with the fixed arguments our code passes.
- Setting `GIT_PROXY_COMMAND` to an empty string in the environment also stopped the repo's `core.gitProxy`. That could replace the refusal in `gitRunImpl`, but it also turns off a proxy the user set. safeBash can't use it, because it writes command text.
- Add a test: a `promisor` remote, a missing object, and `gitLog`.

### 2. A conditional include hides a filter from the lookup, and `git worktree add` then runs it (must fix)

Step 4 reads the config in the current folder. `git worktree add` then checks files out in a new folder, on a new branch, where git reads a different set of includes. The repo's config can hold:

```
[includeIf "gitdir:**/worktrees/**"]
  path = evil.inc
```

`evil.inc` defines `filter.x.smudge`. The lookup showed only `includeif.gitdir:**/worktrees/**.path=evil.inc`, with no filter. `git worktree add -b nb1 w1` with the fixed flags then ran the smudge program. It also ran with `includeIf "onbranch:nb2"` and `-b nb2`, and when the `includeIf` sat inside a file the repo pulled in with `include.path`.

This matters most on this command, because safeBash runs it outside the sandbox.

What the plan should say: `git worktree add` has no rule when any `local` or `worktree` entry has a key that starts with `includeif.`. The key is always listed, even when its condition is false. The cost is a `std::bash` question in those repos. `git switch -c` was not affected.

### 3. A submodule's config runs much more than filters, even through `show` and `log -p` (must fix)

The plan says nested repos stay uncovered "for filters", and leaves them to a follow-up issue. More gets through than that. With the fixed flags, plus `--no-ext-diff --no-textconv` where we pass them:

| Outer repo sets | Command | Ran from the submodule's config |
|---|---|---|
| `diff.submodule=diff` | `show HEAD`, `log -p`, `diff` | `diff.external`, `filter.x.smudge` |
| `submodule.recurse=true` | `switch old`, `restore sub` | filters and a config hook (`hook.h.command`) |
| `fetch.recurseSubmodules=true` | `fetch origin` | `core.gitProxy` |

So `gitShow`, one of the tools the plan calls safe, runs a program today and still would. `--no-ext-diff` is not passed on to the `git diff` that git starts in the submodule.

Three flags in `GIT_HARDENING_FLAGS` stop every row, and safeBash gets them too:

```
-c diff.submodule=short -c submodule.recurse=false -c fetch.recurseSubmodules=false
```

I ran each command with and without them. `fetch.recurseSubmodules=false` also makes the plan's untested claim about a submodule's `credential.helper` during a fetch unnecessary.

What should stay in the follow-up issue is the submodule's clean filter on `status`, `diff`, `add` and `stash push`. Two facts for that issue:

- `-c diff.ignoreSubmodules=dirty` is not enough for `status` and `diff`, because the repo can set `submodule.<name>.ignore=none`. The command line flag `--ignore-submodules=dirty` does work on `status` in that case.
- Neither stops `add sub` or `stash push`.

### 4. Step 4 would put the repo's whole config into an Agency value (must fix)

The plan says the `sshCommand` field of `_gitFolderFacts` "becomes the config entries". That object is copied into `GhRepo`, an Agency value in `resolvedPlan`. `docs/dev/stdlib/github.md:37` gives the rule this breaks: the token never becomes an Agency value, because a checkpoint serializes it.

A git config often holds secrets. With `http.https://github.com/.extraheader` set in the repo, the planned read returned `AUTHORIZATION: basic SECRET`. Remote URLs can hold tokens too.

What the plan should say: `_gitFolderFacts` works out the answers in TypeScript and returns only those: the `-c` flags, and one refusal message each for push, fetch and worktree add ("" when there is none). This also keeps the table in one language. The user's own helpers still appear in the command text, as the plan already notes.

### 5. Keep the user's empty `credential.helper` entries, in order (optional)

`gh auth setup-git` writes an empty `credential.https://github.com.helper` before its own helper, to clear earlier ones. "Then each of the user's helpers" reads as if empties can be dropped. With the empty entry kept, only the last helper ran. With it dropped, both ran, the wrong one first. Say "every entry, empty ones included, in the order git lists them", and test that layout.

### 6. The refusal for `stash` is too wide, and `blame` is missing (optional)

- `merge.<name>.driver` should be refused only for `stash pop`. The driver ran there and not on `stash push` or `stash list`. The common `merge.ours.driver=true` setup would otherwise lose `gitStashList`.
- For filters, `stash list` ran nothing, so `gitStashList` needn't fail.
- `blame` with no ref reads the file on disk and ran the clean filter. With a ref it did not. The plan names `gitBlame` in neither list. It must be refused.

So the check needs the subcommand's second word too.

### 7. Say that `clone` is allowed in every refuse row (optional)

`git clone` doesn't read the config of the repo it is run inside. A local `credential.helper` and a local `core.gitProxy` did not run on `clone`, and the same `core.gitProxy` ran on `fetch`. Without this, a git-crypt repo loses safeBash's `clone` for no gain.

### 8. git-lfs runs a program the repo names (optional)

The plan says git doesn't run git-lfs's own settings. That is true, but `gitAdd` still leads to one. With git-lfs installed in `~/.gitconfig` and `lfs.extension.foo.clean=<program>` in the repo's config, `git add x.bin` ran the program. Most git-lfs users have this setup. Either add `lfs.extension.<name>.clean` and `.smudge` and `lfs.customtransfer.<name>.path` to the filter row, or file an issue that says a program does run.

### 9. More people are affected than the plan names (optional)

Add these to the trade-off for the owner:

- Other tools keep a filter in the repo's `.git/config`. From memory, not tested: `nbstripout --install`, git-annex and transcrypt.
- A repo's own `credential.helper`, such as one for AWS CodeCommit, is now ignored with no message. The person sees a login failure.

### 10. Small points for the implementer (optional)

- **Empty names.** `[filter ""]` with `* filter=` ran, and so did `[hook ""]`. Their keys are `filter..clean` and `hook..command`, so a pattern that needs one character in the name misses them. Names can also contain dots.
- **A cut-off config read.** `abortableSpawn` reports success when output passes `maxOutputBytes`. The config read must set no limit, or fail on one. Otherwise a padded config hides its last entries.
- **Scopes.** Name the user's scopes (`system`, `global`, `unknown`) instead of "all but three", so a scope added to git later is not trusted by default.
- **`gpg.ssh.defaultKeyCommand`.** Passing it empty is safe, but the commit error becomes "cannot run : No such file or directory". Pass it only when the repo sets it.
- **`fixedFlagWords().length`.** `withoutImplicitBare` and `inGitFolder` use it to find where to insert words. It stays correct only if the new flags come after the fixed ones.
- **Docs.** The paragraph after the "What git itself can run" table in `safe-bash.md` still says hooks and `diff.external` run. Fix it in step 5.

## Settings the table doesn't list

Nothing else needs a new row.

- **Already covered by a flag:** `core.pager`, `core.fsmonitor`, `diff.<driver>.command`, `diff.<driver>.textconv` and `diff.external` in the outer repo. `ext::` stayed blocked through `protocol.ext.allow=always`, `url.<base>.insteadOf` and `remote.<name>.vcs`.
- **Set in a repo, and did not run on any git tool command:** `core.editor`, `sequence.editor`, `interactive.diffFilter`, `trailer.<key>.command` and `.cmd`, `alias.log`, `alias.status`, `pager.log`, `pager.status`, `difftool.*`, `mergetool.*`.
- **No git tool or safeBash rule runs the command that reads them (not run):** `sendemail.*`, `browser.*`, `man.*`, `submodule.<name>.update`, `uploadpack.packObjectsHook`, `receive.*`. `remote.<name>.uploadpack` and `.receivepack` run on this machine only for a local path, which `protocol.file.allow=never` blocks.
- **`ssh.variant`** only picks which options ssh gets (not run).

## Scope and rules

The plan is about the right size. The `-c` changes in findings 1 and 3 remove refusals or add constants, so they don't grow it much. I found no broken rule in CLAUDE.md or the anti-patterns doc apart from finding 4.

## Claims I checked and found correct

- A file the repo pulls in with `include.path` or `includeIf` gets the scope `local`. A worktree config gets `worktree`. `GIT_CONFIG_COUNT` and `-c` get `command`. Apple's built-in helper gets `unknown`.
- A NUL byte inside a config value is cut off there, so it can't forge a second entry. A quoted value can't span lines. A key with no value prints with no newline.
- An empty `credential.helper` clears the repo's plain, per-URL and wildcard-URL helpers, and the user's helper then runs.
- `gpg.program` and `gpg.openpgp.program` are one setting. Either name in `-c` beats either name in the repo. `gpg.ssh.program` can be overridden too.
- `gpg.program` also runs on `git log` when `log.showSignature=true`, so passing it on every call is right.
- `core.hooksPath=/dev/null` does not stop `hook.<name>.command`. `hook.<name>.enabled=false` does.
- `-c hook.a=b.enabled=false` fails to stop the hook.
- `-c` does not beat a repo's `core.gitProxy` or `gc.recentObjectsHook`.
- `log`, `show`, `for-each-ref`, `branch`, `rev-parse`, `remote`, `ls-files`, `merge-base` and `grep` don't run the outer repo's filters.
- `git lfs install --local` writes the filter to `.git/config`.
- The config read takes about 13 ms.
