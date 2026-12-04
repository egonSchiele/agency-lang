# Review 2: module ids that do not depend on the folder you compile from

Plan: `2026-12-04-module-id-root.md`

An earlier architecture review is in `2026-12-04-module-id-root-review.md`. The plan already includes its recommendations. This review checks the revised plan against the code.

## Verdict

The rule is right, and the plan should go ahead after changes. Making the id a function of the file and the root files above it fixes all four problems, and the manifest field in Task 2 is the correct way to keep the "never skips a stale file" rule.

The plan is not ready to build as written. I found two places where following it would break something that works today, and one claim about this repo that is wrong. I read the code for each finding. I did not run anything.

| # | Finding | Severity |
|---|---|---|
| 1 | `agency serve` computes the id a third way, and would serve no endpoints | Must fix |
| 2 | Sandboxed compiles would give two modules the same id with no error | Must fix |
| 3 | The repo has about 55 nested `agency.json` files, so "ids stay the same" is not true here | Must fix the claim, then check the tests |
| 4 | The duplicate-id error gives advice that cannot work in a monorepo | Should fix, and needs a decision |
| 5 | The debugger has a third lookup that Task 4 does not cover | Should fix |
| 6 | Task 2 has no test for its third case, and no cost check | Should fix |
| 7 | Smaller points | Nits |

## 1. `agency serve` would serve nothing

The plan says two places compute ids. There is a third, `lib/serve/metadata.ts:58`:

```ts
const moduleId = path.relative(process.cwd(), absoluteFile);
```

`compileForServe` in `lib/cli/serve.ts` compiles the file through `buildSession`, then takes the id from this function. Serve discovery keeps a function only when the two agree (`lib/serve/discovery.ts:37`):

```ts
return !!fn.exported && !!fn.toolDefinition && fn.module === moduleId;
```

`fn.module` is the id baked into the compiled file. After Task 1 that id comes from `moduleIdFor`, while `metadata.ts` still uses the current folder. Whenever the two differ, every exported function is filtered out. For example:

```
cd ~/app/src && agency serve main.agency
# compiled file says module "src/main.agency"
# metadata says          "main.agency"
# the server starts with no endpoints
```

Today both sides use the current folder, so they always agree. The plan turns a case that works into a silent failure.

**Change:** add `metadata.ts` to Task 1 as a third call site. Add a test that serves a file from a subfolder of its root and finds its exports.

I searched `lib/` for other uses of `path.relative(process.cwd(), …)` on a source file. The remaining ones only print a path (`importCycle.ts:52`) or match user globs (`coverage.ts:225`), and need no change.

## 2. Sandboxed compiles would collide with no error

`compileValidatedClosure` copies a closure into a fresh folder under the system temp folder and compiles each module there. The plan says of the in-memory compile: "They stay the same within one compile, because every key in that compile comes from the same function." That is true, but two keys can now be equal to each other.

The temp folder has no `agency.json` or `package.json` above it. So by the rule, each mirrored file's root is its own folder, and its id is its file name:

```
/tmp/agency-sandbox-abc/tools/util.agency   -> "util.agency"
/tmp/agency-sandbox-abc/agents/util.agency  -> "util.agency"
```

Today these keys are `../../tmp/agency-sandbox-abc/tools/util.agency` and so on. They are ugly but distinct. With the plan, the second `__registerGlobalsInit("util.agency", …)` replaces the first. One module's globals are never set up, and a module that waits for it runs the other module's setup instead.

Task 3's check does not catch this. It lives in `buildSession`, and this path goes through `compileSource` in `lib/compiler/compile.ts`.

This applies when `fingerprintModuleIds` is off. When it is on, `useStableModuleIds` maps the keys back to the real source paths, which have real roots. The plan improves that case: a trusted module compiled on the host and a sandboxed module that waits for it now agree on the key from any folder.

**Change:** pick one of these and write it into Task 1.

1. Give the mirror a root. `compileValidatedClosure` writes an empty `agency.json` at `mirrorRoot`, so mirrored ids become `tools/util.agency` and `agents/util.agency`. This is one line, and it keeps `moduleIdFor` as the only rule. Check that an empty config file there does not change how the mirror compiles.
2. Move the duplicate check out of `buildSession` to a place both compile paths reach.

I prefer the first. Either way, add a test: a sandboxed closure with two files of the same name in different folders, each with a global.

## 3. The repo has many nested roots

The plan says: "In this repo, only `docs/site/` and one eval folder have a nested `package.json`, and neither holds `.agency` files. So `make fixtures` should produce no diff."

The `package.json` count is right. But the rule also counts `agency.json`, and the repo has about 55 nested ones in folders that do hold `.agency` files:

```
tests/agency-js/<about 45 folders>/agency.json
tests/agency-js/debugger/<7 folders>/agency.json
tests/agency/memory/agency.json
tests/agency/subprocess-config/agency.json
tests/agency/splices/strict/agency.json
tests/agency/templates/strict/agency.json
tests/agency/decorators/compile-errors/agency.json
tests/agency/expectedCompileError/agency.json
examples/mcp/github-oauth/agency.json
packages/mcp/tests/agency-js/<3 folders>/agency.json
```

With "nearest root wins", `tests/agency-js/llm-retry/agent.agency` gets the id `agent.agency` even when compiled from `packages/agency-lang`. Today it gets `tests/agency-js/llm-retry/agent.agency` from there. So the sentence "when you compile from the root of a project … the ids stay the same as today" is true only for a project with no root file below its top folder. That is a third case where ids change, and the plan and the changelog should name it:

3. A file sits below a nested `agency.json`, `agency.local.json`, or `package.json`. Its id is now the path from that nested folder.

What I checked:

- No expected-output file inside those folders contains the long path, so I do not expect stored fixtures to fail. `make fixtures` covers `tests/typescriptGenerator`, which has no nested root, so its "no diff" claim probably still holds.
- `tests/agency-js/agent-trace-title/agent.agency` imports `lib/agents/agency-agent/lib/record.agency`, which is under a different root. The ids are `agent.agency` and `lib/agents/agency-agent/lib/record.agency`. They do not collide.
- The seven debugger fixture folders are the real risk. Each one's id becomes `agent.agency`, and the debugger turns an id back into a path (finding 5). The tests in `lib/debugger/` and `lib/cli/debugSession/` need a run after Task 4.

**Change:** correct the claim, add the third case, and add the agency-js debugger tests and one statelog agency-js test to the list of tests to run locally.

The plan should also say in one sentence why the nearest root wins. The other choice is "an `agency.json` beats any `package.json` below it". That would keep more of this repo's ids unchanged, and it would give finding 4 a real fix. Nearest-wins is simpler to state, and it gives a published package the same ids in its own repo and in `node_modules`. I think nearest-wins is the right call, but the plan should record that it was a choice.

## 4. The duplicate-id error gives advice that cannot work

Task 3's message ends: "Add an agency.json to the folder that holds both, so each module gets its path from there." That works for a loose script. It does not work when each file already has a root:

```
~/mono/packages/a/package.json
~/mono/packages/a/index.agency     -> "index.agency", imports ../b/index.agency
~/mono/packages/b/package.json
~/mono/packages/b/index.agency     -> "index.agency"
```

Adding `~/mono/agency.json` changes nothing, because the nearer `package.json` still wins. The user follows the message, compiles again, and gets the same error. The only fix open to them is to rename a file.

This program compiles and runs today. The plan turns it into a compile error with no good way out. A pnpm workspace with two Agency packages is an ordinary layout, and this repo is one.

**Change:** at least make the message tell the two cases apart. When both files have a root file above them, name the two root folders and say that one file must be renamed.

**Decision for the owner:** is that error acceptable until the package-name prefix in "Not in this plan" item 1 lands, or does the prefix have to come first? This is the one place the plan makes a working program stop compiling.

The loose-script case is the same problem in a milder form, and it is more common than "rare" suggests. A script with no `package.json` above it that imports `./tools/util.agency` and `./agents/util.agency` works today and fails after this plan. The message's advice does work there. The changelog should mention it.

## 5. The debugger has a third lookup

Task 4 names `sourcePathFor` and `resolveModulePath`. `resolveModulePath` in `lib/debugger/uiState.ts` has two jobs, and the plan describes only one:

```ts
private agencyToJsFile(agencyFile: string): string | null {
  return this.resolveModulePath(agencyFile, [".js", ".ts"]);
}
```

`loadSourceMap` uses this to find a module's compiled file. It swaps the extension on the id and resolves the result against the current folder. If that fails, the debugger has no source map for the module and cannot show a line. So Task 4 has to fix the lookup for the `.js` and `.ts` extensions too, not only for `.agency`.

Two more gaps in Task 4:

- `sourcePathForModuleId(moduleId, program)` needs the program's path. `sourcePathFor` already receives `compiledPath`. I could not find the program path anywhere in `UIState`, so the task needs a step that passes it in.
- `program` is the compiled file. If the output folder is outside the source root, `moduleRootFor(program)` finds the wrong root or none. The plan should say which path is passed. It should be the entry's source path wherever the debugger knows it.

## 6. Task 2: one missing test, one cost

The task lists three cases the new field must catch, and the tests cover the first two. Case 3 is a `package.json` added to a project with no `agency.json`. That is the case where the two kinds of root disagree, which is the reason the field exists. Add a test for it.

`isEntryFresh` runs once per module, and each run would now compute an id for every transitive dep. Each id costs up to three `existsSync` calls per folder level. For a closure of a few hundred modules, the number of folder walks grows with the square of the module count, on the warm path that `incremental-builds.md` cares most about. Task 1 says to add a cache "only if a measurement shows a cost". For Task 2 I would not wait. Keep an object from folder to root on the tracker, so each folder is looked up once per compile. Keep it on the tracker and not at module level, for the reason the tracker's own comment gives about watch mode.

I confirmed that `deps` in a manifest entry is the transitive list (`buildSession.ts:552`). That matters. A module can wait on a module it does not import directly, and the hash covers those ids only because the list is transitive. The plan should say so in one sentence, so nobody later narrows `deps` to direct imports.

## 7. Smaller points

1. The "Why" section says "three problems" and lists four.
2. `moduleIdToOrigin` in `lib/runtime/origin.ts` has a branch that turns `node_modules/<pkg>/…` into `pkg::<pkg>`. Under the new rule an id never contains `node_modules`, because every installed package has a `package.json`. That branch can no longer run, and neither can `isExternalModule` in `coverageCollector.ts`. Say so in the plan. Either delete them or note them under "Not in this plan" item 1, which is where `pkg::` origins would come back.
3. The same function maps any id that starts with `stdlib/` to `std::…`. A user file at `<root>/stdlib/fs.agency` gets the origin `std::fs`, and a policy rule on `origin` cannot tell it from the real one. This is true today, and the plan does not cause it. The plan does make ids stable enough to rely on, so now is a good time to open a ticket.
4. `moduleIdFor` must be given an absolute path. `buildSession` does not call `realpath` on its input, so a file reached through a symlinked folder is judged by the path the user typed. Under the repo rule on symlinks, this is fine. A one-line comment on `moduleIdFor` would stop someone adding symlink handling later.
5. Test 7 covers `kokoro` and `whisper-local`. The other six packages have the same shape. `make -j siblings` at the repo root builds them all, so use it and check that no `index.js` changes.
6. `docs/dev/compiler/incremental-builds.md` should get one line on why the id is an input to the output, next to the new table row.

## What I checked and found correct

- `buildSession.ts:511` and `displayModuleId` are as the plan describes.
- `__awaitGlobalsInit` returns without doing anything when the key is missing (`crossModuleInitRegistry.ts`), so problem 3 is real.
- The manifest lives at `findProjectRoot` or the entry's own folder (`manifestDirFor`), so both compiles in problem 1 share a manifest, and the sequence is real.
- The stdlib and `lib/agents/` have no nested root file. Stdlib ids stay `stdlib/<name>.agency` in the repo and in an installed package, so `std::` origins do not change.
- `lib/backends/` importing from `lib/config/` is fine.
- The Risk section is accurate. A checkpoint whose ids changed is refused by `assertCodeUnchanged`, and never runs the wrong code.
