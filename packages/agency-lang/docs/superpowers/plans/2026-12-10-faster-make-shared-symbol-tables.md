# Faster `make`: one symbol table build per run

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut the two slow steps of `make` (compiling the stdlib, and `agency doc`) by removing work they repeat for every file, without changing one byte of their output.

**Architecture:** `SymbolTable.build` runs once per run instead of once per file. Each file then gets a *view* of that table: a smaller `SymbolTable` holding exactly the files, in exactly the order, that a build starting at that file would have produced. `build` and the view take their file order from the same function, so the two cannot drift apart.

**Reviews:** `docs/superpowers/plans/2026-12-10-faster-make-shared-symbol-tables-REVIEW.md` and `…-review-2.md`. This plan already includes their changes, with one exception: the second review's finding 3, explained under "Why the stdlib run builds over stale files only". The fingerprint walk the first review moved to a follow-up is described at the end.

**Tech Stack:** TypeScript, vitest.

**Spec:** None. This plan comes from the profiling in the conversation of 2026-12-10, summarized in the Background below.

## Global Constraints

- The compiled `.js` for every stdlib file and every bundled agent, and every page `agency doc stdlib` writes, must be byte-for-byte identical before and after this change. Task 1 captures the "before"; Task 5 compares. Task 0 lands before the capture, because it changes the order of some effect lists on purpose. The symbol table decides which effects each function raises, and those effects feed the Throws column, `agency policy gen`, and the capability checks. A difference in output is therefore a safety bug.
- Tasks 2 and 3 ship in the same PR. `make` runs the compile step and `doc` at the same time, so speeding up only one of them does not change how long `make` takes.
- Use objects instead of maps, arrays instead of sets, and types instead of interfaces (repo `CLAUDE.md`).
- A `catch` block logs what it caught (`docs/dev/contributing/anti-patterns.md`).
- Format only the files this PR touches with prettier. Never run `pnpm run fmt:ts`, which formats the whole tree.
- Commit messages go in a file, passed with `git commit -F <file>`.

---

## Background: how this works today

This part explains the current code, with the measurements that motivated the plan. The design and the tasks come after.

### Where `make`'s time goes

Running `make` after a change to the compiler takes about 39 seconds on the owner's machine. Most of it is the `slow-steps` target, which runs three commands at the same time:

| Step | Time |
|---|---|
| `compile-agency-code`: `agency compile --force stdlib/` plus the five bundled agent folders | 28.6 s |
| `doc`: `agency doc stdlib -o docs/site/stdlib/` | 26.8 s |
| `examples` | 1.0 s |

The three run in parallel, so the slowest one sets the time. CPU profiles of the two big steps show where their time goes:

| Work | Compile step | `doc` step |
|---|---|---|
| `SymbolTable.build`, called once per file | 13.1 s | 8.8 s |
| `dependencyFingerprint`, called once per file (twice per page in `doc`) | 2.2 s | 7.6 s |
| Copying cached syntax trees (`structuredClone`), counted inside the two rows above | 3.9 s | 5.5 s |
| Parsing (each file once, thanks to the parse cache) | 4.1 s | 6.3 s |

### What a symbol table is, and why every file builds one

Before the compiler can compile `coding.agency`, it needs to know what every imported name means. For example, it needs the parameters of `bash` from `std::shell`, and which interrupts `bash` can raise. `SymbolTable.build(entry)` in `lib/symbolTable.ts` collects that. It does four things:

1. **It crawls.** It parses `entry`, then every file `entry` imports, then every file those import, and so on. The crawl is depth-first, in the order the import statements appear. Each file is visited once.
2. **It classifies.** For each file, `classifySymbols` records its declarations: functions, nodes, types, and effects.
3. **It merges re-exports.** A file that says `export { x } from "./y.agency"` gets `x` copied in from `y`.
4. **It propagates effects.** `propagateEffects` in `lib/analysis/effects.ts` gives every function the effects of everything it calls. If `run` calls `helper`, and `helper` raises `fx::go`, then `run` also raises `fx::go`.

`SymbolTable.build` already accepts a list of entry files. It then crawls from each one and returns one table covering all of them.

The compiler builds a new table for every file it compiles. In `compileEntry` in `lib/compiler/buildSession.ts`:

```ts
const symbolTable = timed(
  `Built symbol table for ${absoluteInputFile}`,
  verbose,
  () => options?.symbolTable ?? SymbolTable.build(absoluteInputFile, config),
);
```

`make` compiles 121 stdlib files, so the crawl runs 121 times. Most stdlib files import `std::index`, which imports most of the stdlib, so each crawl covers much of the same ground. With `-v`, the compile step reports 204 "Built symbol table" lines, adding up to 15.7 seconds. The 121 stdlib files account for 14.8 seconds of that.

`agency doc` does the same thing per page. `symbolTableFor` in `lib/cli/doc.ts` builds a table for each page, and its comment says so:

> One symbol table PER PAGE, rooted at that page's own file. … (An older comment here claimed one table per run; the code never did that.)

### The compiler already shares a table for user code, and then ignores it

For user code (anything outside `stdlib/`), the compiler builds a *compile closure* first (`buildCompiledClosure` in `lib/compiler/compileClosure.ts`). The closure covers every file the entry reaches, and it builds one symbol table for all of them:

```ts
const symbolTable = SymbolTable.build(entryFiles, config);
```

The closure keeps that table in `closure.symbolTable`. But `compileEntry` never reads it; it builds a second table for the same file. For a small user program that imports `std::shell` and `std::agents/agency/coding`, the second table costs 0.4 seconds.

The stdlib takes no closure at all. `ensureCompiledClosure` and `compileDirectory` both skip stdlib files on purpose. The init-order analysis a closure exists for is not needed there.

### Why one shared table cannot simply be handed to every file

A table built from many entry files holds more files than a table built from one. Most lookups go through a file's own imports, so the extra files are invisible to them. Two lookups are different, because they search every file in the table:

1. **Type lookup.** `resolveTypeFromFile` in `lib/compilationUnit.ts` first looks in a preferred file, then returns the *first* file in the table that declares a type with that name. With extra files in the table, that could be a file the compiled file never imports. The result feeds the Zod schemas in the compiled output.
2. **Effect declarations.** The type checker merges every effect declaration in the table (`collectDeclarations` in `lib/typeChecker/effectPayloadCheck.ts`). Extra files would add their declarations, and could add conflict diagnostics.

`filePaths()` has other callers too, including `lib/analysis/interrupts.ts`, the LSP, `pack`, `bundle`, and splice checking. All of them assume the table holds exactly one crawl's worth of files.

So sharing one table would change the output. The design below shares the *work* of building the table, and still gives each file a table with the same contents and order a per-file build produces.

### Why a view gives the same answers as a per-file build

The expensive steps of a build each give the same result for a file no matter where the crawl started:

1. **Classifying** reads only that file's own syntax tree.
2. **Merging re-exports** into a file reads only the files it re-exports from. The crawl always visits those, because it follows `export … from` statements.
3. **Propagating effects** moves effects from a function to its callers, never the other way. A function's effects come only from the functions it calls. Those live in the files it imports, and the crawl always reaches them. So the *set* of effects is the same. The *order* of the list is not, yet. See the next section.

What *does* depend on the starting point is which files are in the table, and their order. A view fixes both. It replays the crawl from one file over import lists stored during the build, and keeps only the files that replay reaches, in the order it reaches them.

Here is an example with four files:

```
main.agency   imports helper.agency, then types.agency
helper.agency imports nothing
types.agency  imports nothing
other.agency  imports helper.agency   (main never imports other)
```

`SymbolTable.build(main)` crawls `main`, `helper`, `types`, in that order. A shared build from `[other, main]` crawls `other`, `helper`, `main`, `types`. The view `shared.viewFrom(main)` replays the crawl from `main`: `main`, then its imports in order, `helper` and `types`. That gives the same three files in the same order as `SymbolTable.build(main)`, so both lookups above return the same thing.

### Effect lists come out in an order that depends on the table

`propagateToFixpoint` in `lib/analysis/effects.ts` appends a callee's effects to the end of the caller's list, in the order it processes functions. That order starts from the table's key order. A table with more files, in a different order, processes functions in a different order. Here is a fixture where `k` raises `fx::a`, `j` raises `fx::b`, `g` calls `k`, `h` calls `j`, `f` calls `g` and then `h`, and an unrelated file `Z` imports `h` before `g`:

```
per-file build from M:   f raises [fx::b, fx::a]
shared build from [Z, M]: f raises [fx::a, fx::b]
```

The order is visible: `formatThrows` in `lib/cli/doc.ts` prints the list in the order it gets it. Task 0 fixes this at its cause by sorting each list when `writeBack` stores it on the symbol. After that, a list depends only on its set, and the set is the same in a view and in a per-file build. The sort changes the order of some Throws columns and capability lists once, before Task 1 records the "before" output.

### Guards against a file saved mid-run

`agency doc` takes a dependency snapshot of each page right before rendering it, and a second one after. If they differ, it marks the page "do not cache", because a file changed while the page was rendering. The comment on `captureDepSnapshot` in `lib/cli/docLedger.ts` says the snapshot must come before `SymbolTable.build` reads the dependencies. With one build per run, the build moves to the start of rendering, so every page's snapshot must be taken before that build. Task 4 does this.

The compile manifest has no such guard. `ManifestTracker.record` hashes a module's inputs after the module compiles. Before this plan, each file built its own symbol table at the moment it compiled, so the window between reading a dependency's symbols and recording its hash was one file's compile. After Task 3, every file in a run reads symbols from a table built at the start of the run: the stdlib run table, or, for user code, the closure's table. So a dependency saved partway through a run can leave a file compiled and checked against the dependency's old symbols, while the manifest records the new hash. The plan does not add a guard; see the first Review Focus item, which is a decision for the owner.

---

## Design

1. **`SymbolTable` remembers each file's imports**, and gains two methods:
   - `viewFrom(entry)` returns the table a build starting at `entry` would have produced, or `null` if `entry` is not in the table.
   - `SymbolTable.buildForRun(entries, config)` builds one table for a whole run. If the build throws, it logs one line and returns `null`, and the caller falls back to building one table per file, as today.
2. **`build` and `viewFrom` share one ordering function.** The crawl in `visit` still parses files and records their imports. But `build` takes its final file order from the same replay function `viewFrom` uses. So `build(entry)` and `build(many).viewFrom(entry)` get their order from the same code.
3. **The compiler uses a view whenever it has a run-wide table.** `compileEntry` takes, in order: a table the caller passed in (unchanged behavior), then a view of the run's table, then a view of the closure's table, then a fresh build. A stdlib directory run builds its run table once, over the files that are not up to date.
4. **`agency doc` builds one table for the pages it renders**, after taking every page's pre-render snapshot. It gives each page a view.

### Why `build` shares the ordering function

`build` gets its file order from the crawl: `visit` records a file, then follows its imports in statement order. A view has to produce that same order. If the order lived in two places, `visit` and `viewFrom`, a later change to one would make views disagree with per-file builds. The only symptom would be a wrong effect list or a wrong type match, and only a fixture that happened to expose the difference would catch it. With one ordering function, the two cannot disagree.

### Why the fallback matters

`SymbolTable.build` can throw. A re-export cycle is one example; a file that redefines a reserved type name is another. Today, that throw affects only the files whose crawl reaches the bad file. A run-wide build would throw for every file. So `buildForRun` catches the error, logs one line, and returns `null`. Then every file builds its own table as it does today, and reports the error in the same place it does today. For example, `doc` still renders every other page with its Throws column.

### Why the stdlib run builds over stale files only

`tracker.isFresh(file)` says whether the manifest lets a file be skipped. If one stdlib file changed, today's compile builds tables only for the files that recompile. With `--force`, every file is stale, so the run-wide build covers all of them.

The second review suggested building over every file instead, because each stdlib file's prelude imports `std::index`, which it expected to reach most of the stdlib. A measurement says otherwise. A crawl from `stdlib/path.agency` reaches 2 files (29 KB), because `std::index` imports very little. A build over all 121 stdlib files reads 1.4 MB and takes about 3.9 s. So building over every file would add up to about 4 s to a one-file edit of a file few others import. The extra `isFresh` sweep the filter costs only hashes files, which is far cheaper. Tasks 1 and 5 time the one-file edit, so the PR shows the result.

---

## Review Focus

1. **A dependency saved partway through a compile.** After Task 3, a stdlib run and a user compile both read every file's symbols from a table built at the start of the run. Before, each file built its table when it compiled. Suppose `d.agency` is saved mid-run and adds an `interrupt` to `f`, and `s.agency` calls `f` in a static initializer. `s` is checked against the old `f`, so the static-init check reports nothing. The manifest then records the new hash of `d`, and the next build skips `s`, so the missing error stays missing until `d` or `s` changes again. The capability check has the same exposure. Runtime behavior does not: the compiled code reads capabilities from the syntax tree, not the table. **Recommendation:** accept this, because it needs a save during the run (about 16 seconds for the stdlib), and `--force` or any later edit to the file repairs it. This is the owner's decision. If the answer is no, the fix is: record the mtime and size of every file in the table when it is built, and pass `cacheable: false` when any file in a module's view has changed by the time the module is recorded. Checking only the module's own file is not enough.
2. **A re-export cycle anywhere in the run.** Covered by a test in Task 2 (`buildForRun` returns `null`) and a test in Task 4 (other pages keep their Throws column).
3. **Watch mode and other long-lived sessions.** The stdlib run table is passed down through the options of one `compileDirectory` call (as `runSymbolTable`), so it cannot outlive that call. The closure's table lives exactly as long as the closure, which `setClosure` and `reset()` already manage. No extra test.
4. **Compiling one stdlib file** (`agency compile stdlib/shell.agency`). This takes no shared table, so it behaves exactly as today. No extra test.
5. **The language server** passes unsaved editor text as `overrides` to `SymbolTable.build`. This plan does not touch that path.
6. **A later compile pass that writes into a symbol.** After this plan, every file in a run shares the same symbol objects, and symbols hold pieces of syntax trees by reference. A write into one would change the input of every file compiled after it. Covered by the frozen-table tests in Tasks 3 and 4.

---

## File Structure

| File | Change |
|---|---|
| `lib/analysis/effects.ts` | `writeBack` stores each effect and capability list sorted (Task 0). |
| `lib/symbolTable.ts` | Store each file's resolved imports. Add `viewFrom` and `buildForRun`. `build` takes its file order from the function `viewFrom` uses. |
| `lib/symbolTable.test.ts` | Tests: a view equals a per-file build; `buildForRun` falls back on a cycle. |
| `lib/compiler/buildSession.ts` | `compileEntry` uses views; stdlib directory runs build one shared table. |
| `lib/compiler/buildSession.test.ts` | Tests: one build for a user file; one build for a stdlib folder. |
| `lib/cli/doc.ts` | Take every snapshot first, build one table, give each page a view. Update comments. |
| `lib/cli/docCache.test.ts` | Tests: one build per doc run; a cycle leaves other pages their Throws. |
| `docs/dev/compiler/effect-propagation.md` | New section explaining views. |

---

### Task 0: Sort each symbol's effect lists

The Background section "Effect lists come out in an order that depends on the table" explains why. This task lands first and on its own, because it changes some output on purpose, and Task 1 records the output after it.

**Files:**
- Modify: `lib/analysis/effects.ts` (`writeBack`)
- Test: `lib/symbolTable.test.ts`
- Regenerate: any test fixture or `docs/site/stdlib/` page whose effect or capability order changes

- [ ] **Step 1: Write the failing test**

Add to `lib/symbolTable.test.ts`, using `withTempFiles`. This fixture is also used by Task 2, so define it once at the top level of the file as `ORDER_FIXTURE`:

```ts
const ORDER_FIXTURE = {
  K: `effect fx::a { v: string }\nexport def k(): string {\n  raise fx::a("a", { v: "x" })\n  return "k"\n}\n`,
  J: `effect fx::b { v: string }\nexport def j(): string {\n  raise fx::b("b", { v: "x" })\n  return "j"\n}\n`,
  G: `import { k } from "@K@"\nexport def g(): string {\n  return k()\n}\n`,
  H: `import { j } from "@J@"\nexport def h(): string {\n  return j()\n}\n`,
  M: `import { g } from "@G@"\nimport { h } from "@H@"\nexport def f(): string {\n  const x = g()\n  return h()\n}\n`,
  Z: `import { h } from "@H@"\nimport { g } from "@G@"\nexport def z(): string {\n  return h()\n}\n`,
};

it("stores a function's propagated effects sorted", () => {
  const { paths, cleanup } = withTempFiles(ORDER_FIXTURE);
  try {
    const f = SymbolTable.build(paths.M).getFile(path.resolve(paths.M))!.f as FunctionSymbol;
    expect(f.interruptEffects).toEqual([{ effect: "fx::a" }, { effect: "fx::b" }]);
  } finally {
    cleanup();
  }
});
```

Import `FunctionSymbol` as a type from `./symbolTable.js`.

- [ ] **Step 2: Run it and confirm it fails**

```bash
mkdir -p $TMPDIR/agency-faster-make
pnpm vitest run lib/symbolTable.test.ts > $TMPDIR/agency-faster-make/t0.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t0.log
```

Expected: the new test fails, receiving `fx::b` before `fx::a`.

- [ ] **Step 3: Sort in `writeBack`**

In `writeBack` in `lib/analysis/effects.ts`, pass `[...summary.effects].sort()` to `view.writeBack` instead of `summary.effects`. This covers all three views: raised effects, unanswered effects, and capabilities. The labels are strings, so the default sort is right.

- [ ] **Step 4: Run the affected tests, and update order-only expectations**

```bash
pnpm vitest run lib/symbolTable.test.ts lib/analysis lib/typeChecker lib/cli/doc.test.ts lib/cli/docCache.test.ts lib/backends > $TMPDIR/agency-faster-make/t0.log 2>&1; tail -60 $TMPDIR/agency-faster-make/t0.log
```

Expected: the new test passes. A test that fails only because two effects or capabilities swapped places gets its expectation reordered. A test that fails for any other reason is a bug in Step 3; fix it there.

- [ ] **Step 5: Regenerate fixtures and the stdlib doc pages**

```bash
make build && make fixtures > $TMPDIR/agency-faster-make/fixtures.log 2>&1; echo $?
node ./dist/scripts/agency.js doc stdlib -o docs/site/stdlib/ > $TMPDIR/agency-faster-make/doc0.log 2>&1; echo $?
git status --short
git diff --stat
```

Expected: both exit 0. Every changed fixture and doc page differs only in the order of effects or capabilities. Read the diff to check this.

- [ ] **Step 6: Typecheck, format, commit**

```bash
pnpm run typecheck > $TMPDIR/agency-faster-make/tc0.log 2>&1; echo $?
pnpm exec prettier --write lib/analysis/effects.ts lib/symbolTable.test.ts
git add -u
git commit -F <message file>
```

Commit message: "Effects: store each symbol's propagated effect lists sorted, so the order does not depend on the table". `git add -u` only stages tracked files, which is everything this task changes; check `git status` first.

---

### Task 1: Capture the "before" output and timings

This task changes no code. It records what the stdlib build and `doc` produce after Task 0, so Task 5 can prove the rest of the plan does not change the output.

- [ ] **Step 1: Build the worktree**

Run from `packages/agency-lang` in the worktree:

```bash
pnpm run templates && make build && node ./scripts/stage-agents.mjs lib/agents dist/lib/agents
```

Expected: exits 0.

- [ ] **Step 2: Write the capture script**

Save this as `$TMPDIR/agency-faster-make/capture.sh`, outside the repo, and make it executable. It refuses to overwrite an earlier capture, so it never deletes anything.

```bash
#!/bin/bash
# Usage, from packages/agency-lang: capture.sh <label>
set -euo pipefail
CMP="${TMPDIR%/}/agency-faster-make"
OUT="$CMP/$1"
mkdir "$OUT"
AGENTS="dist/lib/agents/review dist/lib/agents/policy dist/lib/agents/agency-agent dist/lib/agents/eval dist/lib/agents/optimize"
/usr/bin/time -p node ./dist/scripts/agency.js compile --force stdlib/ $AGENTS > "$OUT/compile.log" 2> "$OUT/compile.time"
/usr/bin/time -p node ./dist/scripts/agency.js doc stdlib -o "$OUT/doc/" > "$OUT/doc.log" 2> "$OUT/doc.time"
rsync -a --include='*/' --include='*.js' --exclude='*' stdlib/ "$OUT/stdlib-js/"
rsync -a --include='*/' --include='*.js' --exclude='*' dist/lib/agents/ "$OUT/agents-js/"
jq 'del(.entries[].compilerStamp)' .agency-build/manifest.json > "$OUT/manifest.json"
# One-file edit: every file is up to date now, so change one and time an ordinary compile.
trap 'git checkout -- stdlib/shell.agency' EXIT
printf '\n' >> stdlib/shell.agency
/usr/bin/time -p node ./dist/scripts/agency.js compile stdlib/ > "$OUT/one-edit.log" 2> "$OUT/one-edit.time"
```

The manifest copy drops `compilerStamp`, because this PR changes compiler code and so changes the stamp. Every other manifest field must match.

The last three lines time the common case: one stdlib file changed, everything else up to date. `stdlib/shell.agency` is imported by several other stdlib files, so a handful of files recompile. The `trap` puts the file back even if the compile fails.

Do not pass `-v`. The verbose flag is part of the manifest's config key.

- [ ] **Step 3: Capture**

```bash
$TMPDIR/agency-faster-make/capture.sh before
cat $TMPDIR/agency-faster-make/before/compile.time $TMPDIR/agency-faster-make/before/doc.time $TMPDIR/agency-faster-make/before/one-edit.time
```

Expected: both commands exit 0. The `real` times should be near 28 s and 27 s. Note them for the PR description.

No commit in this task.

---

### Task 2: `SymbolTable.viewFrom` and `SymbolTable.buildForRun`

**Files:**
- Modify: `lib/symbolTable.ts` (the `SymbolTable` class and `build`, lines 135–294)
- Test: `lib/symbolTable.test.ts`

**Interfaces:**
- Produces:
  - `viewFrom(entry: string): SymbolTable | null`, an instance method. `entry` is an absolute path.
  - `static buildForRun(entrypoints: string[], config: AgencyConfig): SymbolTable | null`
  - A third constructor parameter, `importEdges: Record<string, string[]> = {}`. The existing calls with zero or two arguments keep working.

- [ ] **Step 1: Write the failing tests**

Add to `lib/symbolTable.test.ts`, using the file's existing `withTempFiles` helper:

```ts
function tableSnapshot(table: SymbolTable) {
  return {
    files: table.filePaths().map((p) => [p, table.getFile(p)]),
    effects: table.allEffectDeclarations(),
  };
}

describe("viewFrom", () => {
  it("gives each file the table a build from that file would give", () => {
    const { paths, cleanup } = withTempFiles({
      main: `import { helper } from "@helper@"\nimport { Payload } from "@types@"\n\nexport def run(p: Payload): string {\n  return helper()\n}\n`,
      helper: `effect fx::go { v: string }\n\nexport def helper(): string {\n  raise fx::go("go", { v: "x" })\n  return "h"\n}\n`,
      types: `export type Payload = { p: number }\n`,
      other: `import { helper } from "@helper@"\neffect fx::go { v: number }\nexport type Payload = { q: string }\n\nexport def other(): string {\n  return helper()\n}\n`,
    });
    try {
      // `other` first, so the shared crawl order differs from main's own.
      const shared = SymbolTable.build([paths.other, paths.main]);
      for (const p of [paths.main, paths.helper, paths.types, paths.other]) {
        expect(tableSnapshot(shared.viewFrom(path.resolve(p))!)).toEqual(
          tableSnapshot(SymbolTable.build(p)),
        );
      }
      expect(shared.viewFrom(path.resolve(paths.main))!.filePaths()).not.toContain(
        path.resolve(paths.other),
      );
    } finally {
      cleanup();
    }
  });

  it("returns null for a file the table does not hold", () => {
    const { paths, cleanup } = withTempFiles({ a: `export def a(): number { return 1 }\n`, b: `export def b(): number { return 2 }\n` });
    try {
      expect(SymbolTable.build(paths.a).viewFrom(path.resolve(paths.b))).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("gives the same effect lists when other files change the processing order", () => {
    const { paths, cleanup } = withTempFiles(ORDER_FIXTURE);
    try {
      const shared = SymbolTable.build([paths.Z, paths.M]);
      expect(tableSnapshot(shared.viewFrom(path.resolve(paths.M))!)).toEqual(
        tableSnapshot(SymbolTable.build(paths.M)),
      );
    } finally {
      cleanup();
    }
  });
});

describe("buildForRun", () => {
  it("returns null and logs once when the build throws", () => {
    const { paths, cleanup } = withTempFiles({ a: `export * from "@b@"`, b: `export * from "@a@"` });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(SymbolTable.buildForRun([paths.a], {})).toBeNull();
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
      cleanup();
    }
  });
});
```

Add `vi` to the file's `vitest` import.

`other` declares a same-named type and a conflicting `fx::go` payload. The type lookup and the effect registry described in the Background would see those if a view held too many files. That is what makes the first test fail against a plain shared table.

`ORDER_FIXTURE` is the fixture Task 0 added. Before Task 0's sort, its view test would fail: `f`'s effects come out in a different order in the shared table.

- [ ] **Step 2: Run the tests and confirm they fail**

```bash
pnpm vitest run lib/symbolTable.test.ts > $TMPDIR/agency-faster-make/t1.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t1.log
```

Expected: the four new tests fail with "viewFrom is not a function" and "buildForRun is not a function".

- [ ] **Step 3: Record import edges in `build`**

In `visit`, collect each successfully resolved import path, already passed through `path.resolve`, into a list for the file being visited. Keep statement order, and keep repeats as they occur. `visitImport` is where resolution happens; an import whose resolution throws is not recorded, matching what the crawl visits. Store the lists in `importEdges: Record<string, string[]>`, keyed like `parsed`, and only for files that parsed. Pass it as the new third constructor argument, `private readonly importEdges: Record<string, string[]>`.

- [ ] **Step 4: Write the one ordering function, and use it in `build`**

Add a module-level function in `lib/symbolTable.ts`:

```ts
function crawlOrder(
  entrypoints: string[],
  importEdges: Record<string, string[]>,
  holds: (file: string) => boolean,
): string[]
```

It returns files in the order a crawl from `entrypoints` reaches them. It walks depth-first, from each entry in turn, with one `Record<string, true>` of seen paths shared across the entries. Like `visit`, it marks a path seen before asking `holds` whether the file is there, and it lists a file *before* walking that file's edges. Files for which `holds` is false are left out, and their edges are not walked.

Change `build` so that it assembles `files`, `effectDecls`, and the stored `importEdges` in `crawlOrder(entrypoints, importEdges, (f) => f in parsed)` order, instead of in the insertion order of `parsed`. For any single build, this gives the same order as today: `visit` already crawls depth-first in statement order. The existing `symbolTable.test.ts` tests check that nothing changed.

Re-export merging and `propagateEffects` stay where they are. They run on the full set of parsed files, which does not depend on the order.

- [ ] **Step 5: Implement `viewFrom(entry: string): SymbolTable | null`**

Return `null` when `entry` is not in `this.files`. Otherwise call `crawlOrder([entry], this.importEdges, (f) => f in this.files)`. Build the new table from that list: copy the `files`, `effectDecls`, and `importEdges` entries in the list's order, skipping paths with no entry. The symbol objects themselves are shared, not copied.

- [ ] **Step 6: Implement `static buildForRun(entrypoints: string[], config: AgencyConfig): SymbolTable | null`**

Call `SymbolTable.build(entrypoints, config)`. On a throw, log one line with `console.error`, then return `null`:

```
[symbol table] could not build one table for the whole run; building one per file instead: <message>
```

- [ ] **Step 7: Run the tests and confirm they pass**

```bash
pnpm vitest run lib/symbolTable.test.ts > $TMPDIR/agency-faster-make/t1.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t1.log
```

Expected: all tests in the file pass, the existing ones included.

- [ ] **Step 8: Typecheck, format, commit**

```bash
pnpm run typecheck > $TMPDIR/agency-faster-make/tc1.log 2>&1; echo $?
pnpm exec prettier --write lib/symbolTable.ts lib/symbolTable.test.ts
git add lib/symbolTable.ts lib/symbolTable.test.ts
git commit -F <message file>
```

Expected: typecheck exits 0. Commit message: "SymbolTable: one build can give each file a view equal to its own build".

---

### Task 3: The compiler uses views

**Files:**
- Modify: `lib/compiler/buildSession.ts` (`compileDirectory` around line 371, `compileEntry` around line 459)
- Test: `lib/compiler/buildSession.test.ts`

**Interfaces:**
- Consumes: `viewFrom` and `buildForRun` from Task 2.
- Produces: an internal options type, used only by the private `compileDirectory` and `compileEntry`. The public `CompileOptions` type does not change.

  ```ts
  type CompileEntryOptions = CompileOptions & {
    /** One table built for the whole run. Each file compiles against `viewFrom(file)` of it. */
    runSymbolTable?: SymbolTable;
  };
  ```

  `runSymbolTable` is different from `CompileOptions.symbolTable`. A table passed as `symbolTable` is used as it is; a parent compile passes its table that way to the files it imports. Changing that would change the output of imported files, so it is out of scope.

- [ ] **Step 1: Write the failing tests**

Add to `lib/compiler/buildSession.test.ts`:

```ts
describe("symbol tables are built once per run", () => {
  test("a user file builds one table: the closure's", () => {
    const dir = writeTempDir({ "helper.agency": HELPER, "main.agency": IMPORTS_HELPER });
    const builds = vi.spyOn(SymbolTable, "build");
    createBuildSession().compile({}, { entries: [path.join(dir, "main.agency")], quiet: true });
    expect(builds).toHaveBeenCalledTimes(1);
  });

  test("a stdlib folder builds one table for all of its files", () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-buildsession-out-"));
    const uiDir = path.join(getStdlibDir(), "ui");
    const uiFiles = fs.readdirSync(uiDir).filter((f) => f.endsWith(".agency"));
    const builds = vi.spyOn(SymbolTable, "build");
    // `ts: true` resolves freshness to "always": no manifest reads or writes.
    // `outDir` keeps the output out of the stdlib folder.
    createBuildSession().compile({ outDir }, { entries: [uiDir], quiet: true, ts: true });
    expect(builds).toHaveBeenCalledTimes(1);
    expect((builds.mock.calls[0][0] as string[]).length).toBe(uiFiles.length);
  });

  test("compiling against a run table never writes into it", () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-buildsession-out-"));
    const realBuildForRun = SymbolTable.buildForRun.bind(SymbolTable);
    let frozen = 0;
    vi.spyOn(SymbolTable, "buildForRun").mockImplementation((entries, config) => {
      const table = realBuildForRun(entries, config);
      for (const file of table?.filePaths() ?? []) {
        deepFreeze(table!.getFile(file));
        frozen++;
      }
      return table;
    });
    // ES modules run in strict mode, so a write to a frozen object throws.
    createBuildSession().compile(
      { outDir },
      { entries: [path.join(getStdlibDir(), "ui")], quiet: true, ts: true },
    );
    expect(frozen).toBeGreaterThan(0);
  });
});
```

Import `getStdlibDir` from `../importPaths.js` and `deepFreeze` from `../runtime/utils.js`. The `frozen` count makes sure the test really froze a table; without it, a run that never called `buildForRun` would pass.

- [ ] **Step 2: Run the tests and confirm they fail**

```bash
pnpm vitest run lib/compiler/buildSession.test.ts > $TMPDIR/agency-faster-make/t2.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t2.log
```

Expected: the user-file test fails with 2 calls; the stdlib test fails with one call per file in `stdlib/ui`; the frozen-table test fails because `buildForRun` is never called, so `frozen` is 0. If the frozen-table test fails with a `TypeError` after Step 4, a compile pass writes into a symbol, and that pass must be fixed before views ship.

- [ ] **Step 3: Use a view in `compileEntry`**

Change the table line so it tries these in order:

1. `options?.symbolTable`, which is unchanged. A parent compile passes its table to the files it imports, and that path stays exactly as it is.
2. `options?.runSymbolTable?.viewFrom(absoluteInputFile)`.
3. `this.currentClosure?.symbolTable.viewFrom(absoluteInputFile)`.
4. `SymbolTable.build(absoluteInputFile, config)`.

`viewFrom` returns `null` when the table does not hold the file, so each step falls through to the next.

- [ ] **Step 4: Build one table for a stdlib directory run**

In `compileDirectory`, when `isStdlibDir` is true and `options?.symbolTable` is not set:

1. Resolve the files, and keep the ones `this.tracker.isFresh` says are stale. The Design section explains why.
2. If any are stale, call `SymbolTable.buildForRun(staleFiles, config)`.
3. Pass the result to each `compileEntry` call as `runSymbolTable`. When it is `null`, pass nothing, so each file builds its own table as today.

Non-stdlib directories do not need this, because their closure's table is used by step 3 of the list above.

- [ ] **Step 5: Run the tests and confirm they pass**

```bash
pnpm vitest run lib/compiler/buildSession.test.ts > $TMPDIR/agency-faster-make/t2.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t2.log
```

Expected: all tests in the file pass.

- [ ] **Step 6: Typecheck, format, commit**

```bash
pnpm run typecheck > $TMPDIR/agency-faster-make/tc2.log 2>&1; echo $?
pnpm exec prettier --write lib/compiler/buildSession.ts lib/compiler/buildSession.test.ts
git add lib/compiler/buildSession.ts lib/compiler/buildSession.test.ts
git commit -F <message file>
```

Commit message: "Compile: build the symbol table once per run and give each file a view".

---

### Task 4: `agency doc` builds one table per run

**Files:**
- Modify: `lib/cli/doc.ts` (`DocContext`, `generateDocDirectory` pass 2 around line 239, `symbolTableFor` around line 375)
- Test: `lib/cli/docCache.test.ts`

**Interfaces:**
- Consumes: `viewFrom` and `buildForRun` from Task 2; `captureDepSnapshot` and `DepSnapshot` from `lib/cli/docLedger.ts`, both unchanged.

- [ ] **Step 1: Write the tests**

Add to `lib/cli/docCache.test.ts`, using the file's `tmp`, `writeSource`, and `baseFixture` helpers:

```ts
describe("symbol tables", () => {
  test("a directory run builds one symbol table", () => {
    const inputDir = tmp("agency-doccache-in-");
    writeSource(inputDir, "x.agency", `export def x(): number { return 1 }\n`);
    writeSource(inputDir, "a.agency", `import { x } from "./x.agency"\nexport def a(): number { return x() }\n`);
    writeSource(inputDir, "b.agency", `export def b(): number { return 2 }\n`);
    const builds = vi.spyOn(SymbolTable, "build");
    generateDoc({}, inputDir, tmp("agency-doccache-out-"), []);
    expect(builds).toHaveBeenCalledTimes(1);
  });

  test("a re-export cycle in one page leaves the other pages their Throws", () => {
    const inputDir = tmp("agency-doccache-in-");
    writeSource(inputDir, "x.agency", `effect docs::alpha { value: string }\n\nexport def x(): string {\n  raise docs::alpha("go", { value: "v" })\n  return "x"\n}\n`);
    writeSource(inputDir, "a.agency", `import { x } from "./x.agency"\n\nexport def a(): string { return x() }\n`);
    writeSource(inputDir, "c.agency", `export * from "./d.agency"\n`);
    writeSource(inputDir, "d.agency", `export * from "./c.agency"\n`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const out = tmp("agency-doccache-out-");
    generateDoc({}, inputDir, out, []);
    expect(mdSnapshot(out)["a.md"]).toContain("`docs::alpha`");
  });

  test("rendering against a run table never writes into it", () => {
    const { inputDir } = baseFixture();
    const realBuildForRun = SymbolTable.buildForRun.bind(SymbolTable);
    let frozen = 0;
    vi.spyOn(SymbolTable, "buildForRun").mockImplementation((entries, config) => {
      const table = realBuildForRun(entries, config);
      for (const file of table?.filePaths() ?? []) {
        deepFreeze(table!.getFile(file));
        frozen++;
      }
      return table;
    });
    generateDoc({}, inputDir, tmp("agency-doccache-out-"), []);
    expect(frozen).toBeGreaterThan(0);
  });
});
```

Import `SymbolTable` from `../symbolTable.js`, `deepFreeze` from `../runtime/utils.js`, and `vi` from `vitest`, if the file does not already. Restore mocks after each test, as the other test files do.

The second test passes before this change and must still pass after it. It guards the fallback: if the shared build's error were not caught, page `a` would lose its Throws column.

- [ ] **Step 2: Run the tests and confirm the new ones fail**

```bash
pnpm vitest run lib/cli/docCache.test.ts > $TMPDIR/agency-faster-make/t3.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t3.log
```

Expected: "a directory run builds one symbol table" fails with 3 calls. The frozen-table test fails because `frozen` is 0. The cycle test passes.

- [ ] **Step 3: Change pass 2 of `generateDocDirectory`**

Split today's single render loop into three steps:

1. For every stale page, in traversal order, call `captureDepSnapshot`. Keep the snapshots in a `Record<string, DepSnapshot>` keyed by file path. They must all be taken before step 2, because `SymbolTable.build` is what reads the dependencies. See the Background section on guards. Only the snapshot moves. `resolveOwnedOutputPath`, with its folder creation and symlink refusal, stays in the render loop where it is today.
2. Call `SymbolTable.buildForRun(staleFilePaths, config)` once, if there is at least one stale page. Put this comment on the line above the call, so a later edit does not move the build above the snapshots:

   ```ts
   // Every page's captureDepSnapshot must run above this line. The build
   // reads the dependencies, and the snapshot has to describe what it read.
   ```
3. Render each page exactly as today, with two changes. It uses its snapshot from step 1. Its `DocContext` gets `symbolTable: runTable?.viewFrom(info.filePath) ?? undefined`. When that is `undefined`, `symbolTableFor` builds a table for the page as it does now.

Fresh pages keep their current handling, in the same position in the loop order.

- [ ] **Step 4: Update the comments**

Rewrite the three comments that say each page has its own table, so they describe the shared build and the per-page view: the `symbolTable` field of `DocContext`, the comment above `symbolTableFor`, and the third bullet in the comment above `generateDocDirectory`. Also check `docs/dev/cli/doc-cache.md` for any sentence that says each page builds its own table, and update it.

- [ ] **Step 5: Run the tests and confirm they pass**

```bash
pnpm vitest run lib/cli/docCache.test.ts lib/cli/doc.test.ts > $TMPDIR/agency-faster-make/t3.log 2>&1; tail -30 $TMPDIR/agency-faster-make/t3.log
```

Expected: all tests in both files pass. That includes the existing "cold parity" tests, which compare cached runs with uncached ones.

- [ ] **Step 6: Typecheck, format, commit**

```bash
pnpm run typecheck > $TMPDIR/agency-faster-make/tc3.log 2>&1; echo $?
pnpm exec prettier --write lib/cli/doc.ts lib/cli/docCache.test.ts
git add lib/cli/doc.ts lib/cli/docCache.test.ts docs/dev/cli/doc-cache.md
git commit -F <message file>
```

Commit message: "agency doc: build the symbol table once per run and give each page a view".

---

### Task 5: Prove the output is unchanged, measure, and document

**Files:**
- Modify: `docs/dev/compiler/effect-propagation.md`

- [ ] **Step 1: Rebuild and capture "after"**

```bash
make build && node ./scripts/stage-agents.mjs lib/agents dist/lib/agents
$TMPDIR/agency-faster-make/capture.sh after
cat $TMPDIR/agency-faster-make/after/compile.time $TMPDIR/agency-faster-make/after/doc.time $TMPDIR/agency-faster-make/after/one-edit.time
```

Expected: both commands exit 0. The profiles estimate about 20 s for the compile (down from 28.6 s) and about 19 s for `doc` (down from 26.8 s). That would put `make` near 30 s after a compiler change, down from about 39 s, and near 25 s after an ordinary edit. These are estimates, not thresholds; report what you measure.

- [ ] **Step 2: Compare**

```bash
cd $TMPDIR/agency-faster-make
diff -r before/stdlib-js after/stdlib-js
diff -r before/agents-js after/agents-js
diff -r before/doc after/doc
diff before/manifest.json after/manifest.json
```

Expected: no output from any of the four. If only the doc ledger file differs, open it and check which fields differ. The `deps`, hashes, and `cacheable` fields must match. Anything else that differs must be explained in the PR description before going on.

Any difference in compiled `.js` or a rendered page is a bug in this PR; stop and find it. Treat it as a safety bug. The compiled output and the Throws column carry each function's effects, and a view that loses an effect makes a function look safer than it is.

- [ ] **Step 3: Write the dev doc section**

Add a section named "One build, many views" to `docs/dev/compiler/effect-propagation.md`, after "The pass". Cover these points in plain sentences:

1. The compiler and `agency doc` build one table per run, with `SymbolTable.buildForRun`, and give each file `viewFrom(file)`.
2. A view holds the files a crawl from that file reaches, in crawl order. Give the four-file example from this plan's Background. Say that `build` and `viewFrom` both get their order from `crawlOrder`, and that a change to the crawl order belongs there.
3. Why the propagated effects are the same in a view and in a per-file build. The *set* matches because effects move from callee to caller, and a file's callees are in its own crawl. The *list* matches because `writeBack` sorts it. Without the sort, the order would depend on which other files are in the table; give the `ORDER_FIXTURE` shape as the example.
4. Why a view is needed at all: the type lookup and the effect declarations both read every file in the table.
5. What happens when the run-wide build throws, for example on a re-export cycle.
6. That every file in a run shares the same symbol objects, so no pass may write into a symbol. Name the frozen-table tests that check this.

No index line is needed in `CLAUDE.md`, because no new file is added.

- [ ] **Step 4: Run the structural linter and commit**

```bash
pnpm run lint:structure > $TMPDIR/agency-faster-make/lint.log 2>&1; echo $?
git add docs/dev/compiler/effect-propagation.md
git commit -F <message file>
```

Expected: the linter exits 0. Commit message: "Dev doc: one symbol table build per run, one view per file".

- [ ] **Step 5: Push and open the PR**

Write the PR description in a file. Include the before and after times from Task 1 and Step 1, for `--force`, `doc`, and the one-file edit. State that the four diffs in Step 2 were empty. Say that Task 0 reorders some Throws columns and capability lists once, and why. Open the PR with `gh pr create --body-file <file>`, then stop. The owner merges.

---

## Follow-up, not in this PR: the fingerprint walk copies every tree it reads

After compiling a stdlib file, the compiler records the file's dependencies in the build manifest. `agency doc` records each page's dependencies in its ledger, once before rendering and once after. Both use `dependencyFingerprint` in `lib/compiler/depFingerprint.ts`. It walks the file's imports breadth-first and reads each file through `parseAgencyFileCached`.

`parseAgencyFileCached` returns a full copy (`structuredClone`) of the cached tree on every call. The copy is deliberate: later compile passes change the tree in place, so each caller needs its own copy. The fingerprint walk only reads the tree, but it pays for the copy anyway. Copying costs 1.7 s of the compile step's 2.2 s of fingerprinting, and 3.7 s of `doc`'s 7.6 s.

One fix is a second way to read the cache, `readCachedProgram`, which hands the cache's only copy to a callback that promises not to change it. After this PR, the change would save about 1.7 s of `make`: the compile step is then the slower of the two parallel steps, and only its share counts.

It is a separate PR because of what it relaxes. Today, every caller of the parse cache gets its own copy. A future caller of `readCachedProgram` that changed the tree would corrupt every later parse of that file in the same process, including in the language server. Weigh that against 1.7 s before picking it up.
