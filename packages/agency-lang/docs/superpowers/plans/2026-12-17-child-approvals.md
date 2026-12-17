# A child process cannot approve its own actions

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

A host whose policy has no rule for that write never hears about it as a
question. The file is written.

This was found in Perry on 2026-12-17 and checked by running it:

| Where the code ran | Policy | Result |
| --- | --- | --- |
| A learned tool from a file (`learn`) | only `std::run` approved | file written, nobody asked |
| A program for `runAgency` (the `script` pack) | only `std::run` approved | file written, nobody asked |
| The same tool, written without `with approve` | only `std::run` approved | the person is asked |

### Why it happens

The handler chain spans both processes, and the child merges the two
halves (`mergeChainOutcomes` in `lib/runtime/interrupts.ts`). The table
in `docs/dev/runtime/subprocess-ipc.md` has this row:

| Child chain | Parent chain | Combined outcome |
| --- | --- | --- |
| approve | noResponse | approve |

The row is on purpose (`tests/agency/subprocess/vote-child-approve-parent-silent`).
It treats the child as part of the program, so its vote counts like any
other handler's.

That is wrong for the code a child usually runs. `compile` is the
sandboxed compile. Its input is source a model wrote or a file someone
dropped in a folder. Three places in this repo already say the child is
trusted less than the parent, or promise that it cannot act alone:

- `lib/runtime/ipc.ts`: "a child process is trusted less than this one".
- `lib/runtime/builtinPolicies.ts`, on approving `std::run`: "the code it
  runs raises its own effects back through this same policy, so approving
  the launch grants nothing more".
- `docs/dev/agents/self-writing-agent.md`: "generated code cannot do
  anything the user has not approved".

The promise holds in `agency agent`, because `cliPolicyHandler` answers
every interrupt: a rule, a prompt, or a rejection. It never stays silent.

It does not hold for a host that gives the run a policy
(`InvocationOptions.policy`, `agency run --policy`, `createAgentHandler`).
That handler (`makeRunPolicyHandler`) answers only what a rule matches.
For anything else it stays silent, and the child's approval stands.
Perry is such a host. So is any served agent that runs generated code.

A host cannot fix this with a catch-all rule (`"*": propagate`). A rule
cannot tell the child's raise from the host's own, so the rule also
overrides every approval the host's own code gives. In Perry that broke
session start (checked by running it).

## The change

When the parent answers an interrupt that a child process raised, and
the parent's chain has no answer, the parent replies **propagated**. It
used to reply **noResponse**.

Propagate beats approve in the merge, so the child's own approval no
longer settles anything. The interrupt goes to the person, as it does
when the child has no handler at all.

The new table:

| Child chain | Parent chain | Combined outcome |
| --- | --- | --- |
| reject | (never consulted) | reject |
| any | reject | reject |
| any | propagate | propagate to user |
| propagate | approve | propagate to user |
| approve | approve | approve |
| noResponse | approve | approve |
| approve | **no answer** | **propagate to user** (was approve) |
| noResponse | no answer | propagate to user |

In words: **a child's approval counts only when the parent approves too.**
A child can still reject, and can still send a question on to the person.

### What does not change

- **Another agent** (a connection with the `parent` scope). Its own
  handlers and serving policy still decide first, on its own machine. Only
  a child process is covered: `session.source === undefined`.
- **`agency agent`.** Its handler never gives "no answer", so the new
  branch is never reached.
- **A rule or a parent handler that approves.** The parent's answer is
  then "approved", and the action runs without a question.
- **A parent rejection.** Still final.
- **A run that cannot pause** (a served function call). It already turns
  "propagated" into a rejection (`outcomeForRunThatCannotPause`). A
  child's self-approved action there is now refused with "Nobody
  approved …", where before it ran.

### Nested children

A grandchild's interrupt goes to the middle process, which merges its own
chain with the root's answer and reports the result. The root now replies
"propagated" to the middle process when it has no answer. Propagate wins
the middle merge, so a middle process cannot approve for a grandchild
either.

## The code

One file changes: `lib/runtime/ipc.ts`.

Add a small pure function beside `sourceOfChildInterrupt`:

```ts
/** What this process tells a child about an interrupt the child raised.
 *  A child process is trusted less than this one, so its own approval
 *  must not stand alone: "no answer" here becomes "propagated", which
 *  beats an approval in the child's merge. Another agent (a session with
 *  a source) keeps the outcome as it is. */
export function outcomeForChild(
  source: InterruptSource | undefined,
  outcome: HandlerChainOutcome,
): HandlerChainOutcome {
  const fromChildProcess = source === undefined;
  return fromChildProcess && outcome.kind === "noResponse" ? { kind: "propagated" } : outcome;
}
```

Use it in `handleChildInterrupt`:

```ts
session.sendDecision(
  msg.interruptId,
  outcomeForRunThatCannotPause(stored.ctx, effect, outcomeForChild(session.source, outcome)),
);
```

`mergeChainOutcomes` does not change. The parent's side is the right
place: the parent is the trusted process, so the rule does not depend on
what the child's runtime does with the reply.

This change was tried on 2026-12-17 (and reverted): it builds, and it
closes both cases in the table at the top.

## Tests

### Tests that flip

Running `tests/agency/subprocess` with the change, 5 of 61 files fail.
Each one has a child that approves itself under a silent parent, which is
the behaviour being removed.

| Test | What to do |
| --- | --- |
| `vote-child-approve-parent-silent` | Rename to `vote-child-approve-parent-silent-asks`. Expect the interrupt to surface, answer it in the test's `interrupts`, and expect the same output. |
| `nested-basic` | Give the parent a handler that approves, or answer the surfaced interrupt. |
| `pause-fork-mixed` | The third interrupt (`std::bash`) now surfaces. Add its answer. |
| `pause-then-child-handler` | The second interrupt (`std::bash`) now surfaces. Add its answer. |
| `run-function`, one case of 16 | "Continue the function?" now surfaces. Add its answer. |

### New tests

In `tests/agency/subprocess/`:

- `vote-child-approve-parent-approve`: both approve, the action runs, no
  question.
- `vote-child-approve-parent-rejects`: the parent's rejection wins
  (`vote-child-reject-parent-approve` covers the other direction).
- `nested-middle-cannot-approve`: a grandchild's write, approved by the
  middle process, with a silent root: the question surfaces.

In `tests/agency-js/` (a host with a run policy, as Perry is):

- `policy-child-self-approve`: a child writes `with approve`. With a
  policy that has no rule for the write, the run returns the interrupt.
  With an approve rule, the write happens and nothing is returned.
- The same child under a run that cannot pause: the write fails with
  "Nobody approved".

In `lib/runtime/ipc.test.ts`, unit tests for `outcomeForChild`: each of
the four outcomes, with and without a source.

Run the single files that changed, not the whole suite (`CLAUDE.md`).

## What else this changes

- **The standard library's own approvals inside a child stop counting
  too.** The parent cannot tell them from the program's. Two are reachable
  from generated code:
  - Safe Bash approves leaving the shell sandbox itself when no rule
    decides (`stdlib/safeBash.agency`). In a child, with no parent rule
    for `std::bash::outsideSandbox`, that now asks. `recommended` and
    Perry both have a rule for it, so neither changes.
  - The data connectors approve their own fetches to their fixed domains
    (`connectorFetch(…) with approve` in `stdlib/data/wikidata.agency`,
    and the note in `stdlib/data/connector.agency`), and
    `stdlib/vision.agency` has one approval of its own. A host that learns
    one of these modules as a tool runs it in a child, so its fetch now
    needs a parent rule. `recommended` approves a GET to a public https
    address, which should cover the connectors. **Not yet run:** learn
    `std::wikidata` under `recommended` with this change and call
    `search`, and confirm nothing asks. Do this before the release.
- **A program that runs its own trusted code in a child** and relied on
  that code's `with approve` now gets a question. The fix on its side is a
  handler around the `run` call that approves what it means to allow.
  `testFile` already works this way: its scripted answers are parent-side.
- **A model call inside a child is not affected.** `llm()` raises no
  interrupt. Its cost is already counted against the parent's guards
  (`cost-child-spend-in-getcost`, `cost-guard-trips-on-child-spend`).

## Docs to update

- `docs/dev/runtime/subprocess-ipc.md`: the table, and the line "The
  parent reports; the child decides": the parent never reports silence to
  a child process.
- `docs/dev/agents/approval-policies.md`, "`with approve` in library code
  is one vote": say that in a child program it counts only with the
  parent's approval.
- `docs/dev/security/roadmap.md`: add this as a fixed item under B, next
  to B1. B3 (#970) is the same class for `agency run` with no policy and
  stays open.
- `docs/site/guide/handlers.md`, after "The rules of handlers": one
  paragraph and an example, saying that code run with `run` or `runCode`
  cannot approve itself.
- The docstring of `run` in `stdlib/agency.agency`: the same sentence.
  Rebuild the stdlib docs with `make`.

## Release

One release, 0.57.7. Perry needs nothing else from agency-lang for this
(its plan: `docs/superpowers/plans/2026-12-17-sandbox-approvals.md` in
the Perry repo).

## The option not taken

**Fix it only in Perry,** with a handler that propagates when Perry is
answering a child and no rule matches. It needs no release, but it is not
exact. The only signal a handler has is `isAnsweringSubprocess()`, a
count for the whole process. While one child is being answered, Perry's
own raises in other branches would be treated as the child's, and Perry's
own approvals would be overridden at random. It would also leave every
other host with the hole.
