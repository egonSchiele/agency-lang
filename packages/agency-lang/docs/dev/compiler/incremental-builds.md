# Incremental builds

The compiler skips recompiling `.agency` files whose inputs have not
changed. The record of those inputs is the **build manifest**:
`.agency-build/manifest.json` at the project root (the nearest directory
with an `agency.json` or an `agency.local.json`; without one, each
compiled file's own directory —
so an agency.json-less multi-directory project grows one `.agency-build/`
per directory). The manifest is gitignored, wiped by `make clean`, and
written atomically (temp file + rename), so concurrent compiles get
last-writer-wins and never a torn file.

## The entry schema

Each compiled module gets one entry. Every field is an input that shapes
the compiled output; a mismatch on any field forces a recompile, so a bug
in a field can only cause an unnecessary rebuild, never a stale skip.

| Field | Why it exists |
|---|---|
| `sourceHash` | The module's own bytes. Also the soundness anchor: imports are part of the source, so an unchanged `sourceHash` implies the recorded `deps` list is still the module's true deps. |
| `deps` + `depsHash` | Transitive agency imports (paths + one hash over their contents, built by `computeDepsHash` — the single shared construction). Freshness also requires every recorded dep to have a manifest entry whose OUTPUT exists: a skip never recurses into deps, so a deleted dep `.js` would otherwise ship a broken import. |
| `stdlibHash` | Two flavors, selected per entry by `stdlibHashFor` (schema v2). NON-stdlib entries store one hash over all stdlib source CONTENTS: the closure walker excludes `std::` imports, so `depsHash` cannot see stdlib edits — yet stdlib content genuinely shapes their output (`resolveReExports` bakes resolved stdlib paths in), so any stdlib edit rebuilds their world. STDLIB-RESIDENT entries store a names-only hash (`computeStdlibNamesHash`, the sorted file list with no contents): their `deps` DO carry real `std::`-resolved per-file edges, so editing one stdlib file rebuilds only its importers, while adding/removing/renaming a stdlib file still rebuilds all of stdlib (path resolution could shift). This is what makes `agency compile stdlib/` incremental for the everyday one-file edit. |
| `hasPkgImports` | Modules whose import subtree touches `pkg::` are NEVER skipped: package content shapes emitted imports and is invisible to the manifest. Detection shares the closure walker's edge extraction (`programHasPkgImport`), covering plain imports, node imports, and re-exports; the fingerprint walk (below) reports it subtree-wide. |
| `cacheable` | `false` when dependency discovery could not fully establish the module's subtree — recorded (so `outputFor` keeps working) but never fresh. Set by the fingerprint walk for: a splice anywhere in the subtree (splices expand at compile time and may legally emit top-level imports, so raw-parse edges are not the true edges there), or an unparseable/missing reachable file (its own imports are unknowable). |
| `compilerStamp` | Content hash of the compiled modules the compile pipeline imports: `computeCompilerStamp` follows relative imports from `dist/lib/compiler/buildSession.js` and hashes every module it reaches except those under `runtime/` (generated text does not depend on runtime internals; runtime modules are still walked, so what they import is hashed). Code the pipeline does not import, such as the logs viewer, the TUI, or the LSP, cannot change compiled output, so editing it rebuilds nothing. Before this, the stamp hashed all of `dist/lib`, and a one-line logs-viewer edit cost about 20 seconds of recompiling and doc regeneration. The compiled agents under `dist/lib/agents` are never imported; they are the agency compiler's own output, and hashing them would make every build invalidate the next. A string in compiled code that looks like an import can only add a file to the hash. If the entry file is missing (renamed or moved), a walk would reach nothing and the stamp would never change, so `computeCompilerStamp` hashes every module except `runtime/` and `agents/` instead: slow, never stale. `compilerStampEntries.test.ts` fails when an entry's source file is renamed, so that fallback is never the normal path in `dist`. Under vitest the entry is always missing and both writer and checker take the fallback. Content, not mtimes: `tsc-alias` rewrites the whole outDir every build. |
| `configKey` | Compiled output bakes config in. Canonical because configs pass through zod (schema shape order). |
| `moduleIdsHash` | A hash of the module's own id and each dep's id, in `deps` order. Compiled output holds the module's id, and it holds a dep's id in the call that waits for that dep's setup. An id is the file's path from the nearest folder with an `agency.json`, `agency.local.json`, or `package.json` (`lib/config/moduleId.ts`), so adding or removing one of those files changes the output while every other field stays the same. `deps` is transitive, and must stay so: a module can wait on a module it does not import directly. The freshness check shares one folder-to-root cache per tracker, so each folder is looked up once per compile. |
| `outputPath` | Where the `.js` landed; a missing output is stale. |

## The dependency fingerprint (stdlib-resident modules)

Stdlib modules compile closure-free by design (the init-plan analysis
deliberately never roots at a stdlib file), so their deps cannot come from
the session closure. They come from `dependencyFingerprint`
(`lib/compiler/depFingerprint.ts`): a breadth-first walk over
`parseAgencyFileCached` + `agencyImportTargets(…, { resolveStdlib: true })`
that returns `{ deps, hasPkgImports, cacheable }`. It is a shared contract:
the `agency doc` cache consumes it too (`lib/cli/docLedger.ts`, see
[`docs/dev/cli/doc-cache.md`](../cli/doc-cache.md)). It makes no freshness
decisions; the tracker interprets the data.

Completeness is data, not an exception. A missing direct target stays in
`deps` (a missing file hashes to null at check time, so the entry stays
stale while the file is absent) but marks the fingerprint
`cacheable: false`, as do unparseable reachable files and splices anywhere
in the subtree. The walk never throws for *discovery* reasons — it runs on
the record path, after the module already compiled and emitted, and must
not turn that success into a failure. "Discovery reasons" is an enumerated
errno list (`ENOENT`, `EACCES`, `EPERM`, `EIO`, `EBUSY`, `EMFILE`,
`ENFILE`, `EISDIR`, `ENOTDIR`, `ELOOP`, `ESTALE` — the stat-then-read race
classes), never "has a `code` property": programming errors like
`ERR_INVALID_ARG_TYPE` carry string codes too and must surface, or a real
bug would silently pin modules stale forever. Resolver throws are a vacuous
class in this walk — `pkg::` (the only throwing resolution path) is
filtered before resolution; if a throwing resolver path ever appears for
`std::`/relative targets, extend the classifier.

The residual soundness assumption, mirrored from the user-module side: a
stdlib module's output does not depend on the *contents* of a stdlib file
it does not transitively import (structural changes are separately covered
by the names hash).

**The single-file guarantee boundary:** `agency compile stdlib/math.agency`
records an entry, but `compileEntry` does not recurse into `std::` imports,
so the deps only have manifest entries (and outputs) after a directory
compile created them. Until then the dep-entry freshness clause keeps the
file stale — safe over-rebuilding; do not weaken that clause to "fix" it.
Precise per-file freshness is guaranteed after a complete
`agency compile stdlib/`.

**Schema migration:** the `cacheable` field and the two-hash-flavor rule
bumped the manifest to version 2. Old manifests are discarded on load —
one full rebuild after upgrading, never a misread. The `moduleIdsHash`
field bumped it to version 3.

## Freshness modes and the tracker

Policy is interpreted in exactly one place: `createManifestTracker`
(`lib/compiler/manifestTracker.ts`). Session call sites are unconditional —
if you find yourself comparing `freshness === "..."` elsewhere, extend the
tracker instead.

- `incremental` (default for all disk compiles): consult and record.
- `always` (internal only): the shared no-op tracker — no reads, no
  writes, no manifest file. `resolveFreshness` in `buildSession.ts` forces
  it in four cases: `allowTestImports` (the test runner, and `configKey`
  cannot see that flag), `--ts` mode (a different artifact), a
  caller-supplied `importStrategy` (RunStrategy on the run and coverage
  paths rewrites emitted import specifiers and transpiles sibling `.ts`
  deps, none of which the key can see), and an explicit `outputFile` (a
  fresh entry only knows the RECORDED output path, so a skip could return
  the requested path without ever writing it).
- `force` (`agency compile --force`): reads disabled, writes on —
  recompile everything and rewrite the manifest.

## Skip granularity

A fully-clean entry set takes the fast path in `BuildSession.compile`:
no closure walk, no parsing at all. A closure with any dirty member pays
closure-level parse + analysis, and its clean members skip typecheck,
codegen, and emit (their per-module check sits before the closure build in
`compileEntry`). Skipped modules also skip their typecheck warnings —
`make clean` or `--force` restores full output.

## What never touches the manifest

`std::agency` (all its compile/run functions are in-memory `compileSource`
calls — sandboxed agent code can neither read nor poison the manifest),
the test runner's precompile, and the run, coverage, and splice generator
paths (via the `importStrategy` rule above). The LSP reaches `BuildSession`
only through a splice generator.

## When a compile fails

```ts
const compiled = createBuildSession().compile(config, { entries: ["a.agency"] });
// { ok: false, errors: ["/project/a.agency:2:10 - error AG4014: ..."] }
```

`BuildSession.compile` returns a failure and never exits. It catches every
exception, because the compiler raises a plain `Error` for many mistakes in
a program, such as a `goto` to a node that does not exist. The text of a
`TypeError`, `RangeError`, or `ReferenceError` includes the stack, since that
may be a compiler bug.

A command that compiles before its real work starts calls `compile` from
`lib/compiler/defaultSession.ts`, which prints the errors and exits 1. A
caller with more to do after a failure, such as the test runner or watch
mode, uses the session.

A failed compile saves the manifest entries of the files that did compile.
The session then drops its import graph, because the next compile may follow
an edit.

`compileGroups`, which the test runner uses, returns the errors of each
failed file and compiles the rest. When a group's shared import graph cannot
be built, it splits the group into halves until it finds the broken files.
When two groups with different configs share a module, the files that import
that module fail.

## Recovery

`agency compile --force` rebuilds everything and rewrites the manifest.
`make clean` deletes the manifest with all outputs; a from-scratch build
is byte-identical to an incremental build that found nothing to skip
(verified by the cold-vs-warm hash gate in the Stage A PR 2 verification).
