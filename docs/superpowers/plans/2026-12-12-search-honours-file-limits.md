# Searches honour file limits

**Goal:** `ls`, `grep` and `glob` never show a file that file limits refuse, whether the search starts at it or walks past it on the way.

**Why:** Perry wants to let its agent search its own home (`~/.agency-agent`) without asking. That folder holds the engine's token (`perry-engine.json`) and served models' keys (`serving/`). Perry can refuse those two through file limits, so no file tool reads them. But a search of the home walks straight into them today, because:

1. `ls`, `grep` and `glob` (`stdlib/shell.agency`) take no file limits at all. `read`, `write` and `edit` take four (`allowedDirs`, `allowedFiles`, `disallowedDirs`, `disallowedFiles`).
2. The walk (`walkEntries` in `lib/stdlib/shell.ts`) skips `SKIP_DIRS` and `.gitignore` matches, never a limit.

The same gap lets `grep x .` in a repo search inside `.git`, which a limit of `**/.git` is meant to keep out.

## The change

- **`ls`, `grep` and `glob` take the same four limit arguments as `read`, with the same defaults (none).**
  - The starting folder is checked as `read`'s path is: `_searchTarget` goes through `prepareFile`. A refused starting folder fails before any question, with `fileLimitsRefusal`'s message.
  - The limits ride to `_ls`, `_grep` and `_glob` as one `FileLimits` value, made real once (`realFileLimits`, from `prepareFile.ts`; exported for this).
- **The walk skips what the limits refuse.** `WalkOptions` gains `limits?: FileLimits`.
  - Each entry's full path (already real: the walk never follows a link) goes through `fileLimitsRefusal`. A refused entry is left out with no message, as a `.gitignore` match is, and a refused folder isn't entered.
  - With no limits, nothing changes, so existing callers behave exactly as before.
- **`grep` given a single `file`** checks that file like a starting folder.
- **Safe Bash's own `_grep` call** is unchanged: it passes no limits today, and shell lines are checked by `realAccessesRefusal`.

Not changed:
- The result caps (`maxResults`), which keep a search's output small.
- The approval: the question still names only the folder searched.

## Files

- `lib/stdlib/shell.ts`: `WalkOptions.limits`, the skip in `walk`, and a `limits` parameter on `_ls`, `_grep`, `_glob` and `_globIncludingIgnored`.
- `lib/stdlib/prepareFile.ts`: export `realFileLimits`.
- `stdlib/shell.agency`: the four arguments on `ls`, `grep` and `glob`, their docstrings, and passing them on.
- `docs/site/guide/` (the file tools' page) and `docs/dev/` (the file limits doc): searches honour limits.
- `CHANGELOG.md`.

## Tests

In `lib/stdlib/shell.test.ts` (or beside the current walk tests):

- `grep` over a folder with `disallowedFiles: ["**/secret.json"]` finds no line of `secret.json`, and still finds the same text in `notes.md`.
- `glob "**/*.json"` and a recursive `ls` don't list `secret.json`.
- `disallowedDirs: ["**/.git"]`: `grep` over a repo finds nothing inside `.git`; a search starting at `.git` fails with the refusal.
- A refused folder is not entered: a file under `serving/` is never read, which shows in its contents not appearing.
- No limits: every existing walk test passes unchanged.
- `ls`, `grep` and `glob` bound with `limited(…)` (as Perry binds `read`) pass the limits through.

## Release

A minor release (new optional arguments). Perry then:

- binds `PERRY_FILE_LIMITS` on its search tools too;
- adds the engine's token and `serving/` to the limits;
- makes the agent home itself a built-in folder.

That's Task 2.3 step 2 of Perry's plan, `docs/superpowers/plans/2026-12-12-fewer-asks.md`.
