# Checkpoint code fingerprints

A checkpoint resumes by replaying into generated code whose statements are
numbered: the saved `step` counters index into the compiled module's statement
sequence (see `docs/dev/runtime/interrupts.md`). If the code changed between
pause and resume, those counters point at different statements and the resume
silently executes the wrong thing. Code fingerprints turn that into a refusal:
resuming throws `CheckpointCodeChangedError` when the source of a module the
checkpoint is paused inside has changed, and the serve adapter maps that to
HTTP 409.

Only modules with a live frame on the saved stack are checked (frames inside
`fork`/`parallel`/`race` branch stacks included). A call made after resume
starts at step 0 and tolerates any code change, so modules the paused run
merely imports can be edited freely.

## How it works

- Each compiled module registers its identity as its file's last statement:
  `__registerModuleFingerprint("<moduleId>", sha256(generated code))`.
  The hash covers the module's printed output up to that line — the thing
  resume actually replays into — so a change from ANY source (the module's
  code, a splice generator, a template, the compiler itself) changes it. The
  emitted bytes carry no timestamp, so identical input emits identical bytes
  and incremental emit stays byte-identical. The registry holds the hash
  and nothing else; it reads no file, so it is the same on every platform.
  A checkpoint written by an older build may carry a `compiledAt` beside
  the hash, which the schema accepts and nothing reads.
- `lib/runtime/moduleFingerprintRegistry.ts` holds those entries per process.
  Like handlers, the registry is derived from loaded code and never
  serialized; it is rebuilt whenever code loads, including in a resumed
  subprocess.
- `claimFrameForScope` stamps `moduleId` on the frame next to `scopeName`. A
  frame from a checkpoint written before `moduleId` existed is backfilled on
  its matching re-claim; a re-claim from a different module throws the same
  way a scope-name mismatch does.
- `Checkpoint.fromStateStack` walks the serialized stack
  (`collectModuleFingerprints`, `lib/runtime/referencedModules.ts`) and stores
  the referenced modules' entries in the checkpoint's `moduleFingerprints`
  field.
- `respondToInterrupts` calls `assertCodeUnchanged` before `restoreState`, so
  an out-of-date checkpoint is never partially executed. The error message
  carries the first characters of both fingerprints — the code the
  checkpoint ran and the code loaded now — enough to tell them apart and
  to match against a build. Rewind and the debugger restore directly and
  skip the check:
  they are in-process, so the code cannot have changed under them.

A frame participates only when it has a non-empty `moduleId` with a
registered entry. Runtime builtins that claim frames (`runPrompt`,
`withResumableScope` without a module) pass an empty id and are skipped.

## Module identity

A module's id is the file's path from its module root, written with `/`.
`moduleIdFor` in `lib/config/moduleId.ts` computes it, and every place
that needs an id calls that function: `buildSession.ts` for the id in the
compiled file, `displayModuleId` for the registry keys, and
`lib/serve/metadata.ts` for the id that serve discovery matches on.

The module root is the nearest folder at or above the file that has an
`agency.json`, an `agency.local.json`, or a `package.json`. If no folder
above the file has one, the root is the file's own folder:

| File | Root file | Id |
|---|---|---|
| `~/app/src/main.agency` | `~/app/agency.json` | `src/main.agency` |
| `~/app/lib/util.agency` | `~/app/package.json` | `lib/util.agency` |
| `packages/kokoro/index.agency` | `packages/kokoro/package.json` | `index.agency` |
| `~/loose/lib/b.agency` | none | `b.agency` |

So the id does not depend on the folder the compiler runs in. A checkpoint
resumes from any folder, and a package built from any folder publishes the
same ids.

**The nearest root file wins, whatever its kind.** The other order, where
an `agency.json` beats a `package.json` below it, was set aside. With it, a
package's ids depend on what sits above the package. This repo keeps
worktrees under `packages/agency-lang`, which has an `agency.json`, so a
package built in such a worktree would publish ids like
`worktrees/task/packages/kokoro/index.agency`. With nearest-wins, a
package's ids depend only on the package.

**Two modules can get the same id**, because each id is a path from its own
root: two packages with an `index.agency` each, or two loose files with the
same name. The runtime keys a module's setup, globals, and fingerprint by
id, so one would replace the other. `buildCompiledClosure` refuses the pair
(`lib/compiler/duplicateModuleIds.ts`). It compares only files that one
module reaches, since a compile of a whole directory holds many programs.
It does not see `pkg::` or `std::` modules, which are compiled ahead of
time.

**Known gap: a package's entry shares an id with other files.** Every
published package's entry is `index.agency` at its root, so its id is
`index.agency`. So is the id of a user's own `<root>/index.agency`, and of
every other package's entry. Each compiled module registers three things
under its id, whether or not it has globals: its globals setup, its
callbacks setup, and its code fingerprint. Each registry keeps the last
write.

The fingerprint is the one that matters. Take a user program whose
`index.agency` imports a package. Imports load first, so the user's module
registers last, and the slot for `index.agency` holds the user's hash. A
checkpoint paused inside the package's code records that hash. On resume
it is compared with the user's hash again and matches, so an edit to the
package goes undetected. That is the wrong-step resume this check exists
to prevent.

The same ids give every package's interrupts the origin `./index.agency`,
which is also the origin of a user's root `index.agency`. The
`node_modules/` branch of `moduleIdToOrigin` cannot match an id from this
rule, so there is no `pkg::` origin. A policy rule written for the user's
own file also matches every package.

Both were already true for a package built from its own folder. The fix
is to prefix a package's ids with its name from `package.json`. That
changes every package's published files, so it is a separate change.

**The sandboxed compile writes its own root.** `compileValidatedClosure`
copies a closure into a temp folder, which has no root file above it. It
writes an empty `agency.json` at the top of the copy, so the copies get
ids such as `tools/util.agency` and not bare file names.

**So does the configured agent.** `agency agent --config` copies the
bundled agent to a temp folder and compiles it there
(`lib/cli/stageConfiguredAgent.ts`). The agent has `lib/policy.agency` and
`lib/slashCommands/policy.agency`, so without a root file in the copy the
duplicate check refuses it. The toolbox is the third such tree:
`saveTool` in `stdlib/toolbox.agency` writes the file at the top of the
toolbox, so two tools imported into one program have separate ids. Any
new code that copies a tree of Agency
files to a folder with no root file above it and compiles there needs the
same file.

**Turning an id back into a path** needs the program's root, so the
debugger passes a file of the program to `sourcePathForModuleId`. A module
under another root, such as a stdlib file, is found through the older
candidates in `sourcePathFor` and `UIState.resolveModulePath`.

An id is one of the inputs to compiled output, so the build manifest
records it. See `moduleIdsHash` in `docs/dev/compiler/incremental-builds.md`.

`compileSource` programs keep their per-compile random identity and register
no fingerprint, so their checkpoints are not covered (there is no stable key
an equal recompile could match).

## Limitations

- The field is caller-editable JSON, so by itself this catches honest drift,
  not an attacker. Paired with the checkpoint integrity checksum
  (`docs/dev/runtime/checkpoint-integrity.md`), stripping it becomes
  detectable.
- A comment edit in a referenced module refuses (comments reach the generated
  `__sourceMap`). Granularity is per module; the field is keyed by moduleId,
  so a finer-grained scheme can extend the keys later.
- Adding or removing an `agency.json` or `package.json` above a module
  changes its moduleId, and a checkpoint saved before the change refuses.
- Moving a module's output relative to its source refuses too, such as
  switching between a build beside the source and an `outDir` build. The
  generated code's `__sourceFile` line holds the path from the output to
  the source, and the hash covers the generated code.
- A redeploy invalidates outstanding paused runs in changed modules, with no
  override — and since interrupts are usually raised inside stdlib defs, an
  agency-lang upgrade that touches those files does too.
