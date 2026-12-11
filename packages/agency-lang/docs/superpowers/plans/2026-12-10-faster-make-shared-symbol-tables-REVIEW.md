# Architecture review: faster `make` plan

Reviewed: `docs/superpowers/plans/2026-12-10-faster-make-shared-symbol-tables.md`

## Summary

The plan keeps the goal we agreed on: make both slow steps of `make` faster without changing their output. Four findings:

1. The time estimates in the plan are too optimistic. `make` lands near 30 s, not 27 s.
2. Task 4 (the fingerprint walk without copies) saves about 1.7 s of `make`. It also adds a way to read the parse cache without a copy, which future code could misuse. It is the one optional task.
3. `viewFrom` repeats the crawl order that `build` uses. If someone later changes one and not the other, views give wrong answers without failing any test. `build` should produce its own file order through the same function.
4. Tasks 2 and 3 are both required. `make` runs the two slow steps in parallel, so speeding up only one of them changes nothing.

None of these changes the plan's goal. Finding 2 asks whether to drop a task; the rest change how tasks are written.

## Major features and public API

The plan touches no public API.

- The `agency-lang/compiler` export exposes `compileSource`. It goes through `prepareProgram`, not the build session, so it is unaffected.
- `SymbolTable` is not exported from the package.
- `agency compile` and `agency doc` keep their flags and output. Task 5 compares the output byte for byte.

The plan does touch an area that matters for safety. `propagateEffects` decides which effects each function raises, and its results feed the Throws column in the docs, `agency policy gen`, and the capability checks. If a view reported fewer effects than a per-file build, a function could look safer than it is. Two things in the plan guard against that:

1. The view test in Task 1 compares effects, file lists, and effect declarations against a per-file build.
2. The comparison in Task 5 covers every stdlib file and every bundled agent.

This is enough coverage. The finding is that the plan should say why the comparison matters. Task 5 currently reads as a refactoring check, but effects are safety data, so a difference there is a safety bug, not a cosmetic one.

## Effort and impact of each task

`make` runs `compile-agency-code` and `doc` at the same time, so its time is set by whichever is slower. The estimates below come from the profiles in the plan's Background.

| Task | Effort | Compile step | `doc` step | Effect on `make` |
|---|---|---|---|---|
| 0: record the before state | Small | | | None (needed for Task 5) |
| 1: `viewFrom`, `buildForRun` | Medium, about 80 lines | | | None by itself (needed for 2 and 3) |
| 2: compiler uses views | Small | 28.6 → ~20 s | | None while `doc` stays at 27 s |
| 3: `doc` builds one table | Medium; reorders the mid-render save guard | | 26.8 → ~19 s | With Task 2: `slow-steps` from 28.6 to ~20 s |
| 4: fingerprint without copies | Small to medium | ~20 → ~18.5 s | ~19 → ~15 s | ~1.7 s more |
| 5: compare, measure, document | Small | | | None (proves the rest) |

Tasks 2 and 3 must ship together. Either one alone leaves `make` where it is.

The plan's estimates are too optimistic. The plan says the compile step lands at 16–18 s and `make` at about 27 s. Adding up the profile numbers:

- The compile step keeps its parsing (4.1 s) plus one round of classifying and propagating. That puts it near 20 s before Task 4, and near 18.5 s after.
- `make` after a compiler change: 0.6 s templates + 8.4 s `tsc` from scratch + 0.7 s generated data + ~18.5 s slow steps ≈ **28–30 s**, down from 39 s.
- After an ordinary edit, `tsc` takes about 3 s instead of 8.4 s, so `make` is about **23–25 s**.

**Recommendation:** correct the numbers in the plan's Task 5 and in the earlier reply. Measure them in Task 5 rather than promising them.

### Task 4 is the optional task

Task 4 saves about 1.7 s of `make`, the compile step's share. Its larger saving, 3.7 s, is in `doc`, which is no longer the slowest step after Tasks 2 and 3.

What it costs: a second way to read the parse cache. Today the cache's rule is that every caller gets its own copy, because compile passes change trees in place. `readCachedProgram` hands over the cache's only copy, on the promise that the callback doesn't change it. Nothing enforces that promise. A future caller that changes the tree would corrupt every later parse of that file in the same process. Long-running processes, such as the language server and `agency serve`, would keep the bad tree until the file changed on disk.

**Recommendation:** move Task 4 to a follow-up PR. It's the only task whose benefit is small next to the rule it relaxes. Without it, the plan still meets the goal: `make` goes from about 39 s to about 30 s. If you'd rather keep it, keep it; the plan's test for it ("the walk leaves the cached trees unchanged") covers the one caller it adds.

### Is the dev doc the right size?

The plan adds one section of about five paragraphs to `effect-propagation.md`. That fits: views are a new idea anyone changing `SymbolTable` must know about, and getting them wrong would misreport effects. No user-facing docs change.

### CI cost

The new tests add a few seconds. The stdlib test in Task 2 compiles the four `stdlib/ui` files, and the Task 1 tests crawl the stdlib's `std::index` imports through the parse cache. Both are small next to the existing suites.

## The 80/20 rule

The goal is a shorter `make` after a change to the compiler or a widely imported stdlib file. Three alternatives:

1. **Drop `doc` from local `make`.** `make ci` already skips it. But `doc` runs alongside the compile step, so dropping it saves nothing while the compile step takes 28.6 s. It would also leave the tracked doc pages stale until someone regenerates them. Not worth it.
2. **Share one table with no views.** This is the smallest code change: pass the union table to every file. The Background shows why it changes output: the type-name fallback and the effect declaration registry both search every file in the table. Not acceptable.
3. **Make the two table-wide lookups follow the file's own imports instead of searching every file.** That would let one shared table work without views. But it changes their meaning for every other caller of `SymbolTable`: the language server, `pack`, `bundle`, `agency interrupts`, and splice checking. Views leave every caller's answers as they are. Views are the better choice.

The plan is already close to the 80/20 version. Tasks 2 and 3 give most of the gain. Task 1 is what makes them safe.

## Reusing code

1. **`viewFrom` repeats `build`'s crawl order (the most important finding).** `build` orders its files by recursing in `visit`: record the file, then follow its imports in statement order. `viewFrom` replays that same order over the stored import lists. These are two pieces of code that must agree. If someone later changes `visit`'s order, views would disagree with per-file builds, and only a fixture that happens to expose the difference would catch it.
   **Recommendation:** keep the crawl in `visit` (it has to parse), but have `build` take its final file order from the same replay function `viewFrom` uses. Run the replay from each entry in turn, with one seen-set shared across them. Then `build(entry)` and `build(many).viewFrom(entry)` take their order from the same code, so the two can't drift apart. Task 1 Step 3 should say this.
2. **The import edges duplicate an existing walk.** `BuildSession.transitiveDeps` and `agencyImportTargets` already walk import graphs. They work on the closure's syntax trees, and they skip or resolve `std::` imports differently from the symbol-table crawl. The crawl's own edges are the only ones in exactly its order, so storing them in the table is right. No change.
3. **`readCachedProgram` shares the stat, parse, and store code with `parseAgencyFileCached`** through one private function, as Task 4 already says. No change, if Task 4 stays.
4. **`DocContext.symbolTable` and `CompileOptions.symbolTable` already exist.** The plan reuses both. It adds one internal option, `sharedSymbolTable`. See the next section.

## Reusing and unifying concepts

The plan adds two ideas: a view, and a run-wide table with a fallback.

**A view** is new, but small. It means "the table a build from this file would give." Only `SymbolTable`'s own code and two callers need to know about it. That cost is worth paying.

**`sharedSymbolTable` next to `symbolTable`** is two options with similar names and different rules:

- `symbolTable` means "use this table as it is." A parent compile passes its table to the files it imports.
- `sharedSymbolTable` means "use this file's view of this table."

This mirrors something already inconsistent today. When `a.agency` imports `./helper.agency`, the compiler compiles `helper` against `a`'s table, which holds more files than `helper`'s own. Compiling `helper.agency` directly uses `helper`'s own table. So `helper.js` can depend on which file reached it first. Viewing every table, the one passed down included, would fix that and leave one option. But it could change the compiled output of imported files, which breaks this plan's identical-output rule.

**Recommendation:** keep the two options in this PR, so the output comparison stays exact. Name the internal option for what it does: something like `runSymbolTable`, with a one-line comment saying "each file gets `viewFrom` of this". Treat "always use a view, even of a passed-down table" as its own follow-up, judged on whether output should depend on compile order. I'm noting it once here; I won't raise it again.

## Tying concepts together

1. **`build` and `viewFrom` should be tied.** See finding 1 under Reusing code. Both must produce the same order, so they should share the code that produces it.
2. **`doc`'s mid-render save guard is now tied to where the shared build runs.** The plan handles this by taking every snapshot before the build, and Task 3 Step 3 explains why. A comment at the build site should say "every snapshot must be taken above this line," so a later edit doesn't move the build above the snapshots.
3. **`buildForRun` ties the compile fallback to the `doc` fallback.** Both callers want exactly the same behavior: on a throw, go back to one table per file. Sharing the code is right.
4. **`readCachedProgram` ties the fingerprint to the parse cache's internals** (Task 4). This is the tie I'd avoid for now. The parse cache's whole contract is "you get your own copy."

## Does the plan still meet the goal?

Yes. The goal is a faster `make` with unchanged output, and both slow steps are covered.

If Task 4 moves to a follow-up, the plan still meets the goal: `make` goes from about 39 s to about 30 s after a compiler change, instead of about 28.5 s. That's a smaller saving of 1.7 s, not a smaller goal.

None of this review's recommendations narrows the plan to one step or one kind of file.

## Changes to make to the plan

1. Correct the time estimates in Task 5: compile step about 18–20 s, `doc` about 15–19 s, `make` about 28–30 s after a compiler change.
2. In Task 1 Step 3, have `build` take its file order from the same replay function as `viewFrom`.
3. Rename `sharedSymbolTable` to `runSymbolTable` and add a one-line comment.
4. In Task 3, add a comment at the shared build saying every snapshot must be taken above it.
5. In Task 5, say that a difference in compiled output is a safety bug, because effects feed the Throws column, `agency policy gen`, and the capability checks.
6. Ask the owner whether to keep Task 4 or move it to a follow-up. I recommend moving it.
