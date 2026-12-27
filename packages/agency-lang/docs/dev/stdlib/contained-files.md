# Contained files: one module for every file operation

Suppose an agent asks to read files in `~/project` and you approve. Inside `~/project` there is a symlink named `secrets` that points at `~/.ssh`. If a read of `~/project/secrets/id_rsa` follows the link, it reads your SSH key under an approval that named `~/project`. The same hole exists for a linked directory, and for every operation that lists, probes, creates, copies, moves, or deletes.

`host.files` closes it in one place. Every file operation the standard library performs on a path an Agency program chose goes through the file part of the run's host (see `docs/dev/runtime/host.md`), and a lint rule keeps it that way. Containment is not something a call site opts into. On Node the file part is `lib/host/node/nodeFiles.ts`, the synchronous module this doc describes, wrapped in promises by `lib/host/node/nodeFilesPart.ts`. A few files with no run to take a host from, such as the compiler and the local-model code, call the synchronous module directly and say so in a comment at the import.

## The property

Under an approval that names directory D, no byte is read from or written to any path outside D, and the interrupt payload spells D the way the operation resolves it.

## Two rules

**The caller's own spelling resolves once.** `/tmp` on macOS is a symlink to `/private/tmp`. Some users spell every path through a linked home directory. `root(dir)` realpaths the approved directory once, following those links, and the interrupt payload carries the real spelling. A policy that matches on `dir` sees the same string the operation uses.

**Anything below the root is refused.** A symlink at any component strictly below the root is refused, whatever it points at. The approver named a directory. They did not name where a link inside it leads. `ls`, `glob`, and `grep` leave linked entries out. `exists` and `stat` report them as missing. Every other operation fails.

**Agency's signing keys are refused too.** `resolveUnder` refuses `<agency home>/keys` and everything in it, for reading and for writing, whatever the approval named, and before the folder exists as well as after. `move` and `remove` also refuse a folder that holds it. A program that had the key could sign a program that `compile` never made (`docs/dev/runtime/checkpoint-integrity.md`, "Compiled programs").

## How strong the guarantee is

Reads, writes, and `copy` move bytes only through a descriptor that is validated after it is open: it must be a regular file, its real path must sit inside the root, and its identity must match what is on disk. A directory swapped to a link while the operation runs cannot redirect them.

`list`, `stat`, `mkdir`, `remove`, and `move` act on a pathname that was checked a moment earlier. Node has no `openat`, so a swap between the check and the action is not closed in this module. A `remove` can be aimed at a directory that was swapped for a link after its check. Process containment, roadmap items C5, C6, and H in `docs/dev/security/roadmap.md`, is the answer for that window. The same applies to paths handed to another program, such as the output file of `say` or `screencapture`.

## Before the interrupt and after it

A wrapper resolves the caller's spelling with `root()` before it raises, and puts the real path in the payload. That is the directory the approver sees. After approval the primitive must use exactly that directory, so it calls `fixedRoot()` on the string it was handed. `fixedRoot` follows nothing: every existing component must be a real directory, and a symlink anywhere in the spelling is refused. Without it, a directory renamed and replaced by a link while the prompt was pending would be resolved again after approval, and the link's target would become the root.

```ts
// in the wrapper, before the interrupt
const real = await _realDir(dir);                  // host.files.realDir(dir)
// ... interrupt std::ls(..., { dir: real })
// in the primitive, after approval
const approved = await host.files.fixedRoot(real); // refuses if real now contains a link
```

### A write creates the folders it needs

`write` and `writeBinary` create every missing folder on the way to the file. A model writes `src/new/module.py` without first making `src/new`, and before this a write that failed for that reason failed inside `write`'s destructive region, where one failure makes the tool loop remove the tool (`docs/dev/agents/tool-loop-guards.md`).

The folders are covered by the write's own approval. The payload names `dir` and `filename`, so the approver sees the whole path that will exist afterwards, and no separate `std::mkdir` is raised. Five rules keep that honest:

1. **Nothing is created before the approval.** `locateFile` takes a third argument, `mayBeMissing`. With it, a parent folder that does not exist is accepted and spelled under its nearest real ancestor, which is the spelling the payload shows. Only `write` and `writeBinary` pass it. `read` and `edit` still refuse a missing folder before any interrupt, because there is nothing there to read or edit.
2. **The folders are made in the same step as the write.** `writeText` and `writeBytes` take a `makeFolders` option. With it, the host checks the root again with `fixedRoot`, creates the folders, and writes, with no wait between the three. The root was fixed in an earlier step, with an `await` after it. A call that ran in that gap could put a link at the root, or at an ancestor of it that did not exist yet, and a `mkdir` in a later step would follow the link out of the approved directory. `nodeFiles.test.ts` plants both links and checks nothing is created through them.
3. **Only the public wrappers ask for it.** `_write` takes `makeFolders` and defaults to false. `write` and `writeBinary` pass true. safeBash runs `echo hi > out/f.txt` as a call to `_write` with no shell, and leaves the default, so a redirect into a missing folder fails as it does in bash and an `&&` after it does not run.
4. **A file where a folder would go is refused before the approval.** With `item` a file, a write to `item/sub/f.txt` fails in `locateFile` with a message that names the file. Both hosts refuse it again when they make the folders, so the in-memory host cannot turn a file into a folder where the Node host would fail. The check walks down from the root and stops at a link, which `resolveUnder` then refuses. It never looks through the link, so the refusal cannot say whether something outside the root is a file.
5. **A path that names a folder is refused.** `"."` and `"sub/.."` resolve to a folder. Making folders down to it and then writing would put a file where the folder goes, so both hosts refuse it in `locateFile` and again in the write.

`openForWrite` and `openForAppend` take `OpenOptions`, which has no `makeFolders`. Neither host creates a folder when it opens a file.

`tests/agency/write-creates-folders.agency` checks these from Agency: a write into a missing folder succeeds, a rejected one leaves the folder uncreated, a file in the path is refused with no interrupt raised, and a redirected `echo` into a missing folder still fails.

`wholePath` and `fixedPath` are the same pair for whole paths. `stat` and `exists` raise no interrupt, so they resolve the caller's spelling with `root()`. `applyPatch` parses the patch before the interrupt and puts the real path of every touched file in the payload as `files`; after approval each entry goes through `fixedPath`.

## Two shapes of operation

A **dir plus relative target** operation has the approved directory as its root. `ls`, `glob`, `grep`, `exists`, `stat`, the sandbox functions in `std::agency`, and the scan reads in `std::skills` and `std::toolbox` are this shape. The primitive takes the root first and the relative target second:

```ts
await host.files.readText(await host.files.root("/home/me/project"), "notes/today.md");
```

A **whole path** operation names the whole path in its interrupt. `read`, `write`, `edit` and their binary twins are this shape too: they take one `file`, and `locateFile` splits it into the real parent and the last part for the payload's `dir` and `filename`. `mkdir(dir)`, `remove(target)`, `copy(src, dest)`, `move(src, dest)`, an output file for `say`, `record`, or `screenshot`, and a policy file write are this shape. `wholePath(p)` splits the path into a real parent and one final name that is never followed:

```ts
const located = await host.files.wholePath("/home/me/project/build");
// located.root is "/home/me/project" realpathed, located.target is "build"
await host.files.remove(located.root, located.target);
```

If `build` were a symlink, `remove` would refuse it rather than follow it or delete the link.

A **standalone probe** such as `exists("/home/me/project/build")`, with no `dir`, follows the caller's spelling completely. A probe of a path the caller spelled out is a probe of the root itself.

## The API

These are the functions of `host.files`, each a promise. The synchronous module has the same functions under the same names, except where noted.

- `root(dir): Root` realpaths a caller's spelling once, before the interrupt. A dangling link or a loop in the spelling throws. A directory that does not exist yet keeps a lexical tail under its nearest real ancestor.
- `fixedRoot(real): Root` takes the spelling an approver saw, after the interrupt, and refuses a symlink anywhere in it.
- `resolvePath(root, target): string` (`resolveUnder` in the synchronous module) joins a relative target and refuses an absolute path, a `~` path, an upward escape, and any symlink below the root. `""` and `"."` mean the root. It is also how a caller gets the path a root stands for, to hand to another program: nothing outside `lib/host` reads a `Root` directly.
- `wholePath(p): Located` splits a whole path into `{ root, target }` before the interrupt. `fixedPath(p)` does the same after it.
- `realDir(dir)` and `realPath(p)` (`_realDir` and `_realTarget` in the synchronous module) give the Agency wrappers the real spelling for an interrupt payload.
- `locateFile(path, operation, mayBeMissing)` is what `prepareFile` calls for `read`, `write`, `edit` and their binary twins: one path to its real parent folder and last part, resolved in one piece because it runs between a wrapper's call and its interrupt. A missing parent folder throws unless the caller passes `mayBeMissing`. `locate(dir, filename, operation, dirMayBeMissing)` is the older dir-plus-name form. Only the workflow's module reads and `spawn` use it now, through `prepareContainedPath`; the file tools do not.
- `readText`, `readBytes` open the file without following a final link, require a regular file, realpath after the open and require it inside the root, and require the descriptor's `(dev, ino)` to match what is on disk. `readChunks` (`readStream` in the synchronous module) does the same validation and returns the file in pieces, for a file too large to buffer, such as a downloaded model being hashed.
- `writeText`, `writeBytes` take a `mode` of `overwrite`, `append`, or `create-only`, an optional `fileMode`, and validate the descriptor the same way before any byte is written. Overwrite writes a sibling temporary file and renames it over the target, so a failed write leaves the old file whole. The file's mode bits are kept. The inode changes on every overwrite. Create-only writes the sibling the same way and hard-links it to the target name, which fails if anything is already there, so a new file appears complete or not at all.
- `updateText(root, target, change)` reads a file, calls `change` with its text (`null` when the file does not exist), and writes what `change` returns, with no other call on that file in between. `edit` and `applyPatch` use it. `withLock(root, target, work)` holds a lock on one path for the length of `work`; the lock belongs to the host, so it covers every run that shares it.
- `openForWrite` opens a file for writes at any offset and returns a handle with `writeAt`, `truncate`, and `close`. It is for the MLX downloader, whose chunks land out of order. The open is the same as append: no following of a final link, a real parent for a new file, and the descriptor validated before it is handed back.
- `list(root, target)` returns one level with symlinked entries left out.
- `stat(root, target)` returns `null` for a missing entry and for a symlink below the root, and otherwise `{ kind, size, modifiedMs }`.
- `privateDir(root, target)` makes a folder with mode 0700, or checks an existing one: a real folder (by `lstat`, so a link fails), owned by this user, with no access for anyone else. It throws on a failed check and never changes an existing folder's mode. It is for a folder in a shared place such as `/tmp`, where another user could create it first; the saved-output copies (`spill.md`) are its user.
- `mkdir`, `remove`, `move` never dereference. `copy` reads and writes every file through validated descriptors and refuses a source tree that contains a link anywhere.

The `allowedPaths` parameter on public functions such as `gitAdd`, `say`, `mkdir`, and `statelog.evalRecord` is a different thing. It is a guardrail the program's author sets on itself, implemented by `assertContained`, and it still works the same way. Only the underscore primitives lost it, because for them it doubled as the containment switch.

## The lint fence

`eslint.config.js` forbids importing `fs` or `fs/promises` anywhere under `lib/stdlib`, except in files listed in `FS_IMPORTERS` with a one-line reason each. A new module that reaches for `fs` fails `pnpm run lint:structure` until it either goes through `host.files` or is added to the list with a reason. A second rule refuses `.real` on a `Root` outside `lib/host`, so a caller cannot join a path itself and skip the checks.

The rule for a new module is one question: where did this path come from?

1. The agent or user chose it. Call `host.files` with the approved directory as root.
2. It is a fixed file Agency owns, such as settings under the agent home. Call `host.files` with the agent home as root.
3. Neither. Import `fs`, add the file to `FS_IMPORTERS`, and say why.

Where the host comes from: a function handed the run reads `run.ctx.host`; a function Agency calls as a plain helper reads `currentHost()` on its first line, before any `await`; a helper below those takes the host as an argument. `scripts/lint-run-reads.mjs` reports a `currentHost()` that could run after an `await`.

The files on the allow-list today, and why:

- `gitignore.ts` reads `.gitignore` files from a walk root up to the filesystem root. Those ancestors sit above the approved directory. The text becomes ignore rules and is never returned to the caller.
- `shell.ts` probes `PATH` entries for `which` and checks the working directory for `exec`. No approval names either.
- `utils.ts` reads `/proc/version` once to tell WSL from Linux.

Files that keep Agency's own state, such as the REPL history, saved agent sessions, OAuth tokens, and the model download manifest, also go through the host. They pass the directory they were given to `root`, because no interrupt is involved and the path is the program's own spelling. A user who points one of these directories at a symlink gets it followed, as anywhere else in the spelling of a root.

## The symlink battery

`lib/host/node/nodeFiles.symlinks.test.ts` is table-driven. `nodeFiles.ts` exports `PRIMITIVES`, the name of every operation, and `HELPERS`, the name of every other export. A test asserts the module exports nothing else, so an operation added without a registry entry fails.

For every primitive the battery builds one fixture and runs six refusal cases: a linked file pointing outside, a linked directory pointing outside, a path under that linked directory, a linked directory pointing inside, a new name under it, and a dangling link. Each case first proves through plain `fs` that the link is reachable, so a case cannot pass because the fixture was never built. Each case then checks that nothing appeared outside the root or under the in-root link target.

The positive control spells the root through a link and runs the operation normally. A module that refused everything could not pass it.

The read and write seams run a directory swap between the open and the validation, and a swap that is undone again after the open. A FIFO at the target is refused without blocking.

## Where the pieces are

- `lib/host/host.ts`: the `HostFiles` type. `lib/host/files.shared.test.ts` runs one battery over every host that has files.
- `lib/host/node/nodeFiles.ts`: the synchronous module behind Node's host. `lib/host/node/nodeFiles.test.ts` covers the helpers and write modes. `lib/host/roots.ts` owns the inside of a `Root`; a `.real` read outside `lib/host` fails the lint. `lib/host/node/nodeFilesPart.ts` wraps each operation in a promise for the host and adds `updateText` (a synchronous read and write with nothing between them), `withLock` (one lock per path, kept by the host), and `locate`.
- `lib/host/memoryHost.ts`: the same operations over an object of files, for tests.
- `lib/stdlib/prepareFile.ts`: the wrapper-facing preparation for `read`, `write`, `edit`, and their binary twins, built on `locateFile`. It also checks the four limit lists (`lib/stdlib/fileLimits.ts`). Its `realLimitsAt` makes the lists ready to match real paths for every check: a file tool's path, a shell line's accesses, and a search (`ls`, `grep`, `glob`; see `grep-flags.md`, "File limits").
- `lib/stdlib/prepareContainedPath.ts`: containment for a dir plus a relative name, built on `locate`. Only the workflow's module reads and `spawn` use it. `resolveRedirectTarget` for `safeBash` uses `realDir` to find where a redirect lands.
- `lib/stdlib/assertContained.ts`: the `allowedPaths` guardrail, built on `realDir`. `lib/stdlib/isContained.ts` is the path predicate it and the synchronous module share.
- `lib/stdlib/approvedPath.ts`: the post-approval checks shared by the functions that hand a file to another program or read its bytes for one.
- `lib/stdlib/builtins.ts`, `fs.ts`, `shell.ts`, `template.ts`, `spill.ts`, `policy.ts`, `git.ts`, `speech.ts`, `ffmpeg.ts`, `ocr.ts`, `system.ts`, `mcp.ts`, `llm.ts`, `thread.ts`, `vision.ts`, `image.ts`, `imageTools.ts`, `agentSessions.ts`, `oauth.ts`: the callers on `host.files`. `agency.ts`, `cli.ts`, `localModels.ts`, `localModelManifest.ts`, `localImageInputs.ts`, `modelBackend.ts`, `modelVerify.ts`, `mlxModelRecord.ts`, `hubDownload.ts`, `lib/compiler/closureValidator.ts`, `lib/compiler/compileSandboxed.ts`, `lib/cli/util.ts`, and `lib/runtime/policyDirs.ts`: the callers on the synchronous module, each with a comment at the import saying why.
- `stdlib/index.agency`, `fs.agency`, `shell.agency`, `skills.agency`, `toolbox.agency`, `llm.agency`: the wrappers, which canonicalize their payload directory with `_realDir` or `_realTarget` from `lib/stdlib/fs.ts` before raising.
- `eslint.config.js`: `FS_IMPORTERS`, the `no-restricted-imports` block, and the `.real` rule.

## Things that are easy to miss

- `expandPath(p, homeDir)` takes the home directory as an argument, from `host.system.homeDir()`, so a `~` means the run's home and not the process's. The synchronous module passes `os.homedir()`.
- `_ls`, `_glob`, and `_grep` take the approved directory first and where in it to start second. Results stay relative to the second argument. `scanSkillsSubdirs` passes the root and the subdirectory separately so a linked subdirectory is refused rather than becoming its own root.
- `stat` returning `null` for a link is a hidden entry, not an error. The Agency `StatInfo` and `LsEntry` `type` fields have no `"symlink"` member.
- A standalone `exists(p)` or `stat(p)` with no `dir` passes `p` as the root and `"."` as the target, so it follows the caller's spelling.
- A TypeScript function that runs both after an Agency interrupt and from the CLI takes a `locate` argument, the way `_loadModelData` does. The Agency wrapper leaves the default, `fixed` (`fixedPath`), because the approver saw the real spelling. The CLI passes `whole` (`wholePath`), because no approval happened and the user's own spelling may run through a link.
- The payloads for `ls`, `glob`, `grep`, `mkdir`, `copy`, `move`, `remove`, `skillsDir`, `commandsDir`, and `scanSkillsSubdirs` now carry the real spelling, the way `read` and `write` did before. A policy written against `/tmp/...` on macOS matches `/private/tmp/...`, which the built-in rules already do through `resolveDotDirPattern`.
