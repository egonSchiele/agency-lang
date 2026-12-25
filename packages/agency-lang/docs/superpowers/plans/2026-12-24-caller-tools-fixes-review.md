# Review: Caller tools: fixes before release

Plan reviewed: `docs/superpowers/plans/2026-12-24-caller-tools-fixes.md`. I checked it against the code at `dfa83933d` and the tags on main.

The three fixes are correct and the right size. The schema comparison and the body sizing are diagnosed precisely. Most of what is below adds to them. The one finding that changes the plan is the first: the release this plan says it comes before has already gone out.

## 1. Caller tools shipped in v0.61.0. Rewrite the release section.

The tag `v0.61.0` (`0d2ba188a`, Dec 25) contains `0805484c2`. Its CHANGELOG already has a "Caller tools" section that covers the lending effect `std::connectWithCallerTools`, the `propagate` rule for `std::callerTool`, and the 100-paused-run default with `pausedRunLimit`. The "Some paused runs can't be resumed" note about return schemas is under Breaking. The worktree's CHANGELOG still starts at v0.60.1 because the plan is based on `dfa83933d`, one commit before the release (`e39f0a412` came after it).

So:

- **Rebase onto main (v0.61.0) before starting.** `e39f0a412` freezes `AgencyFunction` and its prototype under `--agency-only`. The `isBranded` checks in `lentFunctions` and `_callerToolFor` depend on that, so the new tests should run on top of it.
- **Change §5's changelog bullet.** The feature's entry already exists, and the plan says not to edit a published release. The next entry should list the fixes. Two of them are security fixes in a published release, so say so: an agent could have a lent function run twice by asking again under the same ID, and a checked `callerTool` lookup accepted a tool whose property types didn't match. Users of a checked lookup need to know their check was weaker than documented.
- **Decide whether this is a patch release.** "Coordinate the eventual package release with other changes since 0.60.1" no longer applies. The base is now 0.61.0, and these fixes probably deserve a 0.61.1 rather than waiting for the next feature release. That is the owner's call, but the plan should ask it.
- Update the header: "Based on `dfa83933d`" and "fixes before release".

## 2. Add a checkpoint-compatibility note

The plan says "No change to the wire format, base protocol version or existing pause lifetime." That is true, but it leaves out checkpoints. Two of the fixes change compiled stdlib code that paused runs sit inside:

- §1 adds locals (the fixed call ID and the list of IDs already seen) and a new statement to `_callAgentTool`'s loop. On 0.61.0, a run paused there can be waiting on the `std::agentCall` approval or on an interrupt inside a lent function. After the upgrade it will either be refused or desync. Say which, and test it.
- §4 changes the signatures of `connectTo` and `connectByName`. `askAgent` goes through `sendTo` → `connectTo`. A run paused on its connect approval has `connectTo` on the stack, so "Do not change `askAgent`" doesn't cover this: its saved stack changes anyway.

Add both to the new changelog entry, in the wording of the existing "Some paused runs can't be resumed after upgrading" line.

## 3. Limit the length of a request ID. This connects §1 and §3.

`callerToolRequestSchema.id` is `z.string().min(1)`, with no maximum. The other agent picks it. That causes two problems the plan doesn't address:

- **§1 stores up to 1,000 of these IDs in the Agency frame**, so they go into every checkpoint of the call. With no limit on length, one agent can make another agent's checkpoints very large.
- **§3's "IDs and minimal answers alone exceed the limit" case** is only reachable because IDs are unbounded. As planned, the caller finds out after it has already run the functions, and then has to report an answer it can't send.

Real IDs are interrupt IDs, which are 21-character nanoids (`lib/runtime/interrupts.ts:181`, `:825`). Add a length limit, say 128 characters, to the round check that §1 already adds before the fork. Reject an over-long ID there and run nothing. Then 64 IDs plus minimal failures always fit in 8 MiB, the "impossible budget" branch becomes an internal assertion, and the stored list has a fixed maximum size. Do the same for `request.tool` in refusals: `_callerToolFor`'s "This program lends no tool named ${request.tool}" sends the other agent's string back unbounded. Shorten it, or leave the name out.

## 4. Show that a real server never repeats an ID across rounds

Rejecting an ID used in an earlier round is safe only if the serving side never legitimately raises the same interrupt ID twice in one call. I checked: each raise gets a new nanoid. The only ID that persists is a guard trip's (`guardTripInterrupt.ts:129`), which is not `std::callerTool`. The server also answers every interrupt of a pause together (`responsesInOrder`), so an unanswered branch is never raised again. Write this in the plan, since the decision depends on it.

The scripted tests in §1 can't show it, because the script picks the IDs. Add one case to the real-server integration test: a served program that calls the same lent tool in a loop for at least two rounds, including once from a fork branch. v0.61.0 fixed "An interrupt in a loop now asks in every round", and a regression there would come back as a repeated ID. With this change, that regression would fail every such call. The test catches it as a test failure first.

## 5. §1: describe how the loop is written

"Save the new list at a completed Agency step before the `fork`" is right, but how it is written is what makes resume work. Write the loop body in the plan:

```agency
seen = try _checkCallerToolRound(connectionId, pinnedCall, seen, step)?
const answers = fork(requests, shared: true) as request { ... }
step = try _answerCallerTools(connectionId, pinnedCall, answers)?
```

The check and the assignment are one statement. On resume, that statement has completed, so it is skipped and the round is not checked against itself. The check returns an Agency `Result`, so use `?` rather than a throw. Say that `pinnedCall` is set once, from the first reply that asks for tools (`_startCallerToolCall`). Say too that a rejected round leaves the other agent's run paused until a newer paused run takes its place, as `_checkCallerToolCount` already does.

## 6. §2: list the schema keywords

The fix is correct: `comparable` drops property names such as `title` and `description`, so `{title: string}` matches `{title: number}`. Two things to settle in the plan, not during the build:

- Put the traversal table in one constant: which keywords hold a dictionary of schemas (`properties`, `$defs`, `patternProperties`, `dependentSchemas`), a list of schemas (`anyOf`, `oneOf`, `allOf`, `prefixItems`), and a single schema (`items`, `additionalProperties` when it is an object, `not`, `if`/`then`/`else`, `contains`, `propertyNames`, `unevaluatedProperties`). Under "keep unknown keywords intact", any keyword missing from this list keeps its annotations, which causes a false mismatch. That direction is safe, but it should be a choice made on purpose. Base the list on what `z.toJSONSchema` actually emits, and add a test that compares an Agency type with a function that has the same shape, to catch anything missing.
- The note that `enum` order is not sorted is consistent with the conservative rule. Say so, so nobody "fixes" it later.

## 7. §4: connectByName's docstring

`connect`'s docstring says `@param callerTools - Leave this out. Only a program can lend functions.` That docstring becomes a tool schema when `connect` is given to a model. `connectByName` is the function more likely to be given to a model, so give the new parameter the same line. A model's argument is still refused by the brand check. Since `e39f0a412` the brand check can't be forged by reassigning `isBranded`, which is a further reason to rebase first. The raises list of `connectByName` and `connectTo` already includes `std::connectWithCallerTools`, so no type changes are needed. The plan could say that.

## 8. Smaller points

- §3: say what "oversized failure message" means: over a fixed size, or the largest one once the body is over budget. The tests cover "largest entry a failure" and "all failures", so the order of the steps matters. Also say whether a failure that comes from the tool's own `failure(...)` text is shortened the same way as the runtime's refusals.
- §5 "Regenerate the `std::connect` reference from source": name the command (`make stdlib-docs` or `make doc`) and check that `stdlib/docs/stdlib/connect.md` is staged too, because `docsSkill` reads the staged copy.
- Risks: the claims about the integration config check out. `vitest.integration.config.ts` includes only `tests/integration/**`, and the default config picks up `lib/serve/agent/agentCallerTools.integration.test.ts`. No change needed.
- The links in §5 resolve, and `../specs/2026-12-24-caller-tools.md` is the missing spec link in the original plan. Fine as planned.
- Estimate: with §1 and §4 here added, 2¼–3 days still looks right. The ID limit makes §3 smaller.

## Summary of requested changes

1. Rebase onto v0.61.0. Rewrite §5's changelog work as a fixes entry, including the security note. Ask whether to make a patch release.
2. Add the checkpoint note for `_callAgentTool` and `connectTo`/`connectByName`, including `askAgent`, and test it.
3. Limit request ID length in the round check before running anything. Shorten echoed tool names.
4. Write down that server IDs are unique, and add a real-server test of the same tool over several rounds.
5. Write out the loop body that resumes correctly in §1.
6. Put the schema keyword table in §2.
7. Give `connectByName`'s new parameter the "Leave this out" docstring line.
