# Second review: faster `make` plan

Reviewed: `docs/superpowers/plans/2026-12-10-faster-make-shared-symbol-tables.md`, at commit `d56814be1`.

This file is named `-review-2.md` because the plan already has an architecture review, `-REVIEW.md`. macOS file names ignore case, so a file named `-review.md` would have overwritten it.

## Summary

I checked the plan's claims against the code. Most of them hold. One does not: a view gives a function the same *set* of effects as a per-file build, but not always in the same *order*. I confirmed this with a throwaway test, described in finding 1. The order is visible in the Throws column of every doc page, so the byte-for-byte check in Task 4 can fail, and the Task 1 test cannot catch it.

Findings, most important first:

1. A function's effect list comes out in a different order depending on which files are in the table. Fix this before the views ship.
2. After this change, every file in a run shares the same symbol objects. A pass that writes into one of them would change the input of every later file. Add a test that fails if that happens.
3. Building the stdlib table over only the stale files probably saves nothing, and it adds a second freshness check per file. Build over every file in the folder, and measure the one-file-edit case, which the plan never measures.
4. Task 3 moves more code than it needs to. Only the dependency snapshot has to move above the shared build.

## What I checked and found correct

1. **The crawl order.** `visit` in `lib/symbolTable.ts` marks a path visited before it checks that the file exists or parses. It records the file before following its imports. `crawlOrder` as Task 1 Step 4 describes it matches this, including the rule that a file that failed to parse is left out with no edges.
2. **Re-export merging** reads only the files a file re-exports from, and the crawl always visits those, because `visit` follows `exportFromStatement`.
3. **Effect propagation resolves each call through the calling file's own imports, or falls back to the same file** (`makeResolver` in `lib/analysis/effects.ts`). So the set of effects a function gets cannot depend on files outside its own crawl. The plan's argument holds for sets.
4. **The two table-wide lookups** are the ones the plan names: `resolveTypeFromFile` in `lib/compilationUnit.ts` and `allEffectDeclarations`, used by `effectPayloadCheck.ts`. `findTypeAcrossFiles` also searches every file, but nothing outside tests calls it.
5. **Imported files compiled through a parent.** `compileEntry` passes its own table to the relative imports it compiles (`buildSession.ts:490`). After the change the parent's table is a view, and the view holds the same files as the parent's own build. The child sees the same table as today.
6. **Task 2's first test** expects two `SymbolTable.build` calls today: one from `buildCompiledClosure` and one from `compileEntry`. That is right.
7. **`agency doc`'s stale list.** The link re-check, which can turn a fresh page stale, runs before pass 2. So a stale list taken at the start of pass 2 is complete.
8. **The test helpers** the plan names exist: `withTempFiles`, `writeTempDir`, `HELPER`, `IMPORTS_HELPER`, `tmp`, `writeSource`, `mdSnapshot`. `buildSession.test.ts` already restores mocks after each test.

## Finding 1: effect order depends on which files are in the table

`propagateToFixpoint` in `lib/analysis/effects.ts` adds a callee's effects to the end of the caller's list, in the order it processes the functions. It processes them in an order taken from the keys of the table. A shared table holds more files, in a different order, so the functions get processed in a different order. The final list holds the same effects, but they can come out in a different order.

Here is the fixture I ran. `k` raises `fx::a`, `j` raises `fx::b`, `g` calls `k`, `h` calls `j`, and `f` calls `g` and then `h`:

```
K.agency  def k(): raises fx::a
J.agency  def j(): raises fx::b
G.agency  imports k;  def g() { return k() }
H.agency  imports j;  def h() { return j() }
M.agency  imports g, h;  def f() { const x = g()  return h() }
Z.agency  imports h, then g;  def z() { return h() }
```

I compared `SymbolTable.build(M)` with `SymbolTable.build([Z, M])`, then read `f`'s effects in each:

```
per-file: [{"effect":"fx::b"},{"effect":"fx::a"}]
shared:   [{"effect":"fx::a"},{"effect":"fx::b"}]
```

A view shares its symbol objects with the shared table, so `viewFrom(M)` gives the second order.

The order is visible in the output. `formatThrows` in `lib/cli/doc.ts` prints the list in the order it is given. The same lists feed the type checker's own propagation and `agency policy gen`. So Task 4's doc comparison can fail, or it can pass only because no stdlib function happens to have this shape today. Task 1's test cannot catch the problem, because each function in its fixture reaches only one effect.

The two orders hold the same effects, so this is not the safety bug Task 4 warns about. But it breaks the plan's rule that a view equals a per-file build, and that rule is what makes the output check meaningful.

**Recommendation:** fix the order at its cause. In `writeBack`, where each of the three views writes its labels onto the symbol (`EVERYTHING_RAISED`, `UNANSWERED_ONLY`, `CAPABILITIES_NEEDED`), sort the labels. Then the list depends only on the set, and the set is already the same in a view and in a per-file build.

Put this in its own commit, as a new first task, before Task 0 captures the "before" output. The sort changes the order of the Throws column on some doc pages, so it has to land before the capture, or every diff in Task 4 will show it. It is also a visible change to the generated docs, so the owner should agree to it.

Then add the fixture above to Task 1's `viewFrom` test. Without the sort it fails; with the sort it passes.

## Finding 2: every file in a run now shares the same symbol objects

A symbol in the table holds pieces of a syntax tree: a function's `parameters`, its `returnType`, a type's `aliasedType`. `buildCompilationUnit` passes these into the compilation unit by reference (`lib/compilationUnit.ts`, around lines 316–350). For example, `unit.importedFunctions[name].parameters` is the table's own array.

Today, each stdlib file and each doc page gets its own table, so these objects belong to one compile. After this plan, one set of objects serves all 121 stdlib compiles and every doc page. If any later pass writes into one of them, every file compiled after it sees the changed value. The output would then depend on the order the files compile in.

I searched for writes to these fields and found none. But a search cannot prove that no write exists, and a future pass could add one. Task 4's comparison catches a write only if it changes the stdlib's output in the order `make` happens to use.

**Recommendation:** add a test to Task 2 that fails on any such write. Freeze every symbol object in the run table before the compile. ES modules run in strict mode, so a write to a frozen object throws a `TypeError`:

```ts
test("compiling against a run table never writes into it", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-buildsession-out-"));
  const realBuild = SymbolTable.buildForRun.bind(SymbolTable);
  vi.spyOn(SymbolTable, "buildForRun").mockImplementation((entries, config) => {
    const table = realBuild(entries, config);
    for (const file of table?.filePaths() ?? []) deepFreeze(table!.getFile(file));
    return table;
  });
  createBuildSession().compile(
    { outDir },
    { entries: [path.join(getStdlibDir(), "ui")], quiet: true, ts: true },
  );
});
```

`deepFreeze` is a short helper in the test file that calls `Object.freeze` on every object and array it reaches. A doc test like this one would cover `agency doc` too. If a test fails, the pass that wrote into the table needs fixing before views can ship.

## Finding 3: build the stdlib table over every file, and measure the one-file edit

The plan builds the stdlib run table over the stale files only. The Design section's reason is to keep the one-file-edit case fast.

That reason doesn't hold. The parser adds a prelude import to every stdlib file except `index.agency` and `array.agency`:

```
import { ... } from "std::index";
```

This comes from `preludeImportLine` in `lib/prelude.ts`, applied in `parseAgency` in `lib/parser.ts`. So the crawl from any single stale file already reaches `std::index`, and through it most of the stdlib. A build over all 121 files parses and classifies about the same set of files as a build over one.

The filter also has a cost. To find the stale files, `compileDirectory` calls `tracker.isFresh` on every file, and then `compileEntry` calls it again (`buildSession.ts:437`). Each call hashes the file and every dependency the manifest recorded for it (`isEntryFresh` in `lib/compiler/buildManifest.ts`). When one file changed, that is a second sweep over every file.

The plan never measures this case. Task 0 and Task 4 time only `--force`.

**Recommendation:**

1. In Task 2 Step 4, build the run table over every file in the folder, and drop the `isFresh` step. Remove the Design section "Why the stdlib run builds over stale files only".
2. Add a one-file-edit timing to Task 0 and to Task 4. Add a blank line to the end of one stdlib file, time `node ./dist/scripts/agency.js compile stdlib/` without `--force`, then restore the file with `git checkout`. Put the before and after times in the PR description next to the `--force` times.

## Finding 4: Task 3 moves the output path step along with the snapshot

Task 3 Step 3's first step resolves each page's output path, with `createParents: true`, and takes its snapshot. Only the snapshot has to come before the shared build. Moving the output path step means every page's parent folders get created before any page renders. It also means that a refused output path stops the run before any page is written, rather than partway through. Task 4's comparison does not check either of these.

**Recommendation:** in step 1, take only the snapshots. Leave `resolveOwnedOutputPath` in the render loop, where it is today.

## Smaller points

1. The Design section's "Why the fallback matters" says `SymbolTable.build` throws on a re-export cycle or an unresolvable re-export. It also throws from `classifySymbols` when a file redefines a reserved type name. The fallback catches every throw, so the code is fine, but the sentence and the dev doc section in Task 4 should say "when the build throws" and give the cycle as one example.
2. Background, "Why a view gives the same answers as a per-file build", should say that the effects match as sets and that the sort from finding 1 makes the lists match. The dev doc section in Task 4 Step 3 should say the same thing.

## Effort and impact

| Change | Effort | Impact |
|---|---|---|
| Finding 1: sort the labels in `writeBack`, plus the fixture | Small: a few lines, one test | Required for the output check to mean anything. Reorders the Throws column on some doc pages once. |
| Finding 2: frozen-table test | Small: one test and a helper | Catches a class of bug that nothing else in the plan catches. |
| Finding 3: all files, plus the one-file timing | Removes code; adds one measurement | Simpler Task 2, and evidence for the one-file case. |
| Finding 4: move only the snapshot | Smaller diff | Leaves the refusal and folder creation behavior unchanged. |

None of these changes the plan's goal or its design. Views remain the right approach.

## Changes to make to the plan

1. Add a first task: sort the labels in `writeBack` in `lib/analysis/effects.ts`, in its own commit, before Task 0's capture. Ask the owner to agree to the one-time Throws order change.
2. Add the six-file fixture from finding 1 to Task 1's `viewFrom` test.
3. Add the frozen-table test from finding 2 to Task 2, and a matching one for `agency doc` to Task 3.
4. In Task 2 Step 4, build the run table over every file in the folder, and drop the stale filter and its Design section.
5. Add a one-file-edit timing to Task 0 and Task 4.
6. In Task 3 Step 3, move only the snapshot above the shared build.
7. Fix the two sentences named under "Smaller points".
