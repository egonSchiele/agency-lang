# Review: Bring llama-server requests in line with the MLX server

**Verdict:** The plan is sound and the right size. It finds four real gaps,
copies the MLX server's rules instead of inventing new ones, and adds one
small extension point (`reshape`) where today's rules can't express a
change to the body. One step breaks an existing test as written (finding
1). Three edge cases need one line each in the plan (findings 2 to 4).
Everything else is minor.

I checked the claims against the code in this worktree (`requestRules.ts`,
`llamaServerRules.ts`, `llamaServer.ts`, `mlxServer.ts`, `localServe.ts`,
`vlmChat.ts`, `localDefaults.ts`, `mlxChatServer.py`) and against the
installed `llama-server` (build 12359, b1b770d90).

## What checks out

- **The budget rule is a faithful copy.** `thinkingBudgetWithin` matches
  `answer_reserve` and `limits_for` in `mlxChatServer.py:282-310`. Every
  row of the plan's table checks out: 3000 gives 1500; 300 gives 44
  (300 - 256); a requested 5000 in 3000 gives 2625; 16384 gives 8192.
- **`reasoningEffort` really does nothing for GGUF today.**
  `mlxThinkingAttributes` (`lib/runtime/localDefaults.ts:126`) turns both
  `thinking.budgetTokens` and an effort level into `reasoning_budget`, and
  `LLAMA_SERVER_RULES` drops that field. So renaming it in `moved` fixes
  both, as the plan says.
- **`--reasoning-budget N` exists in this build** with arbitrary N.
  `llama-server --help` says "-1 for unrestricted, 0 for immediate end,
  N>0 for token budget". So Task 5's flag will not stop the server from
  starting. `-n` defaults to -1 ("infinity"), which confirms item 4.
- **`withOneSystemMessage` and `withoutSchemaWhenToolsAllowed` match the
  Python.** That includes the "at most one, and it is first" early return
  (`one_system_message`, line 1428) and `not tools or tool_choice ==
  "none"` (line 127). A `tool_choice` object (`{ type: "function", … }`)
  is not `"none"`, so it drops the schema in both versions. That's correct.
- **The live test goes through the front door** (`serve()` in
  `llamaServer.live.test.ts`), so the new live cases exercise the rules,
  not just `llama-server`.
- **`launch.settings.maxTokens` is a `number`**, so Task 5 always has a
  value to pass to `-n`.

## Findings

### 1. Swapping the door's order breaks an existing test and changes mlx-vlm behaviour (must fix)

The plan says capping before the rules "changes nothing" for other
models. It changes one thing, and a test pins that thing down on purpose.

`lib/cli/mlxServer.test.ts:605`:

```ts
it("refuses conflicting token limits before capping or forwarding", async () => {
  const response = await send({ max_completion_tokens: 100, max_tokens: 200 });
  expect(response.status).toBe(400);
  // "Conflicting fields max_completion_tokens and max_tokens."
```

That door is capped at 20 (`startDoor(…, 20)` at line 545). Today the
rules see 100 and 200, `moveFields` finds a conflict, and the request is
refused. After the swap, `capMaxTokens` turns both into 20 first, so the
values match, the move goes through, and the request is forwarded with a
200. The test fails. The test at line 752 (`max_tokens: 5,
max_completion_tokens: 6`) still passes, because both values are below
the cap.

There are two ways to fix it:

- **(Recommended) Keep the swap, and rewrite the test to match.** Two
  conflicting lengths that are both over the cap mean the same reply
  after capping, so accepting them is harmless. The change is one test,
  but the plan must say so. The current test name ("before capping")
  shows that someone chose this order deliberately.
- **Give the rules the cap instead of swapping.**
  `applyRequestRules(rules, request, maxTokens)` would cap after the moves
  and before `reshape`. Conflicts are then still refused on the raw
  values. This changes the function's signature, and the
  `plan.rules === null` path still needs its own `capMaxTokens` call. It
  also covers the plan's fallback ("the door has to tell the rules the
  server's `--max-tokens`") if the live check fails.

Either way, Task 1 should name `mlxServer.test.ts:605` and say what
happens to it.

### 2. Which length field wins when a request sends both? (should fix)

`withThinkingBudget` reads "the first of `REPLY_LENGTH_FIELDS` the
request sets", which is `max_tokens`, then `max_completion_tokens`.
Nothing shows that `llama-server` uses the same order. mlx_lm reads
`max_completion_tokens` first, the opposite. Suppose a request sends
`max_tokens: 3000, max_completion_tokens: 300` and `llama-server` honours
the 300. The budget is then set to 1500, larger than the whole reply,
which is exactly the empty-answer case this change exists to prevent.

The simplest fix: give `LLAMA_SERVER_RULES` the same move mlx-vlm has,
`{ from: "max_completion_tokens", to: "max_tokens" }`. Then:

- a request that sends both with different values is refused, as it
  already is for mlx-vlm;
- only `max_tokens` reaches `llama-server`, which reads it (it is the
  older OpenAI name);
- `withThinkingBudget` reads one field, and `REPLY_LENGTH_FIELDS` is only
  needed by `capMaxTokens`. It could then stay as it is, which drops a
  piece of Task 1.

### 3. A length that is not a positive number gives "no limit" (should fix)

`withThinkingBudget` step 2 should take the length only when it is a
whole number above 0, and otherwise treat the request as naming no
length. As written:

- `max_tokens: null` (some OpenAI clients send it) counts as set.
  JavaScript turns `null` into 0 in the arithmetic, so the budget comes
  out as 0. To `llama-server`, 0 means "end thinking immediately", so
  thinking is turned off without a word.
- `max_tokens: -1`, which is `llama-server`'s own spelling of "no limit",
  gives `thinkingBudgetWithin(-1, null)`: `half` is `-1`, `most` is `0`,
  and `Math.min(-1, 0)` is `-1`. That sends `thinking_budget_tokens: -1`,
  which also means "no limit". This is the one value step 1 refuses to
  accept from a client.

Task 4's "never below 0" test should use a negative length, not only a
large requested budget, because the negative length is the case that
actually goes below 0. Clamp `half` (or the result) at 0.

The same `max_tokens: -1` also gets past item 4's fix: `capMaxTokens`
caps only values above the limit, so -1 passes through and the reply has
no length limit. It is one more condition in `capMaxTokens` (a
non-positive number is capped to the limit too). It is a corner case, so
either fix it here or list it under "Not in this change". Don't leave it
unmentioned, since item 4 says this hole is closed.

### 4. The live tests and the default model (should fix)

- **Test 2** ("a 200 that is not held to the schema") needs a concrete
  check: a `tool_calls` entry in the reply. "Not held to the schema" is
  hard to assert any other way.
- **Test 3** needs a number for "stays short". Without a budget the door
  would send 1000 (half of 2000), so something like "under 400 characters
  of `reasoning_content`" is a clear pass/fail. Send `reasoning_budget:
  32`, not `thinking_budget_tokens: 32`. That is the field Agency
  actually sends, so the test covers the rename as well as the override.
- **With the default `smollm2-135m`**, test 3 passes without checking
  anything (no thinking, so the reasoning is always short), and test 2
  may fail because a 135M model may not call the tool. A comment at the
  top won't stop someone from reading a green run as proof. Skip these
  two with `it.skipIf(model === "smollm2-135m")`, or mark them in their
  names.
- **`beforeAll` has a 120-second timeout.** Loading a 111 GB model may
  take longer. Raise it for this run, or note it in "How it is checked".
- The header comment's "It checks what the spec lists as not checked yet"
  should list the three new cases too.

### 5. The system-message merge empties the prompt cache on every call (note, no change needed)

`llm(…, { memory: true })` adds a different "Relevant context from
memory" message on each call. After the merge, that text sits at the
front of the system message. The start of the prompt therefore changes
on every request. `llama-server` (one slot, `-np 1`) then has to
re-process the whole conversation each turn, instead of reusing its
cache for everything before the newest message. On a 30,000-token agent
thread with a 111 GB model, that is slow.

The MLX server behaves the same way, so this keeps parity with it, and
fixing a 500 is clearly worth it. But this cost explains why a GGUF agent
session may feel slower than the request count suggests. It belongs in
the "Not in this change" list or in the doc's request-rule paragraph, not
in this change.

## Nits

- `requestRules.ts` has its own `isObject` (line 21), which is identical
  to `isPlainObject`. The plan has the new functions use `isPlainObject`.
  Replacing the local copy in Task 1 avoids leaving two versions in the
  same pair of files.
- Step 1's refusal says "reasoning_budget must be…" even when the client
  sent `thinking_budget_tokens` itself. Naming the field the client sent
  would be clearer. The MLX server only ever sees one name, so its message
  doesn't need to make that choice.
- `withOneSystemMessage` builds a new system message with only `role` and
  `content`, so any other field on the original system messages is lost.
  That matches the Python. Add one line to the docstring so nobody "fixes"
  it in one copy only.
- "Each reads a different part of the body, so their order does not
  matter": `withThinkingBudget` and `withoutSchemaWhenToolsAllowed` both
  read the top-level body. They read different fields, so the claim holds,
  but "different fields" is the more accurate wording.
- Task 6 updates the `stopsOnClose` comment. `llamaServerArgs`'s docstring
  also says "Revisit both once the live check has run". Update that line
  in Task 5, since the live check has now run.
