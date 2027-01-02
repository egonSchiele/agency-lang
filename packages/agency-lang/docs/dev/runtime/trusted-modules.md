# Trusted modules

A trusted module is a `.agency` module the host vouches for. The host names
the directory its sources are in and the directory its compiled JavaScript
is in. A workflow may then call tools from that module even when the module
imports TypeScript, and the workflow's subprocess loads the host's compiled
file instead of compiling the source in the sandbox.

The design, and the options set aside, are in
`docs/superpowers/specs/2026-11-02-trusted-modules-design.md`. The security
reasoning is in `docs/dev/security/trusted-modules.md`.

## The config

```json
{
  "sandbox": {
    "trustedModules": [{ "source": "src/agent", "compiled": "dist/agent" }]
  }
}
```

A relative path is relative to the folder of the config file. A project whose
compiled files sit beside the sources names the same directory twice.

The compiler bakes each path as a path from the compiled file, and the module
joins it to its own folder when it loads, as it does for its source file
(`trustedModulesCode` in `lib/backends/typescriptBuilder.ts`):

```js
trustedModules: [
  { source: path.join(__dirname, "../src/agent"), compiled: path.join(__dirname, "agent") },
],
```

So the folders a program trusts are worked out from where its compiled file
is. The working directory is never read, and compiled output holds no folder
names from the build machine. The one exception is a config file outside the
project, as with `-c`: the path from the compiled file to its folder climbs
out of the project and names the folders on the way. An entry that is not absolute at run time comes
from a file an older Agency compiled, and `effectiveTrustedModules` refuses
it with a message that says to compile again.

The folder of the config file reaches the builder as the `configDir` compile
option, beside the config. It is never stored in the config, because the
config is written to the build manifest. The commands that load a config and
build a host program pass it: `compile`, `run`, `resume`, `debug`, `test`,
`serve`, `pack` and `workflow`. A compile that gets a config with a list and
no folder is refused with one line (`trustedModulesRefusal`). The build
manifest's config key includes a hash of the folder, taken as a path from the
manifest's folder, when the config has a list (`configKeyInFolder`). The test
runner's check for one module compiled under two configs uses the same key.
A splice generator's runner is compiled with the list removed, since a
generator cannot use a trusted module.

A compile with no output file bakes no list, so its program trusts no
folders. That is the in-memory compile, which `--agency-only` and `run` in
`std::agency` use.

`resolveTrustedModules` (`lib/compiler/trustedModules.ts`) turns each entry
into real paths when the list is used. A `source` directory that does not
exist, or either directory reached through a symlink, is an error that names
the entry and the path. A `compiled` directory that does not exist is a
project not built yet: the list still resolves, and a tool under that entry
fails at the validator with the compiled file it looked for, so a workflow
over other tools keeps working.

## A list for one run

A TypeScript program can also name trusted modules when it starts a run:

```ts
const pack = "/Users/me/packs/aws";
await main({
  host: nodeHost({ sandbox }),
  hostConfig: {
    sandbox: {
      containChildren: true,
      trustedModules: [{ source: `${pack}/src`, compiled: `${pack}/dist` }],
    },
  },
});
```

It differs from the `agency.json` list in four ways:

- **Every function may use it**, not only workflows: `compile`, `typecheck`,
  `describe`, `run`, `runFile`, `runCode`, `runFunction`, `learn`, `test` and
  `testFile`.
- **It needs `sandbox.containChildren`.** Any program in the run can import
  these modules, so each one has to run in the host's sandbox
  (`subprocess-ipc.md`, "A child in the host's sandbox").
- **It replaces the `agency.json` list** for the run, for workflows too. An
  empty list trusts nothing, and doesn't need `containChildren`.
- **Its paths are absolute.** There is no config file for a relative path to
  be relative to.

`createExecutionContext` reads it straight from `hostConfig`. It does not go
through the merge that other fields do, because `AGENCY_CONFIG_OVERRIDES`
feeds that merge, and a program that set that variable could otherwise trust
its own files. A served request can't set it either
(`docs/dev/hosting/per-invocation-config.md`). A checkpoint doesn't save it,
so the host passes it on every resume.

## Who compiles against the list

`trustedModulesFor(ctx, caller)` answers that, and every import check asks it.
A `"workflow"` caller gets the list the run has, whichever it is. Any other
caller gets a list only when the run's `hostConfig` named it. So a new
function in `std::agency` that compiles something calls `runTrustedModules()`
in `lib/stdlib/agency.ts` and needs no rule of its own.

The `agency.json` list is only for workflows. Three TypeScript helpers in
`lib/stdlib/workflow/trusted.ts` read the list and call the compiler:

- `_compileTrusted` for the strict compile in `_checked`
- `_typecheckTrusted` for the strict typecheck in `_checked`
- `_describeTrusted` for `describeGroup`, which `catalog` and `_signatures` use

With only that list, the public functions in `std::agency` have none, and
refuse a trusted module. Sandboxed code cannot import the three helpers, because they are
TypeScript. It also cannot build a workflow over a trusted tool, because it
cannot import the tool's module to get the function value. So a module
in that list is reachable only through a tool list the host passed to `std::workflow`.

The `agency workflow` commands call describe from TypeScript with no run. They
resolve `io.config.sandbox.trustedModules` themselves, against the config's folder (`lib/cli/workflow/commands.ts`),
and pass the list to `describeModule`. Their driver (`lib/cli/workflow/driver.ts`)
imports a tool module under a trusted `source` directory from its compiled
file, as the sandbox does. Compiled from source, the module's TypeScript
imports would point into the source tree, where nothing is built.

Nothing takes a list as an argument from Agency code. `effectiveTrustedModules`
is the one function that says which list a process may use:

- at the root, the list in the run's `hostConfig`, or else the context's
  baked list, whose paths are already absolute
- in a subprocess, the list the bootstrap seeded from the parent

## What the validator does at a trusted module

`validateClosure` (`lib/compiler/closureValidator.ts`) takes the resolved list.
When an import resolves, by real path, to a file under a trusted `source`
directory, the validator runs the trust branch:

1. The import must still end in `.agency`, be relative, sit inside `dir`, and
   not pass through a symlink.
2. The compiled file must exist. Otherwise the import is refused with a
   message naming the module and the compiled path. This fails `checkWorkflow`
   and `runWorkflow` before `std::workflow::run` is raised.
3. The validator records the specifier and the compiled path in the importing
   module's `trustedImports`.
4. The trusted module, and every `.agency` file reachable from it, is read and
   recorded with `trusted: true`. No rule applies to these files. Their `.js`
   imports are not read.

A file entry gets the same branch, so `describe` of a trusted module works.
So does `runFunction` on one: the program it generates imports the host's
compiled file (`withGeneratedEntry`). A trusted file can't be a program of its
own, as in `runFile(dir, "tools.agency", "main")`. Nothing compiles it, so
that is refused with a message that names `runFunction`.

Two rules keep this from letting validated code through:

- A `.js` or `.ts` import from a validated file is still refused, even when the
  file sits in a trusted directory. Trust attaches to `.agency` modules.
- A file that a trusted module imports, and that validated code also imports
  directly, is validated. The walker records which files it walked with the
  rules (`validated`) and which as mirror-only (`mirrored`). A validated walk
  of a mirrored file walks it again with the rules, and the file is then
  compiled like any other.

## What the compiler emits

`compileValidatedClosure` writes every module into the private mirror,
trusted or not. The typechecker and `buildCompiledClosure` both read imports
from disk, so they need the whole tree. Only the modules with `trusted: false`
are compiled.

Step 6 of `compileSource` rewrites each specifier in `trustedImports` to a
`file:` URL of the absolute compiled path, which Node imports whatever
characters the path holds. For example, `import { shoutViaJs } from "./tools/tools.agency"`
becomes an import of `file:///home/me/project/dist/tools/tools.js`. An
`import node { ... } from` statement whose file is trusted is rewritten the
same way. The program's `trustedModules` mark keeps the filesystem paths.

`buildCompiledClosure` keys a trusted module by its mirror path. The host's
compiled file registers its init under the host's own source path, so the
entry's await on the mirror path finds nothing and returns at once. The
closure-wide bootstrap in `runNode` still runs every registered init. The
cost is that an entry's `static` initialiser may not read a trusted module's
global; pointing the await at the host's source path, which the validator
knows, would lift that.

## The mark on a compiled program

A compiled program carries `trustedModules`, the sorted list of absolute
compiled paths it loads. It is empty for a program that loads none. It travels
in checkpoints like the rest of the value.

- The `std::run` interrupt shows it in its data, so a policy can refuse a
  program that loads host code, and a person can see the paths before
  approving.
- `startableProgram` refuses a program with a marked file outside the run's
  list, before anyone is asked and again right before it starts. So a run
  resumed with the folder left out, or after a config change, doesn't start
  it. This covers workflows too.
- `materializeCompiledScript` checks each path is a regular file before it
  writes anything. A checkpoint resumed on a machine without the build fails
  with the path named.

## What makes a tool value trustworthy

`toolRefs` writes a workflow's imports from each tool's label: its `name`,
`module`, `registeredName`, and `sourceFile`. So the label must come from
the runtime, never from Agency code. `toolRefs` accepts a tool only when
`AgencyFunction.isBranded` says so, a private-field check that no object
literal, `any` cast, JSON value, or property copy satisfies. The label is
own non-writable, non-configurable properties, so an assignment throws and
`Object.defineProperty` cannot redefine it, and `derive` is a private method
(`lib/runtime/agencyFunction.ts`). The runtime's own `isAgencyFunction`
reads the `__agencyFunction` marker and requires a callable `invoke`,
because a process can load two copies of the runtime, each with its own
brand. The reasoning, and the limit set by issue #974, is decision 4 in
`docs/dev/security/trusted-modules.md`.

## How the list reaches a child

`SubprocessIdentity` carries `trustedModules` on both the `run` and `resume`
instructions. `_runFor` puts `trustedModulesForChild(ctx, compiled)` on it,
and the bootstrap seeds it into `SubprocessRunInfo` before it imports the
child's script. The identity is rebuilt on every segment, so a root
restarted with a changed config resumes its children with the new list.

With a list from `hostConfig`, every child gets it, and `trustIsOpen` on the
identity tells the child that all its functions may use it. So a program
started by a program can use the pack too. The rest of this section is about
the `agency.json` list.

A child gets its parent's whole list when its program is marked as loading a
trusted file, so a trusted tool inside
a workflow can run a nested workflow over tools from any entry; otherwise it
gets an empty list. A program compiled without the list, as the public
`compile` and `runCode` compile, has an empty mark, so a model-written
program and everything it runs compile with no list. The mark is part of
what `compile` signs, so the calling program cannot change it. A
child never widens the list. `configOverrides` does not carry it:
`parentConfigOverrides` copies an allow-list of fields, and `sandbox` is not
one of them. `unansweredChildInterrupts` is not handed down either, but a run's `hostConfig` may set it
(`subprocess-ipc.md`, "A parent that sends on what it has no answer for").

## Tools loaded from a compiled directory

A compiled module records its source as a path relative to the compiled file
(`docs/dev/language/agency-function.md`). A build that copies its output, as
`tsc` does into `dist/`, leaves `dist/agent/lists.js` recording
`dist/agent/lists.agency`, which does not exist. `toolRefs`
(`lib/stdlib/workflow/tools.ts`) maps a source file under a trusted `compiled`
directory back to the `source` directory with `sourcePathFor`, so a workflow
over a tool loaded from `dist/` names `src/agent/lists.agency`.

## What it does not cover

- `agency run --agency-only` passes no list and refuses a trusted module.
- A file made by `agency pack` works out the folders from the bundle's
  location, which is right only when the bundle sits beside the entry's
  source.
- A stale build is the host's problem. The typecheck reads the source and the
  child runs the compiled file. The `agency workflow` commands load the
  compiled file too, so build before you run them.

## Files

- `lib/compiler/trustedModules.ts`: the type, resolution, the path mappings,
  and `effectiveTrustedModules`
- `lib/runtime/agencyFunction.ts`: the brand and the private label
- `lib/compiler/closureValidator.ts`: the trust branch and the mirror walk
- `lib/compiler/compileValidatedClosure.ts`, `lib/compiler/compile.ts`: the
  mirror, the rewrite, the init awaits, and the mark
- `lib/stdlib/agency.ts`: `runTrustedModules()`, which the public functions
  ask, and the `...WithTrustedModules` helpers
- `lib/stdlib/workflow/trusted.ts`: the three helpers `std::workflow` uses
- `lib/cli/workflow/driver.ts`: the driver's import of a trusted module's
  compiled file
- `lib/runtime/ipc.ts`, `lib/runtime/subprocess-bootstrap.ts`,
  `lib/runtime/subprocessRunInfo.ts`: the list on the instructions
- `tests/agency-js/trusted-modules/`: the end-to-end test, with separate
  source and compiled directories, a grandchild, and a model-written program
  whose fake tool is refused
- `tests/agency-js-mac/trusted-pack/`: a list in `hostConfig`, used through
  each function, in a real sandbox
- `lib/cli/workflow/workflow.spawn.test.ts`: the `agency workflow` commands
  on a project whose tools are built apart from their sources
