# Review 3: module ids that do not depend on the folder you compile from

Plan: `2026-12-04-module-id-root.md`, as revised after `2026-12-04-module-id-root-review-2.md`.

## Verdict

The revision fixes every finding from review 2. One new problem came in with the new rule order, and it needs a decision before the build. The rest are small.

| # | Finding | Severity |
|---|---|---|
| 1 | With "an `agency.json` wins", a package built in a worktree under `packages/agency-lang` gets the worktree's folders in its ids | Must decide |
| 2 | `agency debug session` needs the entry's source path too | Should fix |
| 3 | The first duplicate-id message can suggest a bad folder | Should fix |
| 4 | Smaller points | Nits |

## What review 2 asked for, and what the plan now does

| Review 2 finding | Status |
|---|---|
| 1. `agency serve` computes the id a third way | Fixed. `metadata.ts` is a call site in Task 1, with a serve test. |
| 2. Sandboxed compiles collide | Fixed. The mirror gets an `agency.json`. I checked the claim that nothing in that compile reads a config file near the source: the only callers of `findProjectRoot` are the manifest, the language server, and `localModels`, and `compileSource` uses none of them. |
| 3. The repo's nested `agency.json` files | Fixed. The claim is corrected, the third case is listed, and the debugger tests are on the local list. |
| 4. Duplicate-id advice that cannot work | Fixed by changing the rule. See finding 1 below for what that costs. |
| 5. The debugger's third lookup | Fixed for the interactive debugger. See finding 2 for the session one. |
| 6. Task 2 test and cache | Fixed. `buildManifest.ts` already imports from `lib/config/target.ts`, so the new import keeps its rule about what it may depend on. |

## 1. A package built in a worktree gets the worktree's folders in its ids

The rule now looks for an `agency.json` first, all the way up, before it looks for any `package.json`. The plan lists this cost: "A package's ids depend on whether its repo has an `agency.json` above it. In this repo none does."

That last sentence is true for the main checkout and false for most worktrees. The package `CLAUDE.md` says to create worktrees inside `packages/agency-lang`, and that folder has an `agency.json`. There are about a dozen worktrees there now, under `worktrees/` and `.worktrees/`. Take kokoro built in one of them:

```
/Users/adit/agency-lang/packages/agency-lang/agency.json            <- the main checkout's
/Users/adit/agency-lang/packages/agency-lang/worktrees/kokoro-0.1.3/packages/kokoro/package.json
/Users/adit/agency-lang/packages/agency-lang/worktrees/kokoro-0.1.3/packages/kokoro/index.agency
```

No `agency.json` sits between `index.agency` and the main checkout's `packages/agency-lang`. So the project root is the main checkout's folder, and the id is:

```
worktrees/kokoro-0.1.3/packages/kokoro/index.agency
```

The id is the same from every current folder, so the build is repeatable. It is also wrong: the published `index.js` carries the worktree's name, and every interrupt's `origin` has it too. This is problem 2, the one PR #1615 hit, and now it happens on every build in such a worktree instead of only from a scratch folder. Today, building from the package folder there gives `index.agency`.

Test 9 would catch it, but only if it is run in a worktree under `packages/agency-lang`. This worktree is under `/Users/adit/agency-lang/.worktrees`, which has no `agency.json` above it, so the test would pass here.

Files inside a worktree's own `packages/agency-lang` are not affected. They find the worktree's own `agency.json` first. The sibling packages and anything else outside that folder are.

Review 2 raised the monorepo case that led to this order, so the trade is partly my doing. Here are the choices.

1. **Go back to "nearest root file of any kind wins".** A package's ids then depend only on the package. Two packages with the same file name that import each other by relative path fail to compile, and the only fix is renaming a file, until package ids get a name prefix. I recommend this one. The worktree case happens in this repo every week, and it produces a bad publish with no error. The monorepo case fails loudly at compile time, and I know of no project that hits it today.
2. **Keep the new order, and make the publish check a requirement of this plan.** "Not in this plan" item 3 would move into the plan: a package whose `index.js` has an id other than a path inside the package fails `prepublishOnly`. This keeps the monorepo fix. A package built in a worktree still gets wrong ids, and only publishing catches it. Tests in that worktree that match on `origin` would also see the long ids.
3. **Keep the new order, and stop the search for an `agency.json` at the top of a git checkout.** This fixes the worktree case, and it is new machinery: the rule would depend on `.git`, and a project that is not a git repo would behave differently.

Whichever you pick, add a test row for it: a `package.json` folder below an unrelated `agency.json`, with the id the rule is meant to give.

## 2. `agency debug session` needs the entry's source path too

Task 4 says how the interactive debugger gets `entrySource`: an option on `DebuggerUI`, set by `debug.ts` and `attach.ts`. It does not say what `sourcePathFor` in `lib/cli/debugSession/readers.ts` passes. Its callers in `commands.ts` have `record.program`, and the error text there calls it "the compiled program". So the session path needs the same step `attach.ts` gets: use the `.agency` neighbour of the compiled file when there is one.

Put that step in one function in `lib/config/moduleId.ts` or beside the readers, and call it from both `attach.ts` and the session commands. Otherwise the same rule is written twice.

## 3. The first duplicate-id message can suggest a bad folder

The message says to add an `agency.json` to the deepest folder that holds both files. Two cases make that poor advice.

- The deepest shared folder is a home folder or `/`. For example, `~/a/util.agency` imports `~/b/util.agency`. The message would say to add `~/agency.json`, which becomes the root of every project in the home folder. The plan lists that as a cost of the rule. When the shared folder is a home folder or the file system root, the message should say to rename a file instead.
- Both files are in packages that get published. The new `agency.json` changes the ids inside both packages' published files. The message should say so in one line, or the changelog should.

If you choose option 1 in finding 1, this message goes away and only the "rename one of the files" message remains.

## 4. Smaller points

1. The doc comment on `moduleIdFor` says "the compiler refuses symlinks instead of following them". I found a symlink refusal only in `lib/compiler/trustedModules.ts`. The compiler as a whole does not refuse them. Say what is true: the id uses the path as given, and symlinks are not supported.
2. A user file at `<root>/stdlib/fs.agency` has the same id as the real stdlib module, `stdlib/fs.agency`. "Not in this plan" item 2 covers the `origin` side. If stdlib files are members of the closure that Task 3 checks, the duplicate check would fire for this pair, and neither message fits it. Check whether they are members, and say in the plan what happens.
3. `/Users/adit/package.json` exists on this machine. Under the rule, a loose script anywhere in the home folder gets its path from there, such as `scratch/x.agency`. That is correct by the rule. It means the "file's own folder" fallback, and test 1.6, need a temp folder with no `package.json` above it. The system temp folder is fine.
4. Task 4 says the lookups "try it first". `resolveModulePath` checks that each candidate exists, and the new candidate needs the same check before it is returned.
