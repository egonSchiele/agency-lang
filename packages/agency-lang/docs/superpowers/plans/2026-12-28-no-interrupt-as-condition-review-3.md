# Third review: a call that can hand back a rejection is not a condition

**Verdict: nearly ready.** The approach holds. Fix the four "must fix" items in the plan first; each is a sentence or two. "Ran" means I compiled and ran a small program outside the repo with the main checkout's build (v0.63.0), once with a person rejecting and once approving. The rest I read. `origin/main` is four commits ahead of that checkout (#1777 to #1779 and a test) and changes nothing this plan touches in `lib/analysis`, `lib/compiler` or `lib/typeChecker`. Paths are under `packages/agency-lang/`.

## Must fix

**1. The suggested rewrite can run the body when it should not (ran).** `catch` binds more loosely than `&&` (`lib/types/binop.ts:58-62`). Someone who pastes the message's advice into `if (confirmDelete() && ready)` gets:

```
if (confirmDelete() catch false && ready) { ... }    // means: confirmDelete() catch (false && ready)
```

It compiles, the new rule allows it, and after an approval the body runs even when `ready` is false. Put the parentheses in the message: ``Write `(confirmDelete() catch false)` instead.`` That form was right in every position I ran: `if`, `else if`, `while`, a match guard, `if ... then ... else`, either side of `&&`, right of `||`, under `!`, around a cast and around a pipe. Without parentheses, `if (1 |> ask catch false)` also ran the body after a rejection.

**2. The left side of `&&` is always a condition, and the plan allows it (ran).** Lines 82-83 count `&&` only when the whole expression is itself a condition. So these are allowed, and each one deletes the files after the person says no:

```
confirmDelete() && deleteFiles()
const did = confirmDelete() && deleteFiles()
return confirmDelete() && deleteFiles()
```

The first review meant this limit for the right side only. Its prototype always counted the left side of `&&` and `||`, and the second review's count of 13 comes from that prototype, so this refuses nothing more in the repo. It also refuses `if (confirmDelete() && ready() catch false)`, which ran the body after a rejection. Line 92 (`return ready && confirmDelete()`) stays allowed.

**3. "The way `unansweredEffects` is" points the builder at the wrong code (line 253).** That field is filled by `collectUnansweredFacts` (`lib/analysis/bodyFacts.ts:58-67`, called from `lib/symbolTable.ts`), which drops every raise and call inside a `handle` block or `with approve`. The new field must keep them, because an outer handler can still reject. I ran both shapes under an outer `with reject`, and the body ran:

```
def inHandle(): boolean { handle { interrupt my::delete("?", { path: "x" }) } with approve ... }
def passesOn(): boolean { return confirmDelete() with approve }
```

Lines 113-114 and 231 are the right reading. Say: its own field, filled during the crawl, **not** using `collectUnansweredFacts`.

**4. The block exception covers only the first bullet, and "a block passed to a call" is the wrong test.** `return f()` and `f()?` inside a block also end only the block. `map([1]) as n { return confirmDelete() }` followed by `return false` is correct code (ran), and bullets 2 and 3 refuse it. A `return f()` in a handler function returns from the handler. A `guard { }` is its own node when the symbol table reads the tree, not a call with a block (`lib/types/guardBlock.ts`), and a raise in a `seq` inside `parallel { }` does not end the function either (ran). `insideBlock` in `lib/typeChecker/gotoChecks.ts:32-46` already answers this for all of them. Move it somewhere `bodyFacts.ts` can import, and apply it to all three bullets. A `thread { }` is correctly not in it: a raise there does end the function (ran).

## Should fix

**5. Fold the last section into the body.** A builder has to undo these by hand. The last section is right in every case except the line 253 wording above.

| Earlier text | Conflicts with | Right reading |
|---|---|---|
| 54-56, `catch false` is wrong on main | 236 | It works since #1767 |
| 69-70 and test line 169, follows a variable | 234, 250 | Not followed; the test must say "allowed" |
| 80 and test line 167, comprehension `if` refused | 248 | Allowed, a gap |
| 102, 108-111, recommend `== true` | 236-242 | `(f() catch false)` |
| 116, only `raise` is allowed | 267 | `interrupt` too |
| 161-162, the 13 use `== true` | 244 | Either; see 7 |
| 199, the second change covers every gap | 251 | Not `!= false` or `== false` |
| 157-163 and 217-222 | 266, 268 | Done, and filed as #1770; delete |

**6. Two of the three places that call the check have no test.** The listed programs go through `compileSource`. Nothing covers `checkTreeRefusalsOrThrow` (`lib/compiler/buildSession.ts:772`) or `TypeChecker.check()` (`lib/typeChecker/index.ts:431`). Run the `// @tc-nocheck` test through the `agency compile` path with the checker on, which is the only place that comment could matter, and add one `typeCheck` test.

**7. Use `== true` for the 13 rewrites.** All the functions involved return a boolean, `==` binds tighter than `&&`, and no parentheses are needed. `ready && confirmDelete() == true` still pauses on the right of `&&`. No case in `conditions.test.json` rejects, so no expected result changes. This is the opposite of line 244's default.

## Notes

**8. The 13 (read).** Still 13 calls on `origin/main`, in 12 conditions. Twelve calls are in `conditions.agency`: lines 30, 38, 46, 54 (two), 62, 70, 82, 98, 127, 134, 147. One is in `loops-and-blocks.agency:74`. **None** is in `from-typescript`, which is a pair of files plus `helpers.mjs`, not a folder. Its conditions call TypeScript functions, methods, or compare with `==`. So line 271 has nothing to skip. The other change matters the other way: it moves `personAnswersBoth` and `handlerHearsBoth` with an Agency `confirm`, and their shared function has two conditions the rule refuses. If it lands first, there are 15. Its plan already says to write them so they compile.

**9. The cases you asked about, with items 2 to 4 applied.**

| Case | Under the rule | Right? |
|---|---|---|
| `if (confirmDelete())`, body has `return interrupt` | refused | yes |
| function with `return f() catch false` | allowed | yes (ran) |
| function with `return try f()` | refused | yes; the body ran after a rejection |
| function with `return f() with approve` | refused; allowed if item 3 is built wrong | refused is right (ran) |
| raise inside its own `handle { } with approve` | refused; same warning | refused is right (ran) |
| raise inside `thread { }` | refused | yes (ran) |
| raise inside `guard { }` | unclear as written; allowed after item 4 | allowed is right (ran) |
| two functions that call each other | refused if either raises | yes (ran); the pass handles cycles |
| a `node` as a condition | refused, if nodes are in the table | harmless, but the message is untrue |

A node call in an `if` moves to that node and never comes back, so the body never runs (ran). Either leave nodes out of the table or accept the odd message; it is not worth a special case.

**10. Two small gaps to list.** `return guard(...) { interrupt ... }` hands back a failure (ran), though AG2002 should catch it when the checker is on. `return x catch f()` hands back `f`'s rejection (ran); reading the right side of `catch`, as for `??`, closes it.

**11. `catch false` on main (ran).** Correct in every position the plan lists, given the parentheses in item 1. `!f() catch false` still goes the wrong way, but the rule keeps refusing it because `f()` is the operand of `!`.

**12. Size.** I see no much simpler compile-time rule. Without the pass over callers, a wrapper with `return f()` is missed. The first review's `prototype.diff` has most of the code; drop its variable handling and its reuse of `interruptEffects`. Throwing at run time would catch more with less analysis, but it changes running programs, and that is the owner's decision. The doc comments for three standard library functions could wait.

**13. Tests.** Pin the gaps as one table in one test, not a test each. The single-file `compileSource` test is redundant beside the two-file one with the checker off. Add, beyond item 6:
- The left of `&&` as a statement, in a `const` and in a `return`: refused.
- A function whose raise is in its own `handle ... with approve`, and one with `return f() with approve`: refused.
- `return f()` inside a `map` block, and a raise inside `guard { }` and `parallel { }`: allowed. A raise inside `thread { }`: refused.
- Two functions that call each other: refused, and the pass ends.
- An end-to-end `(f() catch false) && ready` with `ready` false and an approval: the body does not run.
- The message text, including its parentheses.
