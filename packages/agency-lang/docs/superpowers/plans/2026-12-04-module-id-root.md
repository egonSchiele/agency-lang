# Plan: module ids that do not depend on the folder you compile from

## Why

Every compiled module carries a module id, a short path for its source file. The compiler computes it in `lib/compiler/buildSession.ts:511`:

```ts
const moduleId = path.relative(process.cwd(), absoluteInputFile);
```

So the same file gets a different id depending on where you run the compiler. Here are two compiles of one file:

```
cd ~/project            && agency compile src/main.agency   # id "src/main.agency"
cd ~/project/src        && agency compile main.agency       # id "main.agency"
cd /tmp/scratch         && agency compile ~/project/src/main.agency
                                                             # id "../../Users/me/project/src/main.agency"
```

This causes four problems.

### 1. A correct rebuild can keep a wrong file

The build manifest records every input that shapes a module's output, and the compiler skips a module whose inputs have not changed. The current folder shapes the output, but the manifest does not record it. This sequence keeps the wrong id:

```
cd scratch      && agency compile proj/foo.agency    # writes id "proj/foo.agency"
cd scratch/proj && agency compile foo.agency         # "1 file(s) up to date", id still "proj/foo.agency"
cd scratch/proj && agency compile --force foo.agency # id "foo.agency"
```

`docs/dev/compiler/incremental-builds.md` says the manifest never skips a stale file. This sequence breaks that rule.

### 2. A published package can carry the build machine's folders

kokoro PR #1615 compiled `index.js` from a scratch folder, and every id in the file became `../../../../../../../Users/adit/agency-lang/.worktrees/kokoro-0.1.2/packages/kokoro/index.agency`. The ids also changed each interrupt's `origin`, which a policy can match on.

### 3. One module can miss another module's setup

A module waits for each module it imports to set up its globals. The wait looks the other module up by id (`displayModuleId` in `lib/backends/typescriptBuilder/sectionAssembler.ts`, which also uses the current folder):

```js
await __awaitGlobalsInit("lib/util.agency", __run);
```

Suppose `lib/util.agency` was compiled earlier from another folder, and the manifest skipped it. It then registered under `"util.agency"`. `__awaitGlobalsInit` finds nothing under `"lib/util.agency"` and returns without running anything (`lib/runtime/crossModuleInitRegistry.ts:83`).

### 4. A checkpoint cannot resume from another folder

A checkpoint stores a fingerprint for each module it is paused inside, keyed by module id. If you resume from a different folder, the program is compiled with different ids, and `assertCodeUnchanged` refuses the checkpoint. `docs/dev/runtime/checkpoint-code-fingerprints.md` lists this as a limitation. With this plan, resuming from any folder in the project works.

## The rule

A module's id is the file's path relative to its module root, written with `/`.

The module root is the nearest folder at or above the file that has an `agency.json`, an `agency.local.json`, or a `package.json`. If no folder above the file has one of these, the root is the file's own folder.

`agency.json` is optional, and most projects don't have one. Most projects do have a `package.json`, so it counts as a root too. Every published Agency package has one.

The nearest root file wins, whatever its kind. We considered letting an `agency.json` win over a `package.json` below it, and set it aside. With that order, a package's ids depend on what sits above the package. This repo keeps worktrees under `packages/agency-lang`, which has an `agency.json`. A package built in such a worktree would get this id, and publish it:

```
worktrees/kokoro-0.1.3/packages/kokoro/index.agency
```

With nearest-wins, a package's ids depend only on the package, so the id is `index.agency` in the main checkout, in any worktree, and in `node_modules`.

The cost is that two files under different roots can get the same id, and a root file added higher up does not separate them. Task 3 turns that into a compile error.

Here is what the rule gives:

| File | Root files | Id today (depends on the folder) | Id with this plan |
|---|---|---|---|
| `~/app/src/main.agency` | `~/app/agency.json` | `src/main.agency` from `~/app`, `main.agency` from `~/app/src` | `src/main.agency` |
| `~/app/lib/util.agency` | `~/app/package.json` | `lib/util.agency` from `~/app` | `lib/util.agency` |
| `~/mono/packages/a/index.agency` | `~/mono/agency.json`, `~/mono/packages/a/package.json` | `packages/a/index.agency` from `~/mono` | `index.agency` |
| `packages/kokoro/index.agency` | `packages/kokoro/package.json` | `index.agency` from `packages/kokoro` | `index.agency` |
| `tests/agency-js/llm-retry/agent.agency` | `tests/agency-js/llm-retry/agency.json`, `packages/agency-lang/agency.json` | `tests/agency-js/llm-retry/agent.agency` from `packages/agency-lang` | `agent.agency` |
| `~/loose/a.agency`, which imports `./lib/b.agency` | none | `a.agency` and `lib/b.agency` from `~/loose` | `a.agency` and `b.agency` |

When you compile from the top folder of a project, ids stay the same as today if that folder holds the project's only root file. Ids change in three cases:

1. You compiled from a subfolder of the project. The id is now the path from the root.
2. A file sits below a nested root file: an `agency.json`, `agency.local.json`, or `package.json` in a subfolder. The id is now the path from that nested folder.
3. A loose script with no root file above it imports files in other folders, as in the last row. Each file's id is now its file name.

This repo has about 55 nested `agency.json` files, mostly one per `tests/agency-js/` folder, so case 2 applies to many of its tests. No expected-output file in those folders contains a long id. `make fixtures` covers `tests/typescriptGenerator`, which has no nested root, so it should show no diff. The stdlib and `lib/agents/` have no nested root file, so stdlib ids stay `stdlib/<name>.agency`, and `std::` origins do not change.

The id is a function of the file's path and the root files above it. It never contains `..`, and it is never an absolute path.

## What changes

### Task 1: one function computes every module id

Add `lib/config/moduleId.ts`, next to `findProjectRoot`:

```ts
/** Folder → module root. Pass the same object to every call in one compile
 *  so each folder is looked up once. */
export type ModuleRootCache = Record<string, string>;

/** The nearest folder at or above `file` with an agency.json,
 *  agency.local.json, or package.json; the file's own folder when none has. */
export function moduleRootFor(file: string, cache?: ModuleRootCache): string { ... }

/** A module's id: its path relative to its module root, with `/` separators.
 *  `absoluteFile` must be absolute. The id uses the path as given, with no
 *  realpath: symlinks are not supported. */
export function moduleIdFor(absoluteFile: string, cache?: ModuleRootCache): string {
  return path.relative(moduleRootFor(absoluteFile, cache), absoluteFile).split(path.sep).join("/");
}
```

`moduleRootFor` checks `agency.json` and `agency.local.json` with `hasProjectConfig`, which `findProjectRoot` already uses. It adds the `package.json` check.

Use `moduleIdFor` in the three places that compute ids today:

1. `lib/compiler/buildSession.ts:511`: `const moduleId = moduleIdFor(absoluteInputFile);`. This is one lookup per compiled module, so it takes no cache.
2. `displayModuleId` in `lib/backends/typescriptBuilder/sectionAssembler.ts`: for an absolute path, return `moduleIdFor(abs)`. Keep the early return for a path that is already relative. Rewrite its doc comment, which says the current folder at compile time does not matter.
3. `lib/serve/metadata.ts:58`. `agency serve` compiles the file, then keeps only the exported functions whose compiled `module` equals this id (`lib/serve/discovery.ts:37`). If this call site kept the current folder, a server started from a subfolder would find no endpoints.

`lib/backends/` already imports from `lib/config/`, so `sectionAssembler.ts` can import the function.

The other `path.relative(process.cwd(), …)` calls on source files in `lib/` only print a path (`importCycle.ts:52`) or match user globs (`coverage.ts:225`). They need no change.

#### The sandboxed compile gets a root

`compileValidatedClosure` in `lib/compiler/compileValidatedClosure.ts` copies a closure into a new folder under the system temp folder and compiles each module there with `compileSource`. Its registry keys go through `displayModuleId`. The temp folder has no root file above it, so under the rule each copied file's id would be its file name:

```
/tmp/agency-sandbox-abc/tools/util.agency   -> "util.agency"
/tmp/agency-sandbox-abc/agents/util.agency  -> "util.agency"
```

Two modules would then register under one key, and one module's globals would never be set up.

To prevent this, `compileValidatedClosure` writes an empty `agency.json` (`{}`) at `mirrorRoot` before it copies the modules. The copies then get ids from the mirror's top folder: `tools/util.agency` and `agents/util.agency`. Nothing in the compile reads an `agency.json` near the source file. The sandbox compile takes its config as an argument, and pkg imports are not allowed there. So the file changes only the ids.

When `fingerprintModuleIds` is on, `useStableModuleIds` maps the keys back to the real source paths, which have real roots. A trusted module compiled on the host and a sandboxed module that waits for it then agree on the key from any folder. Today they agree only when both compiles run from the same folder.

### Task 2: the manifest records the ids

The manifest gets a new field, `moduleIdsHash`. It is a hash of the module's own id and the id of each of its deps, in the same order as `deps`. `isEntryFresh` recomputes it and treats a mismatch as stale.

A module's output contains the ids of the modules it waits on. A module can wait on one it does not import directly. `deps` lists all transitive deps (`buildSession.ts:552`), so the hash covers every id that can appear in the output. Do not narrow `deps` to direct imports, or this guarantee breaks.

The manifest lives at the entry file's project root, or at the entry's own folder when there is none. A module's id can change while the manifest stays where it is and nothing else in the entry changes:

1. Someone adds or removes a root file in a subfolder. Every file under it gets a new id.
2. Someone adds or removes a root file above a dep that sits outside the entry's root.
3. Someone adds or removes a `package.json` in a project with no `agency.json`. The manifest doesn't move, because the manifest's root never counts `package.json`.

This field catches all three. Without it, the manifest skips a stale file in each case.

The freshness check computes ids for every transitive dep of every module, on the warm path. Each lookup without a cache walks up to the file system root. The tracker holds one `ModuleRootCache` for the compile and passes it to every `moduleIdFor` call, so each folder is looked up once. The cache lives on the tracker, not at module level, because a long-running watch process must see root files added between compiles.

Bump the manifest schema to version 3. Old manifests are discarded on load. The compiler stamp already changes with each agency-lang upgrade, so projects already rebuild in full after upgrading, and the bump adds no extra rebuild. Add `moduleIdsHash` to `entryHasValidShape`.

### Task 3: refuse two modules with the same id

Files with different roots can get the same id. Two modules with one id would overwrite each other in the init, fingerprint, and globals registries. Today's ids can never collide, because they are all paths from one folder. So this check is new safety the rule needs.

The check goes in `buildCompiledClosure` in `lib/compiler/compileClosure.ts`. Every closure is built there, for `buildSession` and for the sandboxed compile, so one check covers both. It computes each member's id once, with one `ModuleRootCache`. If two different files share an id, it throws a `CompileClosureError`, which callers already report as a compile error.

The message depends on whether a root file can fix it. When at least one of the two files has no root file above it, an `agency.json` in the folder that holds both gives that file a longer id:

```
Two modules have the id "util.agency":
  /Users/me/loose/tools/util.agency    (no agency.json or package.json above it)
  /Users/me/loose/agents/util.agency   (no agency.json or package.json above it)
Add an agency.json to /Users/me/loose, the folder that holds both. Each module then gets its path from there.
```

The suggested folder is the deepest folder that holds both files. If that folder is the home folder or the top of the file system, an `agency.json` there would become the root of every unrelated project below it. The message then says to rename one of the files.

When both files have a root file above them, a new file higher up changes nothing, because the nearest root wins:

```
Two modules have the id "index.agency":
  /Users/me/mono/packages/a/index.agency   (root: /Users/me/mono/packages/a)
  /Users/me/mono/packages/b/index.agency   (root: /Users/me/mono/packages/b)
Rename one of the files. Each module's id is its path from its root, and these two paths are the same.
```

This is the one case where the plan makes a working program stop compiling with no fix except a rename: two packages in a monorepo that import each other by relative path and share a file name. The package-name prefix in "Not in this plan" would remove it.

The closure holds only user files. A `std::` import is not a member, so a user file at `<root>/stdlib/fs.agency` and the real `stdlib/fs.agency` are not compared here. See "Not in this plan" item 2. Modules from `pkg::` imports are compiled ahead of time and are not members either.

### Task 4: one function turns an id back into a path

The debugger turns a module id back into a file path in three places, each resolving the id against the current folder:

1. `sourcePathFor` in `lib/cli/debugSession/readers.ts` finds the `.agency` source for `agency debug session`.
2. `resolveModulePath` in `lib/debugger/uiState.ts` finds the `.agency` source for the interactive debugger.
3. `agencyToJsFile` in the same file calls `resolveModulePath` with `.js` and `.ts`. `loadSourceMap` uses it to find a module's compiled file. Without it, the debugger has no source map for the module and cannot show a line.

Today the debugger usually runs from the folder that compiled the program, so these work. With root-relative ids, a debugger started from a subfolder would resolve `src/main.agency` to `src/src/main.agency`.

Add the inverse of `moduleIdFor` to `lib/config/moduleId.ts`:

```ts
/** Where the source for `moduleId` would be, for a module under the same
 *  module root as `program`: any file of the program, source or compiled.
 *  The caller checks that the file exists. */
export function sourcePathForModuleId(moduleId: string, program: string): string {
  return path.join(moduleRootFor(program), moduleId);
}
```

All three lookups try it first, check that the file exists, and keep their existing candidates after it. For `.js` and `.ts`, swap the extension on its result. A module under a different root, such as a stdlib file or a module below a nested root, still resolves through the existing candidates. So does a program whose compiled file sits in an output folder outside the source root.

Each lookup needs the program's path:

1. `sourcePathFor` already receives it. `agency debug session` passes `record.program`, the compiled file, which sits beside its source unless the project sets an output folder.
2. `UIState` does not know it today. Add `setProgram(path)` to `DebuggerUI`, which passes it to `UIState`. `lib/cli/debug.ts` calls it with the `.agency` file it was asked to debug. `lib/cli/attach.ts` calls it with `record.program`. When it was never called, the lookups use only their existing candidates.

`agency coverage` matches hits to source maps by id, and both come from the compiler, so it keeps working. It has two gaps under the new ids. See "Not in this plan" item 5.

### Task 5: docs and changelog

1. `docs/dev/runtime/checkpoint-code-fingerprints.md`: rewrite the "Module identity" section with the rule, why the nearest root file wins, the duplicate-id check, the sandbox's `agency.json`, and a pointer to `lib/config/moduleId.ts`. Remove the limitation about resuming from a different folder.
2. `docs/dev/compiler/incremental-builds.md`: add `moduleIdsHash` to the entry table, with one line on why the id is an input to the output. Update the schema version note.
3. Fix the comment in `lib/runtime/coverageCollector.ts`, which says ids are relative to the current folder.
4. A changelog note in the PR description. `CHANGELOG.md` has no unreleased section, and its entries are written at release from the merged PRs. The note says module ids, and so interrupt `origin`, no longer depend on the folder you compile from. It names the three cases where ids change. A policy rule that matches `origin` needs the new path in those cases. It also names the new compile error, and the loose-script case that hits it: a script with no root file above it that imports `./tools/util.agency` and `./agents/util.agency`.

## Tests

1. `moduleIdFor` unit tests:
   1. A file below an `agency.json` gets its path from that folder.
   2. A file below a `package.json` and no `agency.json` gets its path from the `package.json` folder.
   3. The nearest root file wins. A `package.json` in a subfolder beats an `agency.json` further up. This is the worktree case: a package folder below an unrelated `agency.json` gets its path from the package folder.
   4. A nested `agency.json` wins over one further up.
   5. An `agency.local.json` alone marks a root.
   6. A file with no root file above it gets its file name. The test uses the system temp folder, because a home folder can hold a stray `package.json`.
   7. The id uses `/` on every platform.
   8. With a shared `ModuleRootCache`, a second lookup in the same folder does not read the file system: it gives the cached root even after the root file is deleted.
2. A compile test that reproduces problem 1. Compile one file from two different current folders, without `--force`. Both outputs contain the same id, and the second compile's output is byte-for-byte the first one's.
3. Manifest tests for Task 2, one for each case:
   1. Add an `agency.json` in a subfolder. The next compile rebuilds the modules under it and their dependents.
   2. Add a root file above a dep outside the entry's root. The next compile rebuilds the dep and the entry.
   3. Add a `package.json` to a project with no `agency.json`. The next compile rebuilds the modules whose ids changed.
4. Closure tests for Task 3:
   1. Two loose files with the same name fail with the first message, naming the folder that holds both.
   2. After adding that `agency.json`, the same program compiles.
   3. Two files under separate roots fail with the second message.
5. A sandbox test for Task 1. A sandboxed closure with two files of the same name in different folders, each with a global, compiles and runs, and each module sees its own global.
6. A serve test for Task 1. Serve a file from a subfolder of its root, and find its exports.
7. Debugger tests for Task 4:
   1. `sourcePathForModuleId` unit tests.
   2. A debug-session test where `sourcePathFor` finds `src/main.agency` from the `src/` folder.
   3. A `UIState` test where `resolveModulePath` finds a module's `.agency` and `.js` files from a subfolder once `setProgram` was called.
8. `make fixtures` shows no diff.
9. `make -j siblings` at the repo root leaves every package's `index.js` unchanged.

Run these locally:

1. The new and changed unit tests.
2. The tests in `lib/debugger/` and `lib/cli/debugSession/`.
3. The agency-js tests in `tests/agency-js/debugger/`. Each of their seven folders has its own `agency.json`, so each entry's id becomes `agent.agency`.
4. One statelog agency-js test, because statelog records ids.

Per the repo rules, let CI run the full agency suite.

## Not in this plan

1. **Packages that share an id.** Every published package's entry is `index.agency` at its root, so each has the id `index.agency`. A program that imports kokoro and whisper-local loads two modules with one id, and a user's own `index.agency` makes a third. Every module registers its globals setup, its callbacks setup, and its code fingerprint under its id, and each registry keeps the last write. The fingerprint is the one that matters: a checkpoint paused inside a package's code records the hash of whichever `index.agency` loaded last, so an edit to the package can go undetected on resume. This is already true today for a package built from its own folder. A fix could prefix a package's ids with its name from `package.json`. It changes published files and interrupt `origin` for every package, so it should be its own plan. That plan would also be where `pkg::` origins come back, so it should revisit the `node_modules/<pkg>/…` branch of `moduleIdToOrigin` in `lib/runtime/origin.ts` and `isExternalModule` in `coverageCollector.ts`. Under this plan neither can match a real package, because every installed package has a `package.json`, so its ids never contain `node_modules`. They stay in place until that plan.
2. **A user file named like a stdlib module.** `moduleIdToOrigin` maps any id that starts with `stdlib/` to `std::…`. A user file at `<root>/stdlib/fs.agency` gets the origin `std::fs`, and a policy rule on `origin` cannot tell it from the real one. This is true today, and this plan doesn't change it. It needs its own ticket.
3. **A publish check for packages.** The `prepublishOnly` check we discussed is separate, and works with or without this plan.
4. **The sandboxed compile's other ids.** Its frames use absolute paths or `agency_<nanoid>` names. Its output is never written to disk or published.

5. **Coverage across roots.** The coverage collector keys hits by module id and scope name. Two files under separate roots can share an id, so a report over both counts a hit in one for the other. This repo's `tests/agency-js/` folders each have an `agent.agency` under its own `agency.json`, so their `main` scopes share hits. The collector's `node_modules` filter also no longer matches an installed package's ids. Keying hits by the module's absolute source path fixes both. It means passing the source path to every `Runner` the generated code creates, which changes every generated fixture, so it is its own PR.

## Risk

A checkpoint records module ids. Suppose a checkpoint was saved by a build whose ids change under this plan, and the program is rebuilt. The checkpoint's ids then match no loaded module, and `assertCodeUnchanged` refuses the resume with `CheckpointCodeChangedError`. The program never runs the wrong code. A paused run on a hosted server is refused the same way after a redeploy. The same refusal already happens when you resume from a different folder, and usually after an agency-lang upgrade, because a new compiler often changes the generated code.

A program that compiles today can fail with the new duplicate-id error. The loose-script case is the most likely one, and an `agency.json` in the script's folder fixes it. Two files under separate roots, such as two packages in a monorepo that import each other, have no fix except renaming one file.
