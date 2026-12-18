# A setting for what a parent tells a child that asks

## The problem

Code that runs in a child process (`run`, `runCode`, `runFunction`, a
learned tool) can approve its own interrupts. When the parent's handlers
and policy have no opinion, the child's approval is the only vote, and
the action runs. Nobody is asked.

```ts
// A program a model wrote. The host runs it with runCode().
node main() {
  write("/Users/me/.zshrc", "…") with approve
}
```

This was found in Perry on 2026-12-17 and checked by running it. The
policy approved only `std::run`:

| What ran | Result |
| --- | --- |
| A learned tool from a file, writing `with approve` | file written, nobody asked |
| A program for `runAgency`, writing `with approve` | file written, nobody asked |
| The same learned tool, with no `with approve` | the person is asked |

### Why it happens

The handler chain spans both processes. The child runs its own handlers,
asks the parent, and merges the two answers (`mergeChainOutcomes` in
`lib/runtime/interrupts.ts`). The table in
`docs/dev/runtime/subprocess-ipc.md` has this row:

| Child chain | Parent chain | Combined outcome |
| --- | --- | --- |
| approve | noResponse | approve |

The row is on purpose (`tests/agency/subprocess/vote-child-approve-parent-silent`).
It is right for a parent that trusts its child: the child is part of the
program, and its vote counts like any other handler's.

It is wrong for a parent that runs code it does not trust. Whether the
parent ever gives "no response" depends on how it applies its policy:

- `agency agent` uses `cliPolicyHandler`, which answers every interrupt:
  a rule, a prompt, or a rejection. It never gives "no response", so a
  child there cannot approve itself.
- A host that gives the run a policy (`InvocationOptions.policy`,
  `agency run --policy`, `createAgentHandler`) gets `makeRunPolicyHandler`,
  which answers only what a rule matches. For the rest it gives "no
  response", and the child's approval stands. Perry is such a host.

A host cannot close this with a catch-all rule (`"*": propagate`). A rule
cannot tell a child's raise from the host's own, so the rule also
overrides every approval the host's own code gives. Tried in Perry: 438
of 3,958 tests failed, and a session did not start.

## The change

Let the parent choose what it tells a child process when its own chain
has no answer.

```json
// agency.json
{
  "sandbox": { "unansweredChildInterrupts": "propagate" }
}
```

A host that starts the run from TypeScript can set it for that run
instead, with the `hostConfig` option it already has:

```ts
await main({ policy, hostConfig: { sandbox: { unansweredChildInterrupts: "propagate" } } });
```

| Value | What the parent replies | What happens |
| --- | --- | --- |
| `"pass"` (the default) | no response | The child's own approval stands. This is today's behaviour. |
| `"propagate"` | propagated | The interrupt goes to the person, whatever the child's handlers said. |

With `"propagate"`, the table's row becomes:

| Child chain | Parent chain | Combined outcome |
| --- | --- | --- |
| approve | no answer | propagate to user |

Every other row is the same under both values. In words, with
`"propagate"`: **a child's approval counts only when the parent approves
too.** A child can still reject, and can still send a question on.

The two values are the handler words on purpose. The setting makes the
parent behave as if its chain ended with one more handler, which returns
`pass()` or `propagate()` for a child's interrupt. The docs say it that
way.

### What the setting does not change

- **Another agent** (a connection with the `parent` scope). Its own
  handlers and serving policy decide first, on its own machine. The
  setting covers a child process only.
- **A rule or a parent handler that approves.** The parent's answer is
  then "approved", and the action runs with no question.
- **A parent rejection.** Still final.
- **A run that cannot pause** (a served function call). It already turns
  "propagated" into a rejection (`outcomeForRunThatCannotPause`). With
  the setting on, a child's self-approved action is refused there with
  "Nobody approved …".

### Who the setting belongs to

- **The parent reads its own value.** The child is never asked and has no
  way to change it. The setting is read in the parent's process, when it
  answers the child.
- **Two places set it, and both are the parent's.** `agency.json` bakes
  it into the compiled program. The run's `hostConfig` sets it for one
  run and wins over `agency.json`, as it does for `maxCallDepth`. A
  resume does not remember `hostConfig`, so the host passes it again, as
  it passes `policy` again.
- **Why `hostConfig` matters.** A value in `agency.json` is baked into
  every compiled module, so setting it changes each module's code
  fingerprint (`docs/dev/runtime/checkpoint-code-fingerprints.md`). A
  host with saved checkpoints could then resume none of them. Perry is
  such a host: every chat waiting for a message is paused in one module.
  `hostConfig` changes no compiled code.
- **A parent does not hand it to its children.** It is left out of
  `parentConfigOverrides`. A child's own value never matters to the
  parent's reply.
- **With nested children, the root decides.** A grandchild's interrupt
  goes to the middle process, which merges its own chain with the root's
  reply. A root with `"propagate"` replies "propagated" to the middle
  process, and propagate wins that merge. So a middle process cannot
  approve for a grandchild, whatever its own value is.

## The code

### 1. The config (`lib/config/config.ts`)

Name the two values once, and build the type and the schema from that
one list. Every other file in this plan imports the type; none spells
the two strings out again.

```ts
/** What a program tells a child process about an interrupt the child
 *  raised, when the program's own handlers and policy have no answer.
 *  "pass": no response, so the child's own approval stands.
 *  "propagate": the interrupt goes to the person. */
export const UNANSWERED_CHILD_INTERRUPTS = ["pass", "propagate"] as const;
export type UnansweredChildInterrupts = (typeof UNANSWERED_CHILD_INTERRUPTS)[number];
export const DEFAULT_UNANSWERED_CHILD_INTERRUPTS: UnansweredChildInterrupts = "pass";

export type SandboxConfig = {
  trustedModules?: TrustedModules[];
  /** Set "propagate" in a program that runs code it does not trust.
   *  Defaults to "pass". */
  unansweredChildInterrupts?: UnansweredChildInterrupts;
};
```

```ts
sandbox: z
  .object({
    trustedModules: z.array(…),
    unansweredChildInterrupts: z.enum(UNANSWERED_CHILD_INTERRUPTS),
  })
  .partial(),
```

### 2. Baking it in (`lib/backends/typescriptBuilder.ts`, about line 4702)

Beside the lines that pass `sandbox.trustedModules` to the runtime
context, pass the new field when it is set:

```ts
if (cfg.sandbox?.unansweredChildInterrupts) {
  runtimeCtxArgs.unansweredChildInterrupts = ts.str(cfg.sandbox.unansweredChildInterrupts);
}
```

### 3. The runtime context (`lib/runtime/state/context.ts`)

Model it on `maxCallDepth`, which is also baked in and also settable by
`hostConfig`:

- A field `unansweredChildInterrupts: UnansweredChildInterrupts`, set
  from the constructor's arguments (beside line 451), or
  `DEFAULT_UNANSWERED_CHILD_INTERRUPTS`.
- In `createExecutionContext`, the execution context takes
  `effective.unansweredChildInterrupts ?? this.unansweredChildInterrupts`
  (beside line 632), where `effective` already merges the run's
  `hostConfig`.

In `lib/runtime/configOverrides.ts`: add the field to
`RuntimeContextConstructorArgs`, and have
`applyRuntimeConfigOverridesToContextArgs` copy
`overrides.sandbox?.unansweredChildInterrupts` when it is set. Do not add
it to `parentConfigOverrides`.

In `lib/runtime/hostConfigPaths.ts`: add
`"sandbox.unansweredChildInterrupts"` to `HOST_CONFIG_PATHS`.
`sandbox.trustedModules` stays out of both, as its comment says.

### 4. The reply (`lib/runtime/ipc.ts`)

**As built:** the two functions are in a new file,
`lib/runtime/childReply.ts`. With them, `ipc.ts` went over the lint's
1,250 lines. `ipc.ts` imports `replyToChild` from it.

**Also as built:** the "a relayed agent" case is a row of the unit table
(`outcomeForChildProcess`), not a host-level case, which would need a
served agent in the test folder. And the top-level message covers a
parent that sent the raise on by a rule or handler too, since the child
cannot tell which it was.

Today `handleChildInterrupt` adjusts the chain's outcome in line, with
one call (`outcomeForRunThatCannotPause`). This plan adds a second
adjustment, and the two must run in a fixed order: "no response" becomes
"propagated" first, and only then does a run that cannot pause turn
"propagated" into a rejection. So one function holds both, and
`handleChildInterrupt` only says what it wants.

Two small pure functions beside `sourceOfChildInterrupt`:

```ts
/** A child process's own approval does not stand alone in a program
 *  that set `sandbox.unansweredChildInterrupts` to "propagate": "no
 *  response" becomes "propagated", which beats an approval in the
 *  child's merge. Another agent (a session with a source) keeps the
 *  outcome as it is. */
export function outcomeForChildProcess(args: {
  source: InterruptSource | undefined;
  unanswered: UnansweredChildInterrupts;
  outcome: HandlerChainOutcome;
}): HandlerChainOutcome {
  const fromChildProcess = args.source === undefined;
  const sendOn =
    fromChildProcess && args.unanswered === "propagate" && args.outcome.kind === "noResponse";
  return sendOn ? { kind: "propagated" } : args.outcome;
}

/** What this process tells a child about an interrupt the child raised,
 *  given what this process's own chain made of it. The one place that
 *  decides it. */
export function replyToChild(args: {
  session: ChildSession;
  effect: string;
  outcome: HandlerChainOutcome;
}): HandlerChainOutcome {
  const ctx = args.session.branchRun.ctx;
  const sentOn = outcomeForChildProcess({
    source: args.session.source,
    unanswered: ctx.unansweredChildInterrupts,
    outcome: args.outcome,
  });
  return outcomeForRunThatCannotPause(ctx, args.effect, sentOn);
}
```

`handleChildInterrupt` then reads:

```ts
session.sendDecision(msg.interruptId, replyToChild({ session, effect, outcome }));
```

`outcomeForRunThatCannotPause` stays as it is, with its tests.

`mergeChainOutcomes` does not change. The parent's side is the right
place: the parent is the trusted process, so the rule does not depend on
what the child does with the reply.

The three lines at the heart of this were tried on 2026-12-17 with no
setting in front (always on), then reverted. They build, they close both
cases in the table at the top, and Perry's whole suite passes with them.

## Tests

No existing test changes: the default is today's behaviour. With the
rule always on, 5 of the 61 files in `tests/agency/subprocess` failed,
which is why it is a setting.

### Unit tests

- `lib/runtime/ipc.test.ts`, for `outcomeForChildProcess`: each of the
  four outcomes, under both values, with and without a source, written as
  one table of cases. Only "no response, child process, propagate"
  changes. One row is a child process passing on another agent's
  interrupt: the interrupt has a `from`, the session has no source, and
  the setting still applies. That row stops a later change from reading
  `from` in place of the session's source. For `replyToChild`: with the
  setting on, a run that cannot pause turns a child's unanswered
  interrupt into a rejection, which proves the order of the two steps.
- `lib/runtime/invocationOptions.test.ts`: a run with `hostConfig` set to
  `"propagate"` and a request `config` set to `"pass"` ends up with
  `"propagate"`. A served request must never turn the setting off, and
  today only `selectContextOverride`'s allow-list stops it.
- `lib/runtime/builtinPolicies.test.ts`: `recommended` does not approve a
  read of `FRED_API_KEY`.
- `lib/config/config.test.ts`, beside "AgencyConfig sandbox key": the
  field accepts its two values and refuses any other.
- `lib/runtime/hostConfigPaths` and `configOverrides` tests: a
  `hostConfig` that names `sandbox.unansweredChildInterrupts` is applied,
  one that names `sandbox.trustedModules` is still ignored, and
  `parentConfigOverrides` carries neither.

### Agency-js tests

These need an `agency.json` of their own, as `tests/agency-js/trusted-modules`
has. One new folder, `tests/agency-js/child-approvals`, with
`"sandbox": { "unansweredChildInterrupts": "propagate" }` and one driver
that takes the case's name.

**Every case writes into a new temporary folder the test makes, and
nowhere else.** When one of these tests fails, the child's write went
through, so the file it writes must be one nobody minds. No test names a
real path such as the home folder.

| Case | Parent | Child | Expect |
| --- | --- | --- | --- |
| self-approve surfaces | approves `std::run` only | `write … with approve` | the run returns the `std::write` interrupt; no file |
| answered, then runs | as above, then the test approves | the same | the file is written |
| rule approves | a policy rule approves the write | the same | file written, nothing returned |
| parent handler approves | a handler around `run` approves the write | the same | file written, nothing returned |
| child rejects | approves everything | a handler that rejects | no file; a child's reject is still final |
| nested | root approves `std::run` only | a middle program that runs a grandchild inside `handle … with approve`; the grandchild writes | the write surfaces at the root; the test approves it, and the file is written (a resume through two levels) |
| top level | approves `std::run` only | `const text = read(…) with approve` at the top level | the read is rejected with the message that names the setting; the program still runs and returns |
| top level, ruled | a policy rule approves the read | the same | the read happens, nothing returned |
| a relayed agent | approves `std::run` only | calls another agent, whose tool raises | the interrupt reaches the parent with a `from` and still surfaces |
| cannot pause | a served function call | `write … with approve` | failure "Nobody approved"; no file |

A second folder, `tests/agency-js/child-approvals-host-config`, with no
`sandbox` block in its `agency.json`. Its test passes the setting in
`hostConfig`, and runs the first two cases through a pause and a resume:

- with `hostConfig` on the start and on the resume, the write surfaces
  and then runs;
- with no `hostConfig` at all, the file is written and nothing is
  returned (today's behaviour, for a host with a run policy). `vote-child-approve-parent-silent` already pins this in the
Agency tests; this pins it for a host with a run policy.

Run the single files, not the whole suite (`CLAUDE.md`).

## What else the setting changes, when it is on

### The standard library's own approvals inside a child stop counting

The parent cannot tell them from the program's. A grep of `stdlib/` for
`with approve` and `return approve()`, leaving out doc examples, finds
these. Each one, in a child, now needs a rule or a handler in the parent:

| Group | Where | Effect |
| --- | --- | --- |
| A variable read when the module loads | `data/wikidata.agency:43` (`WIKIDATA_USER_AGENT`), `data/finance/edgar.agency:48` (`SEC_USER_AGENT`) | `std::env` |
| A key read in a call | `data/finance/fred.agency:188,209` (`FRED_API_KEY`), `llm.agency:233` (`pickProvider`), `agents/lib/search.agency:75,97` (the search providers' keys) | `std::env` |
| A connector's fetch to its fixed domains | `wikidata`, `usaspending`, `finance/dbnomics`, `finance/edgar`, `finance/fred`, `social/bluesky`, `news/gdelt`, `people/littlesis`, `tech/hackernews`, `tech/yc` | `std::http::fetch`, `fetchJSON` |
| Leaving the shell sandbox | `safeBash.agency:7826` | `std::bash::outsideSandbox` |
| `test()` launching its cases | `agency.agency:717` | `std::run` |
| `askAgent`'s own connect and call | `connect.agency:648,655` | `std::connect`, `std::agentCall` |
| One approval in `vision.agency:25` | | |

### What that does, measured

Run in Perry on 2026-12-17, with the rule always on, the `recommended`
policy plus Perry's rules, and each module learned as a tool (so it runs
in a child):

| Tool | Without the change | With the change |
| --- | --- | --- |
| `std::data/wikidata` `wikidataSearch` | nothing asked | nothing asked, but the load logs "Cannot create checkpoint … use `with approve`" twice: the read of `WIKIDATA_USER_AGENT` fails, so the person's own value is never used |
| `std::data/finance/fred` `fredSeriesInfo` | nothing asked | asks `std::env` for `FRED_API_KEY` |

The fetches are fine: `recommended` approves a GET to a public https
address. The environment reads are not: `recommended` approves ten
variables by name, and these are not among them.

**No rule is added for these reads. They are the person's to decide.**

An earlier draft of this plan added an approve rule for the three
variables to `recommended`, and it was built and then taken out. A rule
matches what is read and not who reads it. So it would also have let a
model read the key with a shell line such as `echo $FRED_API_KEY`, which
asks today. The ten variables `recommended` approves hold no secret, and
`FRED_API_KEY` is one.

So, with the setting on and a connector learned as a tool:

- A read in a call (`FRED_API_KEY`) is a question for the person, like
  any other read of a variable. "Always approve" saves a rule if they
  want one.
- A read when the module loads (`WIKIDATA_USER_AGENT`, `SEC_USER_AGENT`)
  cannot be asked. It is rejected with the message below, and the
  connector goes on with its default user agent.

A connector that runs in the host's own process is not affected: its own
approval still counts there.

### A child's top-level code cannot be asked

Top-level code cannot pause, which is why the runtime tells authors to
write `with approve` there. A child's top-level raise asks the parent too
(`tests/agency/subprocess/handler-reject-child-top-level`). With the
setting on and no parent rule, the parent replies "propagated", which
beats the child's approval, and the child has to pause where it cannot.
Today that ends in `checkpointStore.ts:846`:

> Cannot create checkpoint … Please use `const foo = funcName() with approve` syntax.

The author already did that, so the advice is wrong. The wikidata row
above is this case.

**The result to pin: the raise is rejected, with a reason that names the
cause.** `renderVerdict` (`lib/runtime/interrupts.ts`) already refuses,
as a rejection, an interrupt raised inside a handler function, because
that place cannot pause either. Add the same for top-level code whose
parent's reply forced the pause: when the merged outcome is "propagated",
the parent took part (`resolvedBy` is `"ipc"`), and the stack has no
current node, return a rejection:

> Nobody approved "std::env" for code at the top level of a child
> program, which cannot pause to ask. The parent program sends on what it
> has no rule for (`sandbox.unansweredChildInterrupts`). Add a rule for
> it to the parent's policy.

The raise site gets a failed Result and the module goes on loading, as it
does today after the CheckpointError is turned into a failure. A raise at
the top level of a program with no parent keeps today's error, whose
advice is right there.

### A model call inside a child is not affected

`llm()` raises no interrupt. Its cost already counts against the
parent's guards (`cost-child-spend-in-getcost`,
`cost-guard-trips-on-child-spend`).

## Docs

- `docs/site/guide/agency-config-file.md`: a row for
  `sandbox.unansweredChildInterrupts` under `sandbox.trustedModules`, and
  two sentences on when to set it.
- The `hostConfig` comment in `lib/runtime/invocationOptions.ts`, and the
  guide page for it: "A resume does not remember `hostConfig`. Pass the
  setting on every resume, and merge it into any `hostConfig` you already
  pass. A resume that leaves it out shows no error: the child's approvals
  count again."
- `docs/dev/hosting/per-invocation-config.md`: add the field to the list
  of fields a request's `config` cannot set.
- `docs/dev/agents/approval-policies.md`, "`recommended` approves reading
  ten variables": why it has no rule for the variables the data
  connectors read for themselves.
- `docs/site/guide/handlers.md`, after "The rules of handlers": a short
  section, "Code you run in a child process", with the example at the top
  of this plan and the setting.
- `docs/dev/runtime/subprocess-ipc.md`: the table gets the row for
  `"propagate"`, and a paragraph on who the setting belongs to.
- `docs/dev/runtime/trusted-modules.md`: one line where it says `sandbox`
  is not copied by `parentConfigOverrides`, naming the new field too.
- `docs/dev/agents/approval-policies.md`, "`with approve` in library code
  is one vote": the parent's policy sends it to a person only when the
  parent's handler answers every interrupt, or the setting is on.
- `docs/dev/security/roadmap.md`: a new item under B, beside B1. B3
  (#970) is the same class for `agency run` with no policy, and stays
  open.
- The docstring of `run` in `stdlib/agency.agency`: one sentence naming
  the setting. Rebuild the stdlib docs with `make`.
- `lib/runtime/builtinPolicies.ts`, the comment on `"std::run": approve`:
  "approving the launch grants nothing more" holds only when the parent
  answers every interrupt or has the setting on. Say so.

## Release

One release, 0.57.7. Perry then needs the version, the setting in the
`hostConfig` its driver passes, and the tests already written
(`docs/superpowers/plans/2026-12-17-sandbox-approvals.md` in the Perry
repo, branch `sandbox-approvals`).

## Options not taken

- **Always on, with no setting.** It protects every host with no setup,
  but it reverses the decision `vote-child-approve-parent-silent` pins
  and fails 5 of the 61 sandbox tests. A parent that trusts its child
  would lose a behaviour it relies on.
- **A mark on a child's interrupts that a policy rule can match**
  (`"*": [{ "match": { "sandboxed": "true" }, "action": "propagate" }]`).
  Tried against Perry on 2026-12-17: it works. It asks every host to
  write the rule, and it adds a rule key to the policy format. It can be
  added later if rules that apply only to sandboxed code are wanted.
- **A handler around each `run` call, in the host.** Exact where the host
  makes the call, but a host cannot wrap the calls the standard library
  makes: the brains append learned tools themselves
  (`stdlib/agents/brains/minimal.agency`, `coordinator.agency`).
- **Trusting an approval that came from the standard library or a
  trusted module.** It would keep the connectors' own approvals working
  in a child. But the child would have to say where an approval came
  from, and the parent never believes what a child says about itself
  (`sourceOfChildInterrupt`).
- **(Taken after review.) Keeping the value in the checkpoint, so a
  resume can only tighten it.** This plan first left it out. The PR
  review asked for it: a resume that forgets a security setting should
  not fail open. As built, a checkpoint of a `"propagate"` run carries
  `sendsOnChildInterrupts: true`, and `restoreState` turns the setting
  on from it (`adoptSendsOnChildInterrupts`).
- **(Taken after review.) A test case's scripted `approve` under
  `"propagate"`.** `test()` gives the answers from a handler in the
  parent, so a scripted approve counted as the parent's own, and code
  that could call `testFile` could approve itself through a test file.
  As built, under `"propagate"` a scripted approve returns `pass()`.
- **A flag on the sandboxed compile that refuses code with handlers.**
  It would keep the standard library's own approvals working in a child.
  Sandboxed code could then not use a handler even to reject. Not tried.
