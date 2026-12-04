# Architecture review: module ids that do not depend on the folder you compile from

Plan: `docs/superpowers/plans/2026-12-04-module-id-root.md`

## What the plan touches

A module id looks like an internal detail. It reaches four features users see:

1. **Interrupts and resume.** A checkpoint keys its code fingerprints by module id. Every saved checkpoint, and every paused run on a hosted server, carries ids.
2. **Policies.** An interrupt's `origin` is `"./" + moduleId`, and a policy rule can match on `origin`.
3. **The debugger and traces.** The debugger finds a module's source file from its id. Source maps and trace records are keyed by id.
4. **Published packages.** Every package ships ids inside its `index.js`.

The plan changes all four on purpose. The cost is a one-time change of ids for some users:

- Paused runs and saved checkpoints whose ids change are refused on resume with `CheckpointCodeChangedError`. Nothing runs the wrong code.
- Policy rules that match `origin` need the new path.

## Finding 1: most projects have no agency.json

The guide makes `agency.json` optional ("add an agency.json file to the directory you run Agency from"), and there is no `agency init` that writes one. So the plan's fallback, "the file's own folder", is the common case, not the rare one. Here is what it does to a project with no config file, compiled from its root as today:

```
~/app/main.agency          today "main.agency"        plan "main.agency"
~/app/lib/util.agency      today "lib/util.agency"    plan "util.agency"
~/app/util.agency          today "util.agency"        plan "util.agency"   <- same id as lib/util.agency
```

The plan says ids stay the same when you compile from the project root. That holds only for projects with an `agency.json`. For the rest, ids change, and Task 3's duplicate-id error fires for any two files with the same name in different folders. Today's ids can never collide, because every id is a path from one folder.

**Recommendation:** use `package.json` as a root marker too, after `agency.json` and `agency.local.json`. Most projects have one, and kokoro and whisper-local have one. A loose script with neither file falls back to its own folder, as in the plan. With this change:

- `~/app/lib/util.agency` keeps the id `lib/util.agency` when `~/app/package.json` exists.
- Task 3's error becomes rare. It stays as the safety check.

In this repo, only `docs/site/` and one eval folder have a nested `package.json`, and neither holds `.agency` files. So `make fixtures` should still show no diff.

This reverses the plan's choice to use `agency.json` only. The id root then differs from the manifest's root in projects with a `package.json` and no `agency.json`. Task 2 covers that: the manifest records ids, so a difference between the two roots can't cause a stale skip.

## Finding 2: Task 2 matters more than the plan says

The plan presents Task 2 as a guard for one case: a dep outside the entry's root that gains an `agency.json`. It also covers a nested `agency.json` inside the project. Adding `~/app/sub/agency.json` changes the ids of every file under `sub/`, and the manifest at `~/app` does not move. With Finding 1's `package.json` marker, it also covers the gap between the two roots.

The schema bump costs nothing extra. The compiler stamp changes on every agency-lang upgrade, so every project already rebuilds in full after upgrading.

## Effort and impact by task

| Task | Effort | Impact | Must do? |
|---|---|---|---|
| 1. `moduleIdFor` in two call sites | Small: one function, two edits | High: fixes problems 1 to 4 for every project with a root marker | Yes |
| 2. Manifest records ids | Small: one field, one check, a version bump | Medium: makes the "never a stale skip" rule hold again | Yes |
| 3. Duplicate-id error | Small to medium: one pass over the closure | Low with Finding 1, high without it | Yes, as a safety check |
| 4. Debugger source lookup | Small, but two near-duplicate functions | Medium: without it, the debugger loses source when started from a subfolder | Yes |
| 5. Docs | The plan adds a new dev doc | Low | Trim it |

### Task 4: one inverse function

`sourcePathFor` in `lib/cli/debugSession/readers.ts` and `resolveModulePath` in `lib/debugger/uiState.ts` each turn an id back into a path. The plan adds the same new candidate to both. Instead, put the inverse next to `moduleIdFor` in `lib/config/moduleId.ts`:

```ts
/** The source file for a module id, found from the program that loaded it. */
export function sourcePathForModuleId(moduleId: string, program: string): string {
  return path.join(moduleRootFor(program), moduleId);
}
```

Both functions try it first and keep their other candidates after it. The id and the path it came from are then defined in one file.

### Task 5: no new doc

`docs/dev/runtime/checkpoint-code-fingerprints.md` already has a "Module identity" section, and it is the right place for the rule. Write the rule there, add the manifest row in `incremental-builds.md`, and skip `docs/dev/compiler/module-ids.md` and its index line. Module ids are one rule plus one check, and one section covers that.

## Reuse

1. `findProjectRoot` is reused. Good.
2. `manifestDirFor` already computes "nearest config folder, or the file's own folder". If the id root stays at config files only, `moduleIdFor` should call a shared helper. With Finding 1 the two roots differ, so the helper becomes `moduleRootFor` in `lib/config/moduleId.ts`, and `manifestDirFor` stays as it is.
3. Task 3 should compute ids once per closure member and reuse them. It should not walk the folders again for each check.

## Concepts

The plan adds no concept users must learn. "Project root" already exists through `agency.json`. Finding 1 adds `package.json` to that idea. Node users already expect a project to start at `package.json`, so the guide needs one sentence. The duplicate-id error tells the user to add a config file, which they already know about.

## Concepts tied together

The plan ties module ids to the project root. That tie is deliberate: both mean "this project". It replaces a tie to the current folder, which nothing intends.

The in-memory compile path is tied in through `displayModuleId`. Its registry keys change, and they stay the same within one compile. Check one thing during Task 1: `moduleIdFor` reads the file system on every call. The in-memory compile calls it on mirror paths in a temp folder, and it must not slow down or fail there. Caching the root per folder within one compile is enough.

## A smaller alternative (fixes only the stale skip)

Your request was a plan for the stale skip: a correct rebuild that keeps a wrong file. **Task 2 alone fixes that, with today's folder-relative ids.** The manifest would record each module's id and its deps' ids as computed from the current folder. Compiling from another folder makes every entry stale, and the compiler rebuilds. That also fixes problem 3, because a module compiled from another folder is rebuilt before anything waits on it.

**This smaller plan does not meet the larger goal.** The output would still depend on the folder you compile from:

1. A package built from the wrong folder still ships the build machine's folders. Only the `prepublishOnly` check would catch it.
2. Resuming a checkpoint from another folder still refuses.
3. Compiling alternately from two folders rebuilds everything each time.

It is about a fifth of the work. It changes no ids for anyone, so no checkpoints or policies are affected.

## Recommendation

Keep the full plan, with these changes:

1. Add `package.json` as a root marker (Finding 1).
2. Describe Task 2's full reach (Finding 2).
3. Use one inverse function for Task 4.
4. Put the docs in the existing fingerprint doc, with no new doc.
5. Fix the claim that ids stay the same from the project root. With Finding 1, the claim holds for projects with an `agency.json` or a `package.json`.

If you only want the stale skip fixed now, the smaller alternative fixes it in full. It leaves the other three problems for later.
