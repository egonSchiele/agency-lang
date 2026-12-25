# Caller tools: fixes after v0.61.0

Caller tools shipped in v0.61.0 (`0805484c2`) with three defects: an agent can have a lent function run twice by asking again under the same id, a checked `callerTool` lookup accepts a tool whose property types differ, and an oversized answer body can still go out. This fixes them, lets `connectByName` lend functions, and corrects the documentation. Perry's manual result display can ship independently.

Approved · Based on `0d2ba188a` (v0.61.0) · Paths relative to `packages/agency-lang`. Revised after [the review](2026-12-24-caller-tools-fixes-review.md).

## Implementation outline

- **Check the whole exchange before running a round** (½–1 day, high impact). Pin the call id, reject a request id used in an earlier round, including after resume, and refuse an id over 128 characters.
- **Correct the schema comparison** (½ day, high). Keep user-defined property names and literal data when ignoring schema annotations.
- **Bound the serialized answer body** (½ day, medium). Include failures, multibyte text, ids and the outer object in the limit.
- **Allow lending through `connectByName`** (¼–½ day, medium). Reuse `connect` and its approval. Do not change `askAgent`'s arguments.
- **Verify the fixes and write the release notes** (½ day, high). Correct the guide, implementation notes and plan link. Run targeted tests against a fresh build.

Estimate: 2¼–3 engineering days, one PR. No change to the wire format, base protocol version or existing pause lifetime. Checkpoints change: see §6.

## Decisions and implementation

### 1. One set of request ids per active call

`agentClient.ts:stepOf` checks duplicates within one reply. The loop in `stdlib/connect.agency:_callAgentTool` keeps only a count across rounds. A second reply can ask for A again, or change the call id, before the next `fork`.

Keep the first asking reply's call id and a list of accepted request ids in the Agency frame. Replace `_checkCallerToolCount` with `_checkCallerToolRound(connectionId, call, seen, step)`, which returns the next list or throws the reason, as the helpers around it do. Keep the existing one-reply checks. Before forking, require the same call id, no reused id, every id at most 128 characters, and a combined count within `CALLER_TOOL_CALL_MAX`. A malformed round runs none of its functions, including its valid siblings. The other agent's paused run is left stored until a newer one takes its place, as with the count check today. The existing rules for an unknown tool or bad arguments stay per-request failures.

The loop body, where the check and the assignment are one statement:

```agency
let step = try _startCallerToolCall(connectionId, toolName, args)?
const call = step.call
let seen: string[] = []
while (!step.done) {
  seen = try _checkCallerToolRound(connectionId, call, seen, step)?
  const answers = fork(step.requests, shared: true) as request {
    return runCallerTool(connectionId, request)
  }
  step = try _answerCallerTools(connectionId, call, answers)?
}
```

A resume inside the fork skips the completed check, so a round is never checked against itself. Keep this state out of the held connection: two calls can run at once and use the same request id. The list is at most 1,000 ids of at most 128 characters, about 130 KB in the worst case. Real ids are 21-character nanoids. Do not retry lost replies or promise exactly-once delivery across a rewind. Two distinct requests with identical arguments remain valid.

Why rejecting a reused id is safe: the serving side's request id is the interrupt id, a new nanoid for each raise (`lib/runtime/interrupts.ts`). The only id that persists across a resume is a guard trip's, whose effect is never `std::callerTool`. The server answers every interrupt of a pause together (`responsesInOrder`), so no answered branch raises again under its old id.

Tests: the pure round check (A then A+B, changed call id, two valid rounds, an over-long id, the 1,000 limit). The agency-js fixture already has two real-server cases that now go through the new check: `asksPastTheLimit` (16 rounds of 64 requests to one tool, from fork branches in a loop) and `twoSteps`. If the server ever repeated an id, they would fail. `pausesInTheFunction` already resumes in a fresh process from a pause inside a lent function, and must still run the function once.

### 2. Compare schemas without dropping data

`sameSchema` currently accepts `{title: string}` in place of `{title: number}`. `comparable` applies the same metadata filter to schema nodes, dictionaries of field names and literal objects.

Separate traversal of a schema from canonical JSON ordering. At a schema node, drop `$schema`, `description`, `title`, `default` and a yes-or-no `additionalProperties`, and sort `required`. Visit the children by one table of keywords:

- dictionaries of schemas: `properties`, `patternProperties`, `$defs`, `definitions`, `dependentSchemas`. Keep every key and visit each value as a schema.
- lists of schemas: `anyOf`, `oneOf`, `allOf`, `prefixItems`, and `items` when it is a list.
- single schemas: `items`, `additionalProperties` (an object), `additionalItems`, `not`, `if`, `then`, `else`, `contains`, `propertyNames`, `unevaluatedProperties`, `unevaluatedItems`.

Every other value, including `const`, `enum` and unknown keywords, is literal data: sort its object keys and keep everything else, arrays in order. A keyword missing from the table keeps its annotations, which can only make two equal shapes differ. That is the safe direction. `enum` order is not sorted, on purpose. Preserve the existing conservative matching rule; do not implement subtyping.

Test fields named `title`, `description`, `default`, `$schema` and `required` at top level and nested in arrays. Include incompatible property types, changed literal values, reordered keys, genuine documentation differences and a checked `callerTool` lookup. Cover both inputs and returns.

### 3. Fit the actual HTTP body

The existing fitter adds the sizes of individual answers and stops when the largest one is a failure. A 5 MB failure alongside a 4 MB success survived the 8 MiB limit in review. The listener's separate 10 MB cutoff does not enforce the caller's budget.

Fit `{call, answers}` as one body, measured as the UTF-8 bytes of `JSON.stringify`, which is what the client sends. Work on a copy. While the body is over budget, replace the answer whose replacement saves the most bytes: a success with the existing too-large failure, and a failure with a fixed "The tool failed with a message too large to send." A rejection's message is already one fixed sentence. Keep every id and `rejected` flag. A body that fits is sent unchanged, so a small failure message is never shortened for nothing. If nothing more can be shortened and the body is still over, fail locally with a clear diagnostic and send nothing. With ids limited by §1 this cannot happen at 8 MiB, so it is a guard. These functions have already run: the failure says the answers could not be sent, not that the call can be repeated.

Compute the outer size once, keep a running total by UTF-8 bytes, and check the real serialized body before POST. Unit tests use small budgets: exact fit, one byte over, Unicode, escaped strings, largest entry a failure, all failures, many small answers and an impossible budget. Assert on the body including its wrapper.

`_callerToolFor` no longer puts a tool name over 128 characters into its refusal.

### 4. Keep named and direct connections consistent

Append optional `callerTools: any[] = []` to `connectByName` and forward it through `connectTo` to `connect`. The helper's default keeps both `askAgent` call sites unchanged. Share the existing branded-function checks, registration before List, `std::connectWithCallerTools` effect, and refusal of `parent` plus caller tools. The raises lists already include `std::connectWithCallerTools`. No new effect, automatic approval or per-invocation prompt. The new parameter's docstring line is `connect`'s: "Leave this out. Only a program can lend functions." A model's argument is still refused by the brand check, which since `e39f0a412` cannot be forged.

Test in the agency-js fixture: lend through `connectByName` from a local agent list entry, and check the approval data and a call that uses the lent function.

### 5. Documentation and release

The implementation write-up is [Agent connections: Caller tools](../../dev/hosting/agent-connections.md#caller-tools). The [guide](../../site/guide/connecting-agents.md#lending-the-agent-your-own-functions) has both sides of PixelPool, checked signatures and the policy example. Update those sections in place. Replace "as many times as it likes" with the actual limits and explain id lifetime, answer sizing and `connectByName`. Keep the `parent` restriction explicit. Regenerate the `std::connect` reference from source with `make doc`.

Repair the missing design-spec link in [the original plan](2026-12-24-caller-tools.md) by pointing to the maintained implementation section. The old untracked draft describes a superseded protocol. Do not publish it as current behavior.

v0.61.0's changelog already introduces caller tools, the lending effect, the propagate rule and the 100-run default. Do not edit it. Add an unreleased entry with the fixes, written as security fixes: a lent function could be made to run twice, and a checked `callerTool` lookup accepted a tool whose property types differed. Whether this goes out as 0.61.1 is the owner's call; this work does not publish.

### 6. Checkpoints

A checkpoint is refused when the source of a module it is paused inside changed (`docs/dev/runtime/checkpoint-code-fingerprints.md`). This work changes `stdlib/connect.agency`, so a run paused inside any `std::connect` function on 0.61.0 is refused after the upgrade with `CheckpointCodeChangedError`. That includes a caller waiting on a connect or agent-call approval, or on an interrupt inside a lent function; an `askAgent` waiting on its approval; and a serving run stored while it waits on its caller. Say so in the changelog entry under Breaking, as v0.61.0 did for return schemas.

## Risks and verification

- **Stale generated files.** Run `make` in this worktree and typecheck `stdlib/connect.agency` with the project compiler. Use the ordinary Vitest config for `lib/serve/agent/agentCallerTools.integration.test.ts`; the integration-only config excludes it. Run `pnpm run agency test js tests/agency-js/connection-caller-tools`. Save output for diagnosis.
- **Regression coverage.** Run `pnpm exec vitest run lib/stdlib/callerTools.test.ts lib/runtime/connections/agentClientCallerTools.test.ts lib/runtime/connections/callerToolMessages.test.ts lib/serve/agent/callerToolPauses.test.ts lib/serve/agent/agentCallerTools.integration.test.ts`. Extend existing fixtures instead of creating another CI job.
- **Scope.** Combining `parent` and caller tools would change how decisions, callbacks, usage and mixed pauses travel. It needs its own design. Keep tests for the current mutual exclusion.
- **Release.** No publish and no Perry dependency bump in this work.

## Expected files, largest changes first

- `lib/stdlib/callerTools.ts`, `callerTools.test.ts`: comparison, sizing and round checks.
- `tests/agency-js/connection-caller-tools/`: named connection, and the real-server rounds through the new check.
- `stdlib/connect.agency`: the loop, named forwarding.
- `docs/site/guide/connecting-agents.md`, `docs/dev/hosting/agent-connections.md`, generated `docs/site/stdlib/connect.md`: public behavior and implementation notes.
- `docs/superpowers/plans/2026-12-24-caller-tools.md`, `CHANGELOG.md`: repair the reference and document the upgrade.
