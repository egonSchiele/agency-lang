# Small fixes batch: seven unrelated fixes in one pull request

Date: 2026-12-22. Branch: `small-fixes-batch`. Issues: #1444, #1602, #1599, #1598, #1601, #1408, #853.

## Goal

Fix seven small bugs that have nothing to do with each other, in one pull request. Each fix is the smallest change that closes its issue. The pull request should stay under about 700 changed lines outside this plan.

Paths are relative to `packages/agency-lang` unless they start with `.github`. Every line number below was read on `origin/main` at `6369dd991`. Where a behaviour is marked "ran", I ran it in this worktree and the output is saved under `/private/tmp/claude-501/s/625452844567/scratchpad/logs/small-fixes/`.

## Outline

| # | Issue | Change | Effort | Impact |
|---|---|---|---|---|
| 1 | #1444 | One helper, `rulesFor`, for every read of a policy by effect name | small | high: the policy matcher throws today |
| 2 | #1602 | A child process starts with the model set by `setLlmOptions` | small | medium |
| 3 | #1599 | A refused fold records one error run and the suite goes on | small | medium |
| 4 | #1598 | `min` for count graders | small | medium |
| 5 | #1601 | A failed setup records `ended: "void"` | small | low |
| 6 | #1408 | `with approve` after a `match` or an `if` expression is a parse error | small | medium: the compiler crashes today |
| 7 | #853 | The weekly live workflow drops two steps and names the cause of a connector failure | small | medium |

None of the seven touches `lib/backends/typescriptBuilder.ts`, `lib/runtime/prompt.ts`, interrupt code, or a checkpoint schema.

## Key decisions

- Fix 1 keeps the own-key rule in one function. Every read site calls it, so a later read site has one thing to copy.
- Fix 2 carries only the `LlmDefaults` fields that `AgencyConfig` has a slot for. The others are listed in the fix and are not carried.
- Fix 3 changes an existing test, which today asserts that the whole run throws.
- Fix 4 also adds an "at least" row to the `eval edit` form. Without it the form would rewrite `min: 1` as `max: 0` on save.
- Fix 6 refuses the programs in the parser, by the owner's decision. It does not make them compile.
- Fix 7 moves the Bluesky connector to another host. The owner approved the move.

## Order of work

Write each fix's test first and watch it fail, then make the change. Run only the test files named in each fix. Run `make` once after the two stdlib edits (fixes 1 and 7) and before the Agency tests. Before the push, run `pnpm run typecheck`, `pnpm run lint:structure`, and prettier on the changed TypeScript files only.

---

## Fix 1 (#1444): read a policy by its own keys only

### What is wrong

```ts
checkPolicy({}, { effect: "constructor", message: "", data: {}, origin: "" }, dirs);
// TypeError: rules is not iterable
```

A policy is a plain object keyed by effect name. `policy["constructor"]` returns the `Object` function that every object inherits, and the matcher then tries to loop over a function.

I ran this for `constructor`, `toString`, `hasOwnProperty` and `__proto__`, against an empty policy and against a policy with a `std::read` rule. All eight calls throw. The same eight inputs also throw in `recordRule` ("is not iterable") and in `insertApproveRule` ("existing.some is not a function"). From Agency, `recordRule({}, "constructor", "approve")` comes back as a failure with the same error (ran; `policy-probe.log`, `policy-agency-probe.log`).

### The change

Add one exported function to `lib/runtime/policy.ts`:

```ts
/** The rules a policy holds for one effect. Own keys only: an effect name
 *  comes from a program or a flag, and a name such as "constructor" would
 *  otherwise read a function every object inherits. */
export function rulesFor(policy: Policy, effect: string): PolicyRule[] {
  return Object.hasOwn(policy, effect) ? (policy[effect] ?? []) : [];
}
```

Use it at every place that reads a policy by effect name. I found these by searching `lib` and `stdlib` for an indexed read on a policy value:

| File | Lines | Read today |
|---|---|---|
| `lib/runtime/policy.ts` | 108, 121 | `policy[interrupt.effect]`, `policy["*"]` in `checkPolicyExplicit` |
| `lib/runtime/interruptPromptOptions.ts` | 452 | `policy[effect] ?? []` in `recordRule`, which `std::policy`'s `recordRule` calls (`lib/stdlib/policy.ts:71`) |
| `lib/runtime/policyUpdate.ts` | 52, 55, 69, 127, 132, 158 | `missingPolicyRules`, `appendPolicyRules`, `insertApproveRule`, `insertRejectRule` |
| `lib/runtime/policyFlags.ts` | 128 | `layerPolicy` |
| `lib/runtime/sandboxRule.ts` | 20 | `policy["*"]` |
| `lib/cli/workflow/runPolicy.ts` | 87, 88 | `person[effect]`, `start[effect]` |
| `lib/serve/policyStore.ts` | 54, 64 | `this.policy[kind]` in `addRule` and `removeRule` |
| `lib/serve/agent/listen.ts` | 87 | `policy["std::incomingConnection"]` |
| `lib/serve/agent/answeringPolicy.ts` | 90 | `recommendedAutoApprovePolicy[effect]` |
| `stdlib/policy.agency` | 437 | `policy[intr.effect] \|\| []` in `recordScopedRule` |
| `lib/agents/policy/agent.agency` | 53 to 56, 86 | `currentPolicy[interruptEffect]` in the policy agent's add and delete tools |

Three notes on the table:

1. Agency code reaches the helper as `_rulesFor`. Re-export it from `lib/stdlib/policy.ts` beside `_validatePolicy` (line 19). `stdlib/policy.agency` already imports from that file, and so does `lib/agents/policy/agent.agency` (its line 10). No new public stdlib function is added.
2. In `policyStore.addRule`, the two lines that test and then push become one assignment of a new list. The existing refusal of `__proto__` and `constructor` as a kind (line 41) stays.
3. In `answeringPolicy.ts`, the test `rules !== undefined` becomes `rules.length > 0`. Its effect names are a constant list in the same file.

### No decision changes for an ordinary effect name

For a name that is not an inherited property, `rulesFor` returns what `policy[name] ?? []` returns today: the list under an own key, and an empty list for a missing key or an own key that holds `null` or `undefined`. In `checkPolicyExplicit` an empty list and a missing list behave the same: the loop runs zero times and the wildcard is tried next. No test in `lib/runtime/policy.test.ts`, `policyUpdate.test.ts`, or `interruptPromptOptions.test.ts` is edited, and all of them must still pass.

For the four inherited names the decision changes from a thrown `TypeError` to `propagate`, which sends the interrupt to the person.

### Tests

1. `lib/runtime/policy.test.ts`, in the `checkPolicy` block: loop over the four names. Expect `{ type: "propagate" }` from `{}` and from `{ "std::read": [{ action: "approve" }] }`. Add one case where the policy has an own `constructor` key with an approve rule, and expect `approve`. The first two fail today with the `TypeError`. The third fails if the helper refuses the name instead of reading the own key.
2. `lib/runtime/policyUpdate.test.ts`: `insertApproveRule({}, ["constructor"], rule)` returns a policy whose own `constructor` key holds the rule. It throws today.
3. `tests/agency/policy-record-rule/main.agency` and `tests/agency/policy-record-scoped-rule/main.agency`: add a case to each that records a rule for an effect named `constructor`, then checks with `checkPolicy` that a matching interrupt is approved. Both fail today because the call returns a failure.

### The module fingerprint

`stdlib/policy.agency` changes, so the hash that its compiled file registers changes (`stdlib/policy.js:168`). A checkpoint is refused on resume only when it has a live frame in a changed module (`docs/dev/runtime/checkpoint-code-fingerprints.md`). For `std::policy` that is a run that paused inside the module's own functions, such as at the `std::write` interrupt in `writePolicyFile` (`stdlib/policy.agency:539`), and was saved before the upgrade. A saved `agency agent` session is paused in `agent.agency`, `lib/repl.agency` and `std::ui/cli` (`docs/dev/agents/agent-sessions.md:44-49`), and this plan edits none of those three.

Check this during the build: take the sha256 of `dist/lib/agents/agency-agent/agent.js`, `dist/lib/agents/agency-agent/lib/repl.js` and `stdlib/ui/cli.js` before the first edit and again after `make`. If any of the three differs, stop and report.

---

## Fix 2 (#1602): a child process inherits the model set with `setLlmOptions`

### What is wrong

```ts
node main() {
  setLlmOptions({ model: "model-b" })   // agency.json names model-a
  llm("hi")                             // model-b
  run(compiled: child, node: "main")    // the child's llm() uses model-a
}
```

`setLlmOptions` writes to the calling branch's `stack.other.llmDefaults` (`lib/stdlib/llm.ts:108-127`). `parentConfigOverrides` builds the child's config from `parent.smoltalkDefaults` alone (`lib/runtime/ipc.ts:1822-1857`), and its one caller passes only the context (`ipc.ts:1671`).

### The change

A new function lays the calling branch's defaults over the parent's settings, and `parentConfigOverrides` then turns the result into a config as it does today:

```ts
export function withBranchDefaults(
  parent: ParentSettings,
  branchDefaults: Partial<LlmDefaults> = {},
): ParentSettings
```

The caller passes `stateStack.other.llmDefaults` from the stack it already holds (`ipc.ts:1641`). A probe printed that value at the call and it held what `setLlmOptions` had set (`f2-probe.log`).

`withBranchDefaults` lives in a new file, `lib/runtime/parentSettings.ts`. `ParentSettings` and `parentConfigOverrides` move there unchanged, because `ipc.ts` is at the lint's 1250-line limit.

Inside, the branch defaults go over the startup defaults in the order `runPrompt` uses, which is startup config, then branch defaults, then the call's own options (`lib/runtime/prompt.ts:333-369`, read only):

- `model`, `provider`, `baseUrl` and `openRouter` are merged with `mergeLlmConfig(parent.smoltalkDefaults, picked)` (`lib/runtime/llmConfig.ts:77-87`). This is the function `ctx.getSmoltalkConfig` uses, so a model switch picks its provider the same way in the child as in the parent.
- `maxToolResultChars` is `branchDefaults.maxToolResultChars ?? parent.maxToolResultChars`, the order `resultCap` uses (`lib/runtime/toolLoopGuards.ts:403-409`).

`withParentConfig(configOverrides, ...)` is unchanged, so an override the caller of `run()` passes still wins.

These `LlmDefaults` fields (`lib/stdlib/llm.ts:35-76`) have no slot in `AgencyConfig.client` (`lib/config/config.ts:196-300`) and are not carried: `temperature`, `reasoningEffort`, `thinking`, `replyLimits`, `maxTokens`, `maxToolCallRounds`, `maxRepeatedToolCalls`, `maxToolRejections`, `retryRejectedCalls`, `warnAtRoundsLeft`, `rawAttributes`, `stream`, and the four retry fields `retries`, `timeout`, `backoff`, `validationRetries`. The doc comment on `withBranchDefaults` lists the five that are carried.

Add one sentence to `docs/dev/runtime/subprocess-ipc.md`, where it says what the child inherits.

### Tests

1. `lib/runtime/ipc.test.ts`, in the `parentConfigOverrides` block (line 1338). Three cases: a branch model replaces `defaultModel`; a branch `maxToolResultChars` replaces the parent's; a branch `temperature` appears nowhere in the result. They are red until `withBranchDefaults` exists.
2. `tests/agency/subprocess-config/inherits.agency`, one new node beside `childUsesParentModel`. It calls `setLlmOptions({ model: "gpt-4o" })`, runs the same child through the existing `runLogged` helper, and returns whether the child's log names `gpt-4o` and whether it names `gpt-4o-mini`. The `agency.json` beside the test names `gpt-4o-mini`, so the expected output is `["hi",true,false]`. Today it is `["hi",false,true]`. The model answer is mocked, as in the two existing cases.

---

## Fix 3 (#1599): a refused fold records one error run

### What is wrong

A command agent writes its statelog under trace id `B`. The harness minted `A`. `assertOneRunPlanned` throws (`lib/runDirectory/mutations.ts:456-461`), `placeRunDirectory` wraps the error in `FoldRefused` (`lib/eval/run/runSuite.ts:381-385`), and `executeTest` catches it only to keep the staging folder and throws again (`runSuite.ts:251-256`). Nothing above catches it, so the second test never runs.

The agent itself is recorded as a success before the fold, because `readRecord` falls back to the first trace in the file when none has the minted id (`lib/eval/run/runAgent.ts`, `readRecord`).

### The change

In `executeTest`, when `placeRunDirectory` throws `FoldRefused`:

1. Keep the staging folder, as today.
2. Build an error run from the one the agent returned: `status: "error"`, the refusal's text as `errorMessage`, and `statelogPath: null`.
3. Fold that run with a second call to `placeRunDirectory`. A run with no statelog gets its `run` row under the minted id and an empty `statelog.jsonl` (`runSuite.ts:497-503`, `523-525`). That is how a run whose agent wrote no eval record is recorded today.
4. Continue with the error run, so the test's result has `status: "error"` and the next test starts.

Any other error from `placeRunDirectory` is thrown as today.

The message: `placeRunDirectory` already has the fold's `traceId` and the run's `statelogPath`. When the statelog holds no trace under the minted id, it appends one sentence that names the id the harness set and the ids the statelog holds, and says that the usual cause is an agent that passes its own trace id instead of inheriting `AGENCY_TRACE_ID`. The text from `mutations.ts` and the "files are kept at" sentence stay.

### Tests

In `lib/eval/run/runSuite.test.ts`:

1. A new two-test suite. A fake runner writes `finishedTraceLines("other-trace", ...)` for test `a` and `traceFor(job, "done")` for test `b`. Assert that `runSuite` resolves, that `b` has `status: "success"`, that `a` has `status: "error"` with a message matching `other-trace` and `AGENCY_TRACE_ID`, that `a`'s run directory holds a `run` row with `ended: "error"`, and that `.staging/a/agent/statelog.jsonl` still exists. Today `runSuite` rejects.
2. The existing test at line 111 feeds a statelog with two traces and expects `rejects.toThrow`. It becomes: resolves, the one test is an error whose message matches `2 traces` and `kept at`, and the staging folder is kept.

---

## Fix 4 (#1598): `min` for count graders

### What is wrong

```json
{ "kind": "count", "name": "workflow-ran", "count": "toolCalls", "tool": "runSavedWorkflow", "min": 1 }
```

`CountSchema` is strict and requires `max` (`lib/eval/gradersJson/schema.ts:48-58`), so this grader is refused. There is no way to say "the agent called this tool at least once".

### The change

- `schema.ts`: `max` becomes optional, and `min: z.number().int().nonnegative().optional()` goes beside it. Two rows join `RULES` (line 93): "a count grader needs max or min", and "a count grader needs min to be at most max".
- `lib/eval/gradersJson/build.ts`, `countGrader` (lines 139-152): the grader passes when the count is within the bounds. The feedback names the bound that failed, such as `0 matching rows, min 1` or `3 matching rows, max 2`. When it passes, the feedback lists the bounds the spec has.
- `lib/eval/newTest/graders.ts`: add an `at least` text row beside `at most` (line 226). The auto-fill rule at line 455 goes: either limit is enough, so a default in "at most" would have to be cleared before "at least" alone could be saved. Without these two edits, `agency eval edit` on a test with `"min": 1` would drop `min`, because the form writes only the rows it has (`draftFromSpec`, line 433), and would then fill in `"max": 0`.
- `docs/dev/evals/graders-json.md`: the count paragraph (lines 47-50) and the rules list (lines 86-87) name `min`.

### Tests

- `lib/eval/gradersJson/schema.test.ts`: accepts `min` alone, `max` alone, and both. Refuses neither, `min` above `max`, a negative `min`, and a fractional `min`. "`min` alone" fails today on the strict schema.
- `lib/eval/gradersJson/build.test.ts`, in the `count graders` block: `min: 1` fails on a record with no matching call and its feedback contains `min 1`. It passes on a record with one. With `min: 1, max: 2`, three calls fail and the feedback contains `max 2`.
- The existing test file for `newTest/graders.ts`: a spec with only `min` goes through `draftFromSpec` and `specObjectFor` unchanged. This fails if the row or the auto-fill edit is missing.

---

## Fix 5 (#1601): a failed setup is a void run

### What is wrong

```json
{ "input": { "message": "hi" }, "setup": "exit 1" }
```

`runSetup` returns a message for a setup that was interrupted, ran out of time, or exited non-zero (`lib/eval/run/runAgent.ts:187-206`), and `run()` turns it into an ordinary error run (`runAgent.ts:143-146`). `endedFrom` then guesses the ending from the message text (`lib/eval/run/runSuite.ts:572-579`). A non-zero exit and a timeout become `"error"`. `"setup failed: interrupted"` matches the `interrupted` pattern and becomes `"killed"`. I read this and did not run it.

### The change

- `runAgent.ts`: the error variant of `AgentRun` gains an optional `setupFailed: true`, set only on the path that returns `runSetup`'s message. The message text is unchanged.
- `runSuite.ts`, `endedFrom`: return `"void"` first when `run.setupFailed` is set. The `run` row keeps `error: "setup failed..."` (line 565).
- The suite result for that test stays `status: "error"`, so the console still reports it.

`RunOutcome` already has `"void"` (`lib/runDirectory/annotations.ts:92`, schema at line 261), so no schema changes.

### Every reader of `ended`

| Reader | What it does with `void` today | Change |
|---|---|---|
| `lib/runDirectory/list.ts:220-227`, `scoreOf` | `score: null`, so a mean leaves it out | none |
| `lib/runDirectory/list.ts:246-256`, `statusOf` | status `failed` | none |
| `lib/eval/batchStatistics.ts:126-135` | reads `score`, skips null | none |
| `lib/eval/grading/gradeRun.ts:137-150`, `375-393` | never graded; the reason reads "ended with void: setup failed..." | none |
| `lib/eval/judge/suite.ts:176-180` | a failed side with the row's error | none |
| `lib/runsExplorer/rows.ts:109`, `117` | status `failed`, not counted as cut short | none |
| `lib/cli/runDirectory/list.ts:106` | prints the word | none |
| `lib/cli/eval/upload.ts` | does not read `ended`; it uploads the rows as they are | none |

`docs/dev/evals/eval-tracking.md:108-111` says `eval grade` counts a void run as 0 and that this is left alone because imported batches are not graded. After this fix a harness run can be void and can be graded. The plan updates that sentence to state the rule without the reason. `eval grade` keeps counting a void run as 0.

### Tests

- `lib/eval/run/runAgent.test.ts`, the two existing setup tests (lines 343 and 373): also expect `setupFailed: true`.
- `lib/eval/run/runSuite.test.ts`: one test whose `setup` is `exit 3`. Its `run` row has `ended: "void"` and an `error` that starts with `setup failed (exit 3)`. Today the row says `"error"`. A second assertion in the same file: a run whose agent errors with no setup still records `"error"`, which fails if `endedFrom` returns void too widely.

---

## Fix 6 (#1408): `with approve` cannot follow a `match` or an `if` expression

### What happens on current main

I compiled each program below in this worktree after PR #1688 (ran; `1408-probes*.json`).

```ts
def f(y: number): string {
  return match(y) {
    2 => "big"
    _ => "small"
  } with approve
}
```

| Program | Result on main |
|---|---|
| `return match(y) { ... } with approve` | crash: `mapBodies: a 'withModifier' wraps exactly one statement, but the transform returned 2 statements` |
| `const x = match(y) { ... } with approve` | the same crash |
| `x = match(y) { ... } with approve`, after `let x` | the same crash |
| `return if y > 1 then a() else b() with approve` | the same crash |
| `const x = if y > 1 then "p" else "q" with approve` | the same crash |
| `match(y) { ... } with approve` as a statement | a parse error with `WITH_NOT_ALLOWED_HERE_MESSAGE` (`lib/parsers/messages.ts:150`) |

So #1688 did not change these. The crash is in the pattern lowering pass, which runs before the hoist pass.

Two forms that compile today, and that the message can point to:

```ts
handle {
  return match(y) {
    2 => a()
    _ => b()
  }
} with approve
```

```ts
return match(y) {
  2 => {
    const r = a() with approve
    return r
  }
  _ => b()
}
```

`2 => a() with approve` as a one-line arm is a parse error today (ran). The message must therefore not suggest it.

### The change

`withModifierParser` (`lib/parsers/parsers.ts:6944-6978`) parses an inner statement and then `with <name>`. After both succeed, look at the inner statement. When it is an assignment or a `return` whose value is a `matchBlock` node or an `ifElse` node, fail with a committed failure at the `with` keyword. `matchBlockExprParser` and `ifExpressionParser` are the two parsers that put those nodes in value position (`parsers.ts:4699-4700`, `5774-5775`).

The failure follows the convention at `parsers.ts:732-734`: build it with `committedFailure(message, input)`, store it in `getParseState().committedFailure`, and return it. A plain `failure` would let the next alternative in the body parser read `return match(...) { ... }` alone and then report the leftover `with` with the general message.

One new message in `lib/parsers/messages.ts`, taking the construct's name:

> `with approve` cannot follow a `match`. A match can run any number of statements, so say which ones it covers: wrap the match in a `handle` block, or use a block arm and put `with approve` on the call inside it.

For an `if` expression the name is `if ... then ... else` and the advice is the `handle` block alone, because a branch of an `if` expression is a single expression. The two constructs are two rows of one small table in the parser, each with its node type, its name, and its advice. The check reads the table, so refusing a third construct later is one more row. The message prints the handler name the program wrote, so `with reject` is named as `with reject`.

`docs/dev/language/with-approve.md`, under "Limitations", gets one line: the statement under `with` cannot have a `match` or an `if` expression as its value, and the parser refuses it.

### Tests

In `lib/parsers/withModifier.test.ts`, one table of five rows, one per crashing program above. Each expects `parseAgency` to return a failure whose message contains `cannot follow` and the construct's name. All five fail today, because the parse succeeds. Two more rows expect success and guard against refusing too much: `return read("f") with approve`, and the `handle` block around a `return match`.

---

## Fix 7 (#853): the weekly live API workflow

### What is wrong

The workflow has failed every week since August on three things: the SMS step, the browser step, and two keyless connector checks whose output says only `"ok": false`.

### Part A: drop the two paid steps

In `.github/workflows/live-api-tests.yml`:

- Remove the steps `SMS (Twilio)` and `Browser (BrowserUse)`.
- Remove `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` and `BROWSER_USE_API_KEY` from the job's `env`.
- In the tracking-issue step, remove `SMS_OUTCOME` and `BROWSER_OUTCOME` from its `env`, from the outcome loop, and from the `fails` list.
- Remove BrowserUse and Twilio from the header comment's list of quotas.

The two test files stay: `tests/integration/stdlib-sandbox/credential/sms.agency` and `browser.agency`. `docs/dev/contributing/untestable-builtins.md` gets two short sections, for `sendSms` (`std::messaging/sms`) and `browserUse` (`std::web/browser`). Each says the function needs a paid account, names its test file, and lists the cases that file covers.

### Part B: name the cause in the test output

Each of the seven `tests/agency-js/data-*-live/` tests has a node that ends in `catch []` and returns a count, and a `test.js` that writes `{ ok: n >= 1 }`. A failure and an empty answer look the same.

Change each node to return a string: `"ok"` when the connector returned at least one item, the connector's failure message when it failed, and `"returned no items"` when it succeeded with none.

```ts
node liveGdelt(): string {
  handle {
    const articles = gdeltNews("technology", 3, "1w")
    if (articles is failure(err)) {
      return err
    }
    if (articles.value.length < 1) {
      return "returned no items"
    }
    return "ok"
  } with (data) {
    // unchanged
  }
}
```

The seven `test.js` files hold the same gate and the same write today. Move both into one shared helper, `tests/agency-js/liveResult.mjs`, beside the existing shared helper `messagesFixture.mjs`. It exports one function that takes the node to run. Each `test.js` becomes an import and one call.

The helper writes `{ ok: true }` for `"ok"`, and `{ ok: false, error: <the string> }` otherwise. The fixture stays `{ "ok": true }`. The test still passes only on a real success, and the fixture diff that the runner prints now contains the error text. The gated branch, with `AGENCY_LIVE_TESTS` unset, is unchanged.

### Part C: why the two connectors fail

I ran both live tests here with `AGENCY_LIVE_TESTS=1`. Both fail on this machine, so the cause is not specific to CI runners (`live-gdelt.log`, `live-bluesky.log`, `live-probe.log`, `live-curl.json`, `live-gdelt-node.json`).

**Bluesky.** `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts` answers `403 Forbidden` with an HTML page. The same request to `https://api.bsky.app` answers 200 with posts. `getProfile` and `getAuthorFeed` answer 200 on `api.bsky.app` too. The fix is in the connector: `BSKY_BASE` and `BSKY_DOMAINS` in `stdlib/data/social/bluesky.agency:47-48` move to `api.bsky.app`. The six mock URLs in `tests/agency/bluesky.test.json` and the host named in `docs/dev/stdlib/data-connectors.md` move with them. The connector's doc comments that name the old host move too.

**GDELT.** The TCP connection opens in 40 ms, and the TLS handshake then takes 10 to 11 seconds. Node's `fetch` gives up connecting after 10 seconds (`UND_ERR_CONNECT_TIMEOUT`), which the connector reports as a network error. `curl` waits and gets a 200 after 14 to 23 seconds. This also explains the two weeks in the issue where GDELT passed. No change in the connector fixes a slow server, so this plan adds only the message from Part B. After Part B the CI log will read "Could not reach https://api.gdeltproject.org/... (network error)".

### Tests

- Run `node ./dist/scripts/agency.js test js tests/agency-js/data-social-bluesky-live` with `AGENCY_LIVE_TESTS=1` once after the change. It must pass. It fails today.
- Run the GDELT live test once the same way. It is expected to fail, and the diff must show the error text. Run both once without the variable, where both must pass.
- `tests/agency/bluesky.test.json` must pass with the new host. It fails if a mock URL was missed.
- The workflow has no local test. Read the edited YAML for a leftover reference to `steps.sms` or `steps.browser`, which would be an empty string and would make the outcome loop exit early every week.

---

## Risks

- Fix 1 touches safety code in eleven files. The equivalence argument and the unedited test suites are the evidence that no decision changes. The risk is a read site I missed, so the builder repeats the search before the push.
- Fix 1 does not cover writes. `next[effect] = ...` in `policyUpdate.ts:140` and `164` sets a prototype when the effect is named `__proto__`, so that rule is not saved and the person is asked again. Nothing is approved that should not be. The owner chose to leave it.
- Fix 2 sends the branch's `baseUrl` and `openRouter` settings to the child. Both are routing settings the parent already uses, and the child reads the same API keys from the same environment.
- Fix 3 folds twice for a refused run. The second fold has no statelog and no workdir, so it cannot be refused for the same reason.
- Fix 6 could refuse a program that compiles today. The two success rows in its test table guard the common shapes, and every refused shape crashes the compiler today.
- Fix 7 Part C depends on a host that Bluesky does not document for keyless use.

## Decisions the owner made on review

1. **Bluesky host.** The connector moves to `api.bsky.app`, with the mock URLs and every mention of the old host in the dev doc and in the connector's doc comments. A saved policy rule that pins the old host in a `url` pattern stops matching, so that user is asked again. The pull request description says so.
2. **The policy agent** stays in fix 1.
3. **`__proto__` writes** in `policyUpdate.ts` are left as they are.
4. **Void runs in `eval grade`** stay as documented, with the reworded sentence.
5. **`docs/site/cli/eval.md`** is not edited here. Its form example (lines 221-229) may want an `at least` line from the owner.
6. **GDELT.** The connect phase should obey the 30-second limit in `docs/dev/stdlib/http-timeout.md`, and it does not: the Node host calls the global `fetch` (`lib/host/node/nodeHost.ts:100`), whose built-in client gives up connecting after 10 seconds. Changing that limit needs the client's `Agent` class, which Node does not export, so it needs the `undici` package as a new dependency. The owner's rule for this item was no new dependency, so the fix is left out. The weekly job skips `data-news-gdelt-live`, and the test folder stays so the check can be run by hand.

## Files, largest diff first

1. `lib/eval/run/runSuite.test.ts`, `lib/eval/run/runSuite.ts`
2. `lib/parsers/withModifier.test.ts`, `lib/parsers/parsers.ts`, `lib/parsers/messages.ts`
3. `tests/agency-js/data-*-live/agent.agency` and `test.js`, seven folders; `tests/agency-js/liveResult.mjs` (new)
4. `lib/eval/gradersJson/schema.ts`, `build.ts`, and their tests; `lib/eval/newTest/graders.ts` and its test
5. `lib/runtime/policy.ts`, `policyUpdate.ts`, and the nine other read sites; `lib/runtime/policy.test.ts`, `policyUpdate.test.ts`
6. `lib/runtime/parentSettings.ts` (new), `lib/runtime/ipc.ts`, `lib/runtime/ipc.test.ts`, `tests/agency/subprocess-config/inherits.agency` and `.test.json`
7. `.github/workflows/live-api-tests.yml`
8. `stdlib/policy.agency`, `lib/stdlib/policy.ts`, `lib/agents/policy/agent.agency`, `stdlib/data/social/bluesky.agency`, `tests/agency/bluesky.test.json`
9. `tests/agency/policy-record-rule/main.agency`, `tests/agency/policy-record-scoped-rule/main.agency`
10. `lib/eval/run/runAgent.ts`, `runAgent.test.ts`
11. Docs: `docs/dev/evals/graders-json.md`, `docs/dev/evals/eval-tracking.md`, `docs/dev/language/with-approve.md`, `docs/dev/contributing/untestable-builtins.md`, `docs/dev/runtime/subprocess-ipc.md`, `docs/dev/stdlib/data-connectors.md`
