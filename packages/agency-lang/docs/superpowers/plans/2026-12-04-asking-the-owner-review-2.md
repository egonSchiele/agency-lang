# Review 2: asking the owner

Reviewed: `2026-12-04-asking-the-owner.md` at commit 5566a8f61 ("Plan: apply the review of asking the owner").

## Verdict

All thirteen findings from the first review are applied, and each change names its finding. The two blocking problems are solved. The compiler adds the node, so the handler reaches it through the program it already loaded. The request carries a signal, and the plan now gives a measured wait limit for a caller. The plan also states the types, the waiting entry, the chat rules, and the full list of deleted files.

I checked the new claims against the code:

- `liftCallbacks.ts` builds `__cb_` functions as a tree.
- `__respondToInterruptsForServe` is exported by every compiled module (`imports.mustache:84`).
- `interruptWithHandlers` is the function that calls `askOwnerAbout` (`interrupts.ts:706`, `:746`).
- `lib/serve/public.ts` re-exports no `askOwner` type.

The plan is close. Three things need fixing before the build: a possible deadlock between the callback and `respondToInterrupts` (finding 1), how the compiler's node gets built and imports its helper (finding 2), and what happens to a program compiled before this change (finding 3). The rest are small.

## Findings to fix before the build

### 1. Waiting on the callback can deadlock `--interactive`

The plan says that when a resumed run pauses again, "the callback is called again, and the answer returns `pausedAgain`." It doesn't say whether `respondToInterrupts` waits for that second callback to finish. It also doesn't say whether the request handler waits for the first one.

`--interactive` shows how this goes wrong. Its callback takes a turn in the one-prompt queue, shows the prompt, and calls `respondToInterrupts`. Suppose the tool raises a second interrupt. The handler calls the callback again, and that second callback waits for its turn in the queue. If `respondToInterrupts` waits for the second callback, then:

- the second callback waits for the first callback's turn to end;
- the first callback waits for `respondToInterrupts` to return;
- `respondToInterrupts` waits for the second callback.

Nothing moves, and no test in the plan would catch it. Test 14 only checks two calls from different callers, one after the other.

**Fix:** the handler calls the callback and doesn't wait for it. It catches both an exception and a rejected promise, and either one counts as "a callback that throws" (test 11). `respondToInterrupts` returns `pausedAgain` as soon as the new entry is stored. State this in "The rules". Add a case to test 14 in which a tool raises two interrupts in a row, both answered at the prompt.

### 2. Say how the compiler's node is built and how it imports its helper

The plan writes the node as Agency text, starting with `import { invokeLearnedFunction } from "agency-lang/runtime"`. It says the pass is written "the way `liftCallbacks.ts` adds its `__cb_` functions". Three things should be stated outright.

**The node is built as a tree, never parsed from text.** The parser refuses every `__` name (`docs/dev/language/reserved-names.md`, "Agency text the compiler writes"). If someone builds this by parsing the text in the plan, the parser refuses `__callOffered`. The plan should say: built as AST nodes, as `liftCallbacks.ts` builds them, and the text in the plan only shows what the tree means.

**The helper's import needs a name the program can't take.** An import of `invokeLearnedFunction` puts that name in the program's own scope. A program that defines or imports something called `invokeLearnedFunction` would then clash with it. Give the import a `__` alias, such as `__invokeLearnedFunction`. The parser never sees the alias, so this is allowed.

**Check which import works under `--agency-only`.** That mode allows only Agency source and `std::` imports (`docs/dev/cli/test-cli-sandbox.md`). `agency-lang/runtime` is neither. Whether the added import gets refused depends on whether `validateClosure` reads the program before or after this pass, and the plan doesn't say. Importing `_invokeLearned` from `std::agency` avoids the question, and it's exactly what the experiment ran. Either way, add a test that a program with `public node tools` compiles under `--agency-only`.

**The pass has two call sites.** `liftCallbackBlocks` is called in `lib/compiler/prepareProgram.ts:261` and in `lib/compiler/buildSession.ts:468`. The new pass must run in both places, right after `liftCallbackBlocks`. It also has to run after the reserved-name check, which happens in the parser, so this ordering comes for free. Name both files in the plan.

### 3. A program compiled before this change has no `__callOffered`

`createAgentHandler` already refuses a file "compiled before agents could be served" and tells the user to recompile (`RECOMPILE` in `createAgentHandler.ts`). A file compiled after PR #1619 but before this change passes that check, and then has no `__callOffered` node. Every Call would fail at run time with an unknown node.

**Fix:** `createAgentHandler` also checks for the new node and for `__respondToInterruptsForServe`, and refuses with the same "Recompile it" message. `AgentProgram` gains a `respondToInterrupts` field, next to the removal of `runFunction` that the plan already describes. The check needs a way to see that the node exists. One option is a second compiled list next to `__publicNodes`. Another is to bump a version number that the compiled file carries. Pick one in the plan, and add a test that loads a file without the node.

## Smaller points

### 4. What the caller gets when the handler's own limit passes

The plan says the handler's timer removes the entry. It doesn't say what reply goes to the open request at that moment. Usually the caller has already given up, because both limits are 290 seconds. But an app that passes no signal still has an open request when the timer fires. Say which reply it gets. "The call was not approved." fits, because nobody approved it.

### 5. A tool can run after its caller gave up

Suppose the owner approves at 289 seconds. The tool runs, and the caller's limit passes while the tool is still running. The caller gets a time-out failure, and the tool's work happened anyway. If the calling model tries again, the tool runs twice. This comes with any limit, and this plan doesn't need to fix it. The guide page should say it in one sentence: a call that timed out may still have run. The dev doc says the same thing today about a run restored to before a call returned.

### 6. The `--interactive` queue should skip a caller that already left

A caller that gives up while its prompt is on screen keeps the prompt, as the plan says. But the queue can also hold prompts that haven't been shown yet. If their callers have left, the owner would answer a series of dead prompts, one after another. Before showing a queued prompt, check that its entry still exists, and skip it if it doesn't. Add one line about this to the `--interactive` section.

### 7. Test 15 is weak

"`CALL_LIMIT_MS` is below 300 seconds" fails only when someone raises the number. That's its purpose, so keep it. The comment on the constant does the real work: it should name the `fetch` header limit, and give the Node version and the error code (`UND_ERR_HEADERS_TIMEOUT`) from the measurement. A later reader can then check whether the limit has changed.

### 8. The plan's first line

"The review … is applied; each change names its finding" is useful while the owner reviews the plan, but it isn't part of the plan. It's fine to keep for this review round. Remove it, along with the "(finding N)" tags, before the plan is approved, so the plan reads on its own.

## Summary

1. Don't wait on the callback, and add a test where a tool pauses twice at the prompt.
2. Build the node as a tree, import its helper under a `__` alias, check `--agency-only`, and name both call sites.
3. Refuse a program compiled without the node, and add `respondToInterrupts` to `AgentProgram`.
4. Then the small points: the reply when the handler's timer fires, a sentence in the guide about a call that timed out, skipping prompts whose caller left, the comment on `CALL_LIMIT_MS`, and the finding tags.
