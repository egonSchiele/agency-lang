# Searches honour file limits

**Goal:** `ls`, `grep` and `glob` never show a file that file limits refuse, whether the search starts at it or walks past it on the way. That holds for the tools, for every stdlib bundle that takes `fileLimits`, and for Safe Bash's `grep`.

**Why:** Perry wants to let its agent search its own home (`~/.agency-agent`) without asking. That folder holds the engine's token (`perry-engine.json`) and served models' keys (`serving/`). Perry can refuse those two through file limits, so no file tool reads them. But a search of the home reaches them today, because:

1. `ls`, `grep` and `glob` (`stdlib/shell.agency`) take no file limits at all. `read`, `write` and `edit` take four (`allowedDirs`, `allowedFiles`, `disallowedDirs`, `disallowedFiles`).
2. The walk (`walkDir` in `lib/stdlib/shell.ts`) skips `SKIP_DIRS` and `.gitignore` matches, never a limit. A plain `ls` doesn't walk at all: it lists the folder with `host.files.list`.
3. The bundles hand out the search tools with no limits. `readOnlyFileTools(limits)` binds them on `read` only, and adds `ls`, `glob` and `grep` from `findTools()`, which binds none. So `agencyCodingAgent(fileLimits: …)` searches without them.
4. Safe Bash runs `grep -r` through `_grep` with no limits. Its own check (`limitRefusalOf`) looks at the folder the line names, and a `disallowedFiles` entry doesn't match a folder, so the line is allowed and the walk reads the file.

The same gap lets `grep x .` in a repo search inside `.git`, which a limit of `**/.git` is meant to keep out.

## The change

**The Agency functions.** `ls`, `grep` and `glob` take the same four limit arguments as `read`, with the same defaults (none). `limited(…)` passes them through, as it does for `read`.

- The docstrings say how they differ from the existing `allowedPaths`. `allowedPaths` lists folders a search must start inside (real paths, `~` expanded). The file limits are globs matched on the real path. They decide where a search may start and also what its walk may show.
- **`findTools(limits)`** wraps each tool in `limited(…)`. Its one caller, `readOnlyFileTools`, passes its limits on, and `writableFileTools` gets them through `readOnlyFileTools`. Both docstrings change to name the search tools: "File limits to bind on the read and search tools", and "…on the read, search, write and edit tools". Every stdlib agent that takes `fileLimits` (coding, verifier, explorer, oracle, planner, the TypeScript reviewer) then searches within them, as its parameter already promises.
- **Safe Bash** carries the limits it gives `limitRefusalOf` on to `grepResults` (in `GrepExec`), which passes them to `_grep` with the line's folder as the base.

**Where the limits are made real.** One function in `lib/stdlib/prepareFile.ts`:

```ts
export async function realLimitsAt(
  limits: FileLimits,
  baseDir: string,
): Promise<{ limits: FileLimits; realBase: string }>
```

It does what `prepareFile` and `realAccessesRefusal` each do today: lines 36–38 and 73–75 build an `EntryContext` and call `realFileLimits`. Both switch to it, and so does the search code.

- The base folder is the one `_prepareFileFor` uses: the agent's working folder with `useAgentCwd`, else the run's working folder (`""`). A `.` in an entry stands for it.
- The Agency functions pass the four lists as written. `_ls`, `_grep` and `_glob` make them real inside, after the approval, so the real lists never become Agency values.

**Folders and files.** `fileLimitsRefusal` gains a `kind: "file" | "folder"` option, defaulting to `"file"` (today's behaviour).

- A folder is checked against `allowedDirs` and `disallowedDirs` only. This applies to the starting folder and to every folder the walk meets.
- A file is checked against all four lists.
- Without this, `allowedFiles: ["**/*.md"]` would refuse every starting folder, and every subfolder the walk meets.

**The starting point, before the question.** `_searchTarget` takes the limits and the base folder. It already resolves the real path (`host.files.root`). It builds the same `CheckedPath` that `prepareFile` builds (real and as-written spellings), and calls `fileLimitsRefusal` on it, as a folder. `grep` given one `file` checks that file as a file. A refusal fails before any question, with `fileLimitsRefusal`'s message. It makes the limits real itself (`realLimitsAt`), a second time beside the one after approval. It does not go through `prepareFile`, which is written for single files (`"read" | "write"`) and would find the real path again.

**The walk and the plain list.**

- `WalkOptions` gains `limits?: { limits: FileLimits; realBase: string }`. Each entry's full path is already real, since `fixedRoot` refuses a root with a link and the walk never follows one. It goes through `fileLimitsRefusal` with its kind. A refused entry is left out with no message, as a `.gitignore` match is, and a refused folder isn't entered.
- The non-recursive branch of `_ls` applies the same check to each entry it lists.
- With no limits, nothing changes.

**`grep`'s saved output** follows `read`'s rule: limits don't touch it. Saved output is text the conversation already has, and the limits are about the disk. The condition stays as it is (`allowedPaths` only).

**Not changed:**

- `_globIncludingIgnored`. Its 10 callers each list a folder the program owns (skills, workflows), and none has limits.
- The result caps (`maxResults`), which keep a search's output small.
- The approval: the question still names only the folder searched.

## Files

- `lib/stdlib/shell.ts`: `WalkOptions.limits`, the skip in the walk and in plain `ls`, and limits plus a base on `_ls`, `_grep`, `_glob` and `_searchTarget`.
- `lib/stdlib/fileLimits.ts`: the `kind` option on `fileLimitsRefusal`.
- `lib/stdlib/prepareFile.ts`: `realLimitsAt`, used by `prepareFile` and `realAccessesRefusal`.
- `stdlib/shell.agency`: the four arguments on `ls`, `grep` and `glob`, their docstrings, and passing them on.
- `stdlib/agents/lib/toolkits.agency`: `findTools(limits)` and its callers.
- `stdlib/safeBash.agency`: `GrepExec` carries the limits; `grepResults` passes them to `_grep`.
- `docs/dev/stdlib/grep-flags.md` (the path checks for `ls`, `grep` and `glob`) and `docs/dev/stdlib/safe-bash.md` (Safe Bash's `grep` honours the limits). The new docstrings reach the generated stdlib pages.

## Tests

The Agency side goes in `tests/agency/`. This covers the new arguments, the refusal before the question, `limited(…)`, the bundles and Safe Bash.

- `grep`, `glob "**/*.json"` and a recursive `ls`, each with `disallowedFiles: ["**/secret.json"]`, don't show `secret.json`, and `grep` still finds the same text in `notes.md`.
- A search starting at a refused folder fails with the refusal and raises no question.
- `ls`, `grep` and `glob` bound with `limited(…)` pass the limits through.
- `readOnlyFileTools(limits)`'s `grep` doesn't show a disallowed file.
- Safe Bash `grep -r` over a folder with a disallowed file returns none of that file's lines.
- `allowedFiles: ["**/*.md"]`: `glob "**/*"` returns only the `.md` files and doesn't fail.

The walk goes in `lib/stdlib/shell.test.ts`:

- `disallowedDirs: ["**/.git"]`: `grep` over a repo finds nothing inside `.git`.
- `disallowedDirs: ["**/serving"]`: a recursive `ls` of the folder doesn't list `serving` itself.
- A plain (non-recursive) `ls` doesn't list a disallowed file.

## As built

- `_ls`, `_grep` and `_glob` also check where they start, after the approval, so they keep to their limits whoever calls them. Safe Bash calls `_grep` directly.
- Safe Bash passes the limits from `runPlanned` through `runSteps`, the steps' state, `printStep`, `printGrep` and `printPipe` to `grepResults`. It doesn't store them in `GrepExec`, which is built while the line is planned, before the limits are known.
- **Not covered:** a grep Safe Bash writes for real bash, when it can't run the grep with the tool's walk. Real `grep -r` skips only the `SKIP_DIRS` names, so it reads a disallowed file under the folder it names. `docs/dev/stdlib/safe-bash.md` lists this among the known limits. Shell commands in the shell sandbox are kept out of the agent home by the sandbox itself.

## Release

A minor release, with new optional arguments. The stdlib bundles carry the limits, so Perry binds nothing new. Perry then does Task 2.3 step 2 of its plan (`docs/superpowers/plans/2026-12-12-fewer-asks.md` in Perry):

- `PERRY_FILE_LIMITS` gains the engine's token in `disallowedFiles` and `serving` in `disallowedDirs`.
- The agent home itself becomes a built-in folder.
- Perry's Ask rule for a `grep` at or above the home goes.
