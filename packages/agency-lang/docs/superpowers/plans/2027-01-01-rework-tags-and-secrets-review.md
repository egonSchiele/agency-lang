# Review: Rework tags and secrets before either PR merges

**Verdict: the direction is right. Change steps 1, 3, 4, 9 and 11 before building, and drop step 6.**

I checked each step against the `global-secrets` branch at `550e9e474`. I ran small programs for findings 1, 3 and 4. The rest comes from reading the code.

The plan covers the main problems from the anti-pattern check: the `std::tag` special case, the matching on generated names, the hidden `catch`, and the `secretsIO` switch. The split between steps 2 and 3 is good. I counted the call sites in step 2 and there are 12, as the plan says.

## Must fix before building

### 1. Step 1 loses the first tag in every program

This is already a bug in #1789. I ran this:

```ts
def mark(value: string): string {
  tag(value, "kind", "place")
  return value
}

node main() {
  const first = mark("Rome")
  const second = mark("Paris")
  print(getTags(first))    // {}
  print(getTags(second))   // { kind: "place" }
}
```

The caller decides whether to collect tags before it makes the call:

```ts
const __callTags = __shadow.on ? {} : undefined;
```

`__shadow.on` is still false, because the first `tag` runs inside the call. `AgencyFunction.run` makes the same decision before the body runs. Today a direct `tag(x, ...)` avoids this because its "subject" skips the check. Step 1 deletes the subject, so the plan's own example, `const city = tag("Rome", "kind", "place")`, would return no tags when it is the first tag in the program.

**Change:** turn the switch on when `lib/stdlib/tag.ts` loads. Only a program that imports `std::tag` loads it. Add the program above as a test. It must be the only tag test in its process, or an earlier test turns the switch on and hides the bug.

### 2. Step 9's default would give live code null instead of the secret

The plan says hiding by default is the safe side. That is true for a checkpoint. It is false for a copy the program keeps using.

`nativeTypeReplacer` is shared by both kinds of copy. These callers need the real value, and the plan names only the first:

- `GlobalStore.clone`, for a fork branch
- `createReturnObject` in `lib/runtime/utils.ts`, which copies what a node returns to its TypeScript caller
- `setSavedDraft` in `stateStack.ts`
- `deepClone` of an interrupt and of its response in `interrupts.ts`

For example, a node that returns `{ Authorization: KEY }` would return `{ Authorization: null }` with no error.

**Change:** set the default by purpose. `StateStack.toJSON`, `GlobalStore.toTaggedJSON` and `toTaggedJSON` write checkpoints, so they hide by default. `deepClone`, `nativeTypeReplacer` and `GlobalStore.toJSON` copy live values, so they keep them. Test a node that returns a record holding a secret, and a draft that holds one.

### 3. Step 3's list of expressions is incomplete

"Everything else: none" would drop tags that #1789 carries today. I confirmed the cast:

```ts
const cast = key as string
getTags(cast)     // { kind: "credential" } today
```

The `switch` also needs an answer for:

- an unchecked cast: the tags of the value inside it
- record and list literals: no tags of their own, but each field keeps its tags
- `success(x)`: `x`'s tags on the `value` field
- `catch`: the tags of the success value
- pipes, `match` and loop variables

With secrets, a dropped tag means a dropped mark. The checkpoint is then refused.

The plan must also say how a call receives its tags. Today the assignment edits the finished call so it can read the result's tags afterwards. Step 3 bans that edit, so the assignment has to pass the name of the tags constant down through `processNode`. This is the hardest part of the step, and the plan does not describe it.

**Change:** add a table with one row per expression kind and the test that covers it. Add a short example of `const copy = f(x)` showing where the constant is created and how the call gets it.

### 4. Step 4 does not say which tags each writer should use

The four writers need different answers:

| Writer | Tags it should write |
|---|---|
| `argOverrides.ts` | none, the value is new |
| global overrides in `resumeSetup.ts` | none, and refuse a secret |
| `rebind.ts` | the tags of the record's fields |
| `paramChecks.ts` | keep the current tags when the checked value is unchanged |

`paramChecks.ts` keeps tags today. I confirmed it with a `key: string!` parameter. If step 4 clears them, a secret passed to a checked parameter loses its mark.

The secret case matters for global overrides. A checkpoint edit already refuses to set a secret, but a resume override of the same global does not. After step 4 the override would clear the mark and leave the text in the global. The search would then refuse every later checkpoint.

**Change:** put this table in the plan. Also say whether generated code uses the new write. If it does, every fixture changes and the timing needs measuring again.

### 5. Step 11 would turn two checks off by default

The type checker is off by default (`typechecker.enabled`, `docs/misc/config.md`). As type checker diagnostics, "a secret cannot be another secret's argument" and "a secret must be a call" would not run in a default compile.

**Change:** put them in `checkTreeRefusalsOrThrow` in `lib/compiler/buildSession.ts`. Those checks have numbers and source positions, and they always run. Add them to `compile.ts` too if code compiled from a string needs them.

## Should change

### 6. Drop step 6

Moving the switch to the run adds risk for a small gain.

- A `Run` is copied for every call (`detachedRun` in `asyncContext.ts`). A boolean set inside `tag` would change the copy, and the caller would not see it.
- The code that restores tags from a checkpoint has no run to read.
- It makes finding 1 harder to fix.

The gain is that one run's tags stop slowing other runs in the same process. The measured cost is 1% to 4%. If you still want it, the field belongs on `ctx`, which all branches share.

### 7. Create the new entry type in PR 1

Step 8 changes what a copy carries, from a tag record to an entry with tags and a secret mark. Steps 3, 4 and 5 write the code that carries it. As ordered, PR 2 rewrites what PR 1 just wrote.

**Change:** have PR 1 carry `{ tags }`. Step 8 then adds one field.

### 8. Step 14 needs no new saved field

The checkpoint's secret records are already in declaration order by file, because `recordSecret` adds them in that order and JSON keeps it. Run the registry's functions in the order those files appear.

The registry has one function per file, so this fixes the order between files only. Order within a file is already source order.

### 9. Step 12 must cover `clone`

If a secret's function uses `fork`, each branch gets `globals.clone()`. The clone is an ordinary store. A branch that reads an earlier secret during a resume gets null instead of the value or an error. This gap exists today.

**Change:** the new store overrides `clone` as well as `get`. Test a secret whose function forks and reads an earlier secret.

### 10. Add tests to each step

The plan lists test folders but not what each step must prove. Only step 2 has a check. Each step needs at least one test that fails before the change. Findings 1, 2, 4 and 9 each give one.

### 11. Say what step 1 costs in types

`tag` takes and returns `any`. `const city = tag("Rome", "kind", "place")` makes `city` an `any`, so later type errors on it are missed. I found no generic `def` in the repo that would fix this. The guide should tell users to write `const city: string = tag(...)`.

## Smaller points

- **Step 15 narrows `restore()`.** A program that saves `getCheckpoint(id)` to a file and restores it in the same run works today. By identity it is refused unless a signing key is set. That seems acceptable, but the guide should say so.
- **"Review finding A" and "B" are not defined.** Link the review or describe each in a sentence.
- **Cleanup items are missing:** the nested ternaries in `runner.ts` and `taggedReviver.ts`, the old names `hasAnyTags` and `setDurableObjectTagFlag`, the unused `underList` parameter, and the doc comments separated from their functions.
- **#1790 will not build partway through.** `secretEmitter.ts` imports `descriptorOf` and `literalWithFieldTags`, which step 3 removes. Do step 10 right after merging PR 1's branch into it.
- **The plan is outside the repo.** Put it in `docs/superpowers/plans/` in the worktree, and update the 2026-12-28 plan and spec, which still describe the old `tag`.

## The two decisions

**Short secrets: I would not add the 8-character rule.** It does not solve the problem. `NODE_ENV` is often `"production"`, which has 10 characters, and the search would still match it in a file path. It would also refuse a real 6-digit PIN.

Use the plan's alternative and search only the program's values: locals, arguments, globals, messages and results. Skip file paths, function names and run ids. A secret of `"test"` is then refused only when a program value contains "test", and the error already names the place.

**Old `tag(x, ...)` statements: agree, no special warning.** This change silently breaks programs that use the released `tag`, so it needs a clear changelog entry. A general "result ignored" lint rule is worth a separate ticket.

## Suggested order

1. PR 1: steps 2, 3, 1, 4, 5, 7, with the entry type from finding 7.
2. Merge that branch into PR 2.
3. PR 2: steps 10, 8, 9, 12, 13, 14, 11, 15.
4. Step 16 for both.

Step 1 could also go first. The fix for finding 1 is needed either way, because #1789 has the bug now.
