# Review: Leave a hidden tool out of a request that does not offer it

Plan: `docs/superpowers/plans/2026-12-13-leave-out-unoffered-hidden-tools.md`

## Verdict

The plan is sound and ready to build once the points below are fixed. Its main claims hold against the code. None of the findings changes the design. One finding corrects the reason the plan gives for rule 2. The others name comments and doc lines the plan should also change, and one makes the live check stronger.

## What I checked, and found correct

- **smoltalk drops an undeclared name from the switch messages.** `withToolSwitches` in smoltalk 0.22.0's Anthropic client passes `toolPlan.hidden`, which is the `hiddenTools` Agency sends, to `changeForDeclared`. A switch message whose every name is dropped is left out entirely. So a tool left out of `hiddenTools` is invisible to the model, as the plan says.
- **Rule 1 is required.** smoltalk's `planTools` puts an offered tool at the front unless it is in `hiddenTools`. If the plan left out an offered tool that is on, that tool would move to the front of the request and the cache would miss. Rule 1 prevents that.
- **`nextToolChange` has no other caller.** Only `lib/runtime/hiddenTools.test.ts` imports it.
- **`hiddenToolNames()` still sees the whole catalog.** `recordToolCall` in `prompt.ts` (line 920) records `hiddenCatalog.definitions`, which the plan does not change.
- **The round cap is not affected.** At the cap the request offers no tools, so `planTools` finds no front tool and sends the request in plain mode, which ignores the catalog and every switch. That is true today too, so leaving tools out at the cap changes nothing.
- **Older threads still work.** `shownToolNames` keeps applying `removed`, so a switch off saved by 0.56.2 still means off, and test 5 covers it.
- **Tests 7 and 8 exist under the names the plan gives** (`prompt.hiddenTools.test.ts` lines 92 and 263). The other loop tests, such as the compaction ones at lines 118 and 245, still hold under the new rule.

## Findings

### 1. The reason given for rule 2 contradicts the spec's own measurements (medium)

The plan says rule 2 keeps never-switched-on tools declared "so the list of tools at the top of the request does not change when one of them is offered later." That suggests any change to the hidden list misses the cache. The spec measured the opposite (`docs/superpowers/specs/2026-12-12-hidden-tools-design.md`, lines 142 to 144):

| Test | Result |
|---|---|
| The hidden list grows from 12 tools to 24 between requests | The cache was read in full |
| The hidden list changes to a different 12 tools | The cache was read in full |
| The hidden list goes from 12 tools to none | The cache missed |

The plan's own change depends on this: request 2 sends a different hidden list from request 1, and request 3 reads the cache anyway.

So the reason for rule 2 is narrower. A hidden list that changes keeps the cache. A hidden list that becomes empty misses it, because smoltalk then sends the request in plain mode with no hidden tools at all. Without rule 2, the hidden list would be only the catalog tools a call offers. An agent that has not offered a catalog tool yet would send no hidden list, and its first catalog tool would move the request from plain mode to hidden mode and miss the cache. Rule 2 keeps the hidden list from being empty.

**Fix:** rewrite "Why rule 2 keeps the tools that were never switched on" with this reason and the three measured rows. Put the same reason in `tool-lists.md` when the docs are updated. A reader who trusts the current wording would believe that any change to the hidden list costs a cache miss, and might then argue against the plan's own request 2.

Add one sentence to the plan about this case. If every catalog tool is on and a call offers none of them, the declared list is empty and the request goes in plain mode. For a handoff that costs nothing extra, because the handoff already reads the chat once.

### 2. Comments and doc lines that the change makes wrong are not listed (low)

The plan lists the doc sections it rewrites, but these also describe the old rule and will be wrong after the change:

- `lib/runtime/hiddenTools.ts`, the module comment: "Before each request the loop makes the thread's switched-on tools match the request". After the change, the loop only switches tools on.
- `lib/runtime/hiddenTools.ts`, the docstring of `syncShownTools`: "Make the thread's switched-on tools match this request". The plan's new code block leaves the docstring out, so the builder may keep the old one.
- `lib/runtime/prompt.ts` lines 575 to 578: the comment says the request skips the switch when nothing is offered because "a 'switch everything off' would stay in the thread for the next call to undo." `syncShownTools` can no longer switch anything off. With no offered names it returns false by itself, so the guard `offeredNames.length > 0` (and `catalogNames.length > 0`) no longer does anything. Either remove the guard and the comment, or rewrite the comment so it gives a reason that is still true.
- `docs/dev/runtime/tool-lists.md`, the bullet "A request that offers nothing records nothing": its reason is the same "switch everything off" sentence.

**Fix:** add these four to the plan's Code and Docs sections.

### 3. The order of the two calls in `sendRequest` does not matter (nit)

The plan says the `declaredHiddenTools` call "comes after `syncShownTools`, so a tool switched on by this request counts as on." Every tool this request switches on is also offered, and rule 1 keeps every offered tool. So the result is the same in either order. The sentence suggests an ordering constraint that does not exist, and a later reader may preserve the order for no reason. Either delete the sentence or say that the order does not matter.

### 4. Make the live check cover a call to the left-out tool (low)

After the change, the coder's request can hold an earlier call to the coordinator's hidden tool, and that request no longer declares the tool at all. Today it declares it and switches it off. I expect Anthropic to accept the request. Handoffs already send calls to tools the request does not declare, such as the coordinator's call to `codeAgent`, and the spec measured that a call to a hidden tool that was never switched on is accepted. But no test sends exactly this request.

**Fix:** in the live check, have the caller's first turn actually call the hidden tool, so the handoff's request carries that call. It costs nothing extra and closes the gap.

## Nothing else to raise

The Perry note, the release timing (waiting for the next release that goes out anyway), and the "Not in this plan" section (issue #1650) are all fine as written.
