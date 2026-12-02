# Bring llama-server requests in line with the MLX server: implementation plan

**Goal:** A GGUF chat model served by `agency local serve` (through
`llama-server`) gets the same request handling an MLX model gets from
`mlxChatServer.py`, in four places where today it does not.

All paths below are relative to `packages/agency-lang/`.

## Why

Qwen 3.8 Flash Next, served from GGUF with `agency local serve`, fails some
requests with:

```
Error: Jinja Exception: System message must be at the beginning.
```

Looking into it turned up four differences between the two chat routes.
Each was checked against a running server: `llama-server` build 12359
(commit b1b770d90), model `unsloth/Qwen3.8-Flash-Next-GGUF:UD-Q4_K_XL`,
behind the front door.

### 1. A system message after the first one is refused

`mlxChatServer.py` merges every system message into one at the front
(`one_system_message`). The llama-server route sends the messages as they
are, and the Qwen 3.8 template refuses a request whose system message is
not first. This request gets a 500 with the error above:

```
system: "Be brief."
user: "hi"
assistant: "Hello."
system: "Answer in French."
user: "how are you"
```

Agency programs send requests like this. A stdlib agent pushes its persona
with `systemMessage(systemPrompt, expires: "llmCall")`, a `handoff def`
continues its caller's thread, and `llm(…, { memory: true })` adds a
"Relevant context from memory" system message after the conversation so
far. Ternary Bonsai 2.5's template refuses the same requests; the SWE-bench
runs worked around it with a proxy (`~/bench-agency/fold-system-proxy.py`).

### 2. A schema sent with tools stops every tool call

When a request has tools and a `response_format`, the MLX server leaves
the schema unenforced, because a tool call is not JSON
(`schema_can_be_enforced`). `llama-server` enforces it, so the model
cannot call a tool. Asked to set a tea timer, with a `setTimer` tool and
the schema `{ done: boolean }`, Flash Next answered `{"done": false}` and
called nothing.

This is rare. smoltalk sends a typed call with tools as two requests, the
tools first and then the schema with `tool_choice: "none"`
(`structuredAfterTools.js`), and `llama-server` holds that second reply to
the schema. Only a streamed call, or one with `separateFromTools: false`,
sends both at once, and no stdlib agent does either. It is in this change
because it is about ten lines, and when it does happen no tool call can
get through.

### 3. Nothing limits thinking

The MLX server limits thinking to half of the reply's `max_tokens` unless
the request names a budget, and keeps at least an eighth of the reply (and
never less than 256 tokens) for the answer (`limits_for`, `answer_reserve`).
`LLAMA_SERVER_RULES` drops `reasoning_budget`, because nobody had checked
whether `llama-server` reads a budget per request.

It does, under the name `thinking_budget_tokens`. On a hard maths prompt
with `max_tokens: 3000`:

| Request | Thinking | Answer |
|---|---|---|
| no budget | all 3,000 tokens (7,512 characters) | empty, `finish_reason: "length"` |
| `thinking_budget_tokens: 64` | about 50 tokens (211 characters) | a full answer |

So today `reasoningEffort: "low"` and `thinking: { budgetTokens }` do
nothing for a GGUF model, and a model can think until its reply runs out.

### 4. A request that names no length has no limit

The front door lowers a request's `max_tokens` to the server's
`--max-tokens` (`capMaxTokens`), but leaves a request that names no length
alone, because mlx_lm then uses its own `--max-tokens` flag.
`llamaServerArgs` passes no length, and `llama-server`'s default is
`-n -1`, no limit. So that request can run until the context is full.

This is the usual case, not a corner: smoltalk sends
`max_completion_tokens` only when the call sets `maxTokens`, and most
Agency calls do not. (`llama-server` does read `max_completion_tokens`: a
request for 20 tokens stopped at 20.)

### Already the same

These were checked too and need no change: tool-call parsing (two calls in
one reply; a parameter that may be a number or null arrived as `4.5`), a
schema with no tools, `enable_thinking: false`, and stopping when the
client leaves (the slot was idle three seconds after a non-streamed request
was given up on).

## The design

Two places change: what the front door does to a request (items 1 to 3,
for a request that names a length), and the flags `llama-server` starts
with (item 4, and item 3 for a request that names no length).

### A `reshape` step in the request rules

The rules today check a request, drop fields, and rename fields, each
stated as data and applied by `applyRequestRules`. Items 1 to 3 need to
change the body itself. Add one more field in the same style: a list of
steps, each a function from a body to a new body or a refusal.

```ts
// lib/cli/requestRules.ts

/** One change to a request's body, or a refusal of it. */
export type Reshape = (body: Record<string, unknown>) => Prepared;

export type RequestRules = {
  routes: AllowedRoute[];
  parts: Record<string, PartCheck>;
  moved: FieldMove[];
  refused: string[];
  dropped?: string[];
  /** Run last, in order, on a body that passed every other rule. The
   *  first refusal stops them. */
  reshape?: Reshape[];
};
```

`applyRequestRules` runs the steps on the body the other rules produced,
in one loop. Its signature does not change. A rule set adds a change by
adding a function to its list; nothing else is edited.

`requestRules.ts` has its own `isObject`, identical to the shared
`isPlainObject` (`lib/utils/isPlainObject.ts`). Replace it with the shared
one, which the new functions use too.

### The front door caps first, then applies the rules

Today `startFrontDoor` (`lib/cli/mlxServer.ts`) applies the rules, then
calls `capMaxTokens` on the forwarded body. Swap them: cap the parsed body,
apply the rules to the capped body, and forward what the rules return. The
budget then reads the length the model will really get.

```ts
const capped = capMaxTokens(parsed, maxTokens);
const prepared =
  plan.rules === null
    ? { body: capped }
    : applyRequestRules(plan.rules, { method, path, body: capped });
// ...
const upstreamBody = { ...prepared.body, model: plan.upstreamModel };
forward(req, res, held, Buffer.from(JSON.stringify(upstreamBody)), entry, (reply) => {
  // ...as today
});
```

This reaches every model the server runs, not only GGUF ones. It changes
one thing for them. mlx-vlm's rules rename `max_completion_tokens` to
`max_tokens` and refuse a request that sends both with different values.
Today the rules see the values before capping. After the swap they see
them capped, so two different lengths that are both over the cap become
equal and the request goes through. Both mean the same reply after
capping, so accepting them is harmless. The test that pins the old order,
"refuses conflicting token limits before capping or forwarding"
(`lib/cli/mlxServer.test.ts`, near line 605: 100 and 200 against a cap of
20), changes to send two different lengths under the cap, which are still
refused. A new test beside it sends 100 and 200 and expects them accepted
and forwarded as 20.

`capMaxTokens` also caps a length of 0 or less to the limit. Today it
caps only values above the limit, so `max_tokens: -1` (`llama-server`'s
own way of saying "no limit") passes through and the reply has no limit,
which item 4 is meant to rule out. A request that sends no length, or a
non-number such as `null`, is left alone as before.

### One budget rule, used in two places

The MLX server's budget rule, as one function, so the request path and the
startup flag cannot drift apart:

```ts
// lib/cli/llamaServerRules.ts

/** At least this many tokens of a reply are kept for the answer
 *  (`answer_reserve` in mlxChatServer.py). */
const ANSWER_RESERVE_MIN_TOKENS = 256;
/** And at least this share of the reply: one eighth. */
const ANSWER_RESERVE_DIVISOR = 8;

/** The thinking budget for a reply of `length` tokens: `requested`, else
 *  half the reply, and never so much that the answer has less than its
 *  reserve. A copy of `limits_for` in mlxChatServer.py. */
export function thinkingBudgetWithin(length: number, requested: number | null): number {
  const share = Math.floor(length / ANSWER_RESERVE_DIVISOR);
  const reserve = Math.max(ANSWER_RESERVE_MIN_TOKENS, share);
  const most = Math.max(0, length - reserve);
  const half = Math.floor(length / 2);
  return Math.max(0, Math.min(requested ?? half, most));
}
```

The outer `Math.max(0, …)` matters: to `llama-server`, -1 means "no
limit", so the function must never return a negative number, whatever
it is given.

### The llama-server rules

```ts
export const LLAMA_SERVER_RULES: RequestRules = {
  routes: [{ method: "POST", path: "/v1/chat/completions" }],
  parts: { text: anyPart },
  moved: [
    { from: "max_completion_tokens", to: "max_tokens" },
    { from: "reasoning_budget", to: "thinking_budget_tokens" },
  ],
  refused: [],
  dropped: ["hedge_limit", "repeat_limit", "limit_answers"],
  reshape: [withThinkingBudget, withOneSystemMessage, withoutSchemaWhenToolsAllowed],
};
```

Both renames copy mlx-vlm's rules. `moveFields` already refuses a request
that sends both names of a field with different values.

Renaming `max_completion_tokens` to `max_tokens` leaves one length field.
Without it, a request that sent `max_tokens: 3000` and
`max_completion_tokens: 300` would get a budget computed from one while
`llama-server` might honour the other: a 1,500-token budget in a 300-token
reply is the empty answer this change exists to prevent. `llama-server`
reads `max_tokens`, the older OpenAI name.

Three exported `Reshape` functions, each pure and tested on its own. Each
reads different fields of the body, so their order does not matter. They
check for objects with `isPlainObject`.

**`withOneSystemMessage(body)`**, a copy of `one_system_message`:

- Return the body unchanged when there is at most one system message and
  it (if any) is first.
- Otherwise join every system message's text with a blank line, in order,
  into one system message at the front. Content given as an array of parts
  contributes its `text` parts, joined with nothing between them. Empty
  texts are skipped.
- Every other message keeps its order.
- The merged message has only `role` and `content`; other fields on the
  original system messages are dropped. The Python does the same, and the
  docstring says so, so nobody changes one copy only.

```ts
withOneSystemMessage({ messages: [
  { role: "system", content: "Be brief." },
  { role: "user", content: "hi" },
  { role: "system", content: "Answer in French." },
]}).messages
// [
//   { role: "system", content: "Be brief.\n\nAnswer in French." },
//   { role: "user", content: "hi" },
// ]
```

**`withoutSchemaWhenToolsAllowed(body)`**, a copy of
`schema_can_be_enforced`'s rule. When `tools` is a non-empty array and
`tool_choice` is not `"none"`, return the body without `response_format`.
Otherwise return it unchanged. The MLX server writes a warning to its log
when it leaves a schema unenforced; the rules have no logger, and the
caller already checks the reply against its schema, so this does not
warn.

**`withThinkingBudget(body)`**:

1. If `thinking_budget_tokens` is present and is not a whole number of 0
   or more, refuse with 400: "The thinking budget (reasoning_budget or
   thinking_budget_tokens) must be a whole number, 0 or more." Both names
   are given because the rename has already run, so the step cannot tell
   which one the client sent. A negative number would mean "no limit" to
   `llama-server`.
2. The reply's length is `max_tokens`, if it is a whole number above 0.
   Otherwise (missing, `null`, 0, negative, or not a number) return the
   body unchanged: `llama-server` applies its startup budget (below).
   Without this, `max_tokens: null` would count as 0 in the arithmetic and
   turn thinking off without a word.
3. Return the body with `thinking_budget_tokens` set to
   `thinkingBudgetWithin(length, thinking_budget_tokens ?? null)`.

A request with thinking turned off gets a budget too, as it does from the
MLX server (`limits_for` does not look at the thinking switch). There is
no thinking for it to limit, so it changes nothing.

Examples, with a server `--max-tokens` of 16384:

| Request | What `llama-server` uses |
|---|---|
| `max_tokens: 3000` | 1500, sent in the request |
| `max_tokens: 3000, reasoning_budget: 64` | 64, sent |
| `max_tokens: 3000, reasoning_budget: 5000` | 2625, sent (3000 minus a 375-token reserve) |
| `max_tokens: 300` | 44, sent (300 minus the 256-token minimum) |
| `max_tokens: 30000` | 8192, sent (the door capped the length to 16384 first) |
| no length | 8192, its startup `--reasoning-budget` |

### Two startup flags

`llamaServerArgs({ file, port, maxTokens })` adds:

- `-n <maxTokens>`, the reply length for a request that names none;
- `--reasoning-budget <thinkingBudgetWithin(maxTokens, null)>`, the
  thinking budget for that request.

The `llama-server` runtime in `CHAT_RUNTIMES` (`lib/cli/localServe.ts`)
passes `launch.settings.maxTokens`, as mlx-vlm's does.

This design rests on one thing not yet checked: that a request's
`thinking_budget_tokens` overrides the startup `--reasoning-budget`. Task
6's live test checks it. If it does not, the startup flag comes out, and
the door has to tell the rules the server's `--max-tokens` instead, so the
request path can set the default itself.

## Tasks

Each task is a commit. Run `pnpm run fmt:ts` on the changed `.ts` files
only, and run the named test files, saving their output to a file.

### Task 1: the `reshape` step and the door order

- `lib/cli/requestRules.ts`: add `Reshape` and the `reshape` list; run
  the steps last in `applyRequestRules`. Replace the local `isObject`
  with `isPlainObject`.
- `lib/cli/mlxServer.ts`: cap, then apply the rules, then forward
  `prepared.body` without capping again. `capMaxTokens` also caps a
  length of 0 or less.
- Tests in `lib/cli/requestRules.test.ts`:
  - The steps run after the drops and moves, and see the moved field.
  - Two steps run in order, the second seeing the first's body.
  - The first refusal is returned, and the steps after it do not run.
  - Rules without `reshape` give the same result as before.
- Tests in `lib/cli/mlxServer.test.ts`:
  - A rule's `reshape` receives the capped `max_tokens` (send 30000 to a
    door capped at 100; the rule sees 100).
  - "refuses conflicting token limits before capping or forwarding"
    (near line 605) is renamed and sends 5 and 6 under the cap of 20,
    still refused.
  - New: 100 and 200, both over the cap, are accepted and forwarded as
    `max_tokens: 20`.
  - `capMaxTokens`: -1 and 0 become the limit; `null` is left alone.

### Task 2: one system message

- `withOneSystemMessage` in `lib/cli/llamaServerRules.ts`, added to
  `LLAMA_SERVER_RULES.reshape`.
- Point `one_system_message`'s docstring in `lib/cli/mlxChatServer.py` at
  the TypeScript copy, and the TypeScript docstring at the Python one.
- Tests in `lib/cli/llamaServerRules.test.ts`, the same cases as
  `test_mlxChatServer.py`'s: a late system message moves to the front and
  joins the first; several join in order; parts are read for their text;
  one system message already first, and none at all, leave the messages as
  they were; the other messages keep their order.

### Task 3: no schema while tools may be called

- `withoutSchemaWhenToolsAllowed`, added to `LLAMA_SERVER_RULES.reshape`, with
  docstrings that name `schema_can_be_enforced` and are named by it.
- Tests: tools and a schema with no `tool_choice` loses the schema; with
  `tool_choice: "auto"` or `"required"` loses it; with `"none"` keeps it;
  no tools, or an empty tool list, keeps it.

### Task 4: the thinking budget

- `thinkingBudgetWithin` and `withThinkingBudget`. Move `reasoning_budget`
  from `dropped` to `moved`, add the `max_completion_tokens` move, and
  rewrite the comment above `LLAMA_SERVER_RULES`, which says the budget is
  dropped.
- Tests for `thinkingBudgetWithin`: half by default; a smaller request
  kept; a larger one lowered to leave the reserve; the 256-token minimum;
  0 kept as 0; a negative length gives 0, not -1.
- Replace the test "drops reasoning_budget until llama-server is shown to
  read it per request" with tests through `LLAMA_SERVER_RULES`, one per
  row of the table above that the request path covers, plus: a negative
  budget is refused with 400; no length, `max_tokens: null` and
  `max_tokens: -1` leave the budget unset; `max_completion_tokens: 3000`
  alone becomes `max_tokens: 3000` with a budget of 1500; both length
  names with different values are refused; both budget names with
  different values are refused.

### Task 5: the startup flags

- `llamaServerArgs({ file, port, maxTokens })` adds `-n` and
  `--reasoning-budget`. Update the runtime's `args`.
- Update the tests in `lib/cli/llamaServer.test.ts` that list the
  arguments, and add one: a `maxTokens` of 16384 gives `-n 16384` and
  `--reasoning-budget 8192`.
- `llamaServerArgs`'s docstring says "Revisit both once the live check
  has run". Say what the live check found instead, and why the context
  and slots stay as they are.

### Task 6: live checks and docs

- `lib/cli/llamaServer.live.test.ts`, three new cases:
  - a system message after the first user message gets a 200;
  - tools and a schema with no `tool_choice`, asking for the weather,
    get a 200 whose reply has a `tool_calls` entry;
  - a request's own budget overrides the startup one: with
    `reasoning_budget: 32` (the field Agency sends, so the rename is
    covered too) and `max_tokens: 2000`, on a prompt that makes the model
    think, `reasoning_content` is under 400 characters. With no budget the
    door would send 1000 tokens.

  The default live model, `smollm2-135m`, does not think, may not call a
  tool, and its template may accept a late system message, so the three
  cases are skipped for it (`it.skipIf(model === "smollm2-135m")`): a
  green run on it proves nothing about them. Run them with a thinking
  model whose template refuses a late system message, such as Flash Next
  or Ternary Bonsai, through `AGENCY_LLAMA_SERVER_MODEL`.

  `beforeAll`'s 120-second timeout is too short to load a 111 GB model.
  Read it from `AGENCY_LLAMA_SERVER_LOAD_MS`, default 120000.

  The header comment lists the three new cases beside the old ones.
- `docs/dev/llm/mlx-local-models.md`, "GGUF chat models on llama-server":
  - **Arguments**: add `-n` and `--reasoning-budget`.
  - **The request rule**: describe the two renames, the budget and its
    two sources, the system-message merge, and the schema rule, and say
    each copies `mlxChatServer.py`. Say that the merge puts memory's
    per-call message at the front, which defeats the prompt cache.
  - **Not checked yet**: record the build (12359, b1b770d90) and what was
    checked: it stops when a non-streamed client leaves, it honours
    `tool_choice: "none"` with `response_format`, and it reads
    `thinking_budget_tokens` per request. Leave the open points that were
    not checked (streamed hang-up, any `model` string, more slots).
- `lib/cli/localServe.ts`: in the `stopsOnClose` comment, replace "to be
  confirmed by the live check" for llama-server with what was seen.
- `docs/dev/llm/upstream-workarounds.md`, "Additions, not workarounds":
  one line saying `one_system_message` and the schema rule have
  TypeScript copies for the llama-server route.

## How it is checked

- Unit tests: `pnpm exec vitest run lib/cli/requestRules.test.ts
  lib/cli/llamaServerRules.test.ts lib/cli/llamaServer.test.ts
  lib/cli/mlxServer.test.ts`, output saved to a file.
- `make build`, then the live test against Flash Next. The test starts
  its own server, so stop the one on port 8080 first; it loads a 111 GB
  model, so you run it:

  ```
  AGENCY_LLAMA_SERVER_LIVE=1 AGENCY_LLAMA_SERVER_MODEL=qwen3.8-flash-next \
  AGENCY_LLAMA_SERVER_LOAD_MS=600000 \
    pnpm exec vitest run lib/cli/llamaServer.live.test.ts
  ```

- Then the built CLI by hand: `agency local serve qwen3.8-flash-next
  --port 8080`, and the five-message request from item 1 gets an answer
  instead of a 500.

## Not in this change

- **The loop watcher.** The MLX server also cuts a reply that keeps
  second-guessing itself or repeats a sentence (`hedge_limit`,
  `repeat_limit`). `llama-server` has nothing like it; adding one means
  reading the token stream in the front door. The thinking budget covers
  the worst case, thinking that never ends. Those fields stay dropped.
- **The serve file's `reasoningBudget` for a GGUF model.** The runtime's
  `flags` stays `[]`, so a server-wide budget other than the default is
  still refused for GGUF entries. A request's own budget covers the need.
- **The 32,768-token context.** Flash Next's SWE-bench prompts reached
  about 102,000 tokens, so a long agent session will hit this. Raising it
  costs memory up front and needs `makeRoom`'s estimate to count the
  cache; that is a separate decision.
- **The prompt cache after a merge.** `llm(…, { memory: true })` adds a
  different "Relevant context from memory" message on each call. After
  the merge, that text sits at the front of the system message, so the
  start of the prompt changes on every request and `llama-server` (one
  slot) re-reads the whole conversation each turn instead of reusing its
  cache. The MLX server behaves the same way. The doc's request-rule
  paragraph says so, since it explains why a GGUF agent session with
  memory can be slower than its request count suggests.
- **Tool calls written as text.** Ternary Bonsai sometimes writes a tool
  call as plain `<tool_call>` text that `llama-server` does not parse. The
  MLX server does not handle this either.
