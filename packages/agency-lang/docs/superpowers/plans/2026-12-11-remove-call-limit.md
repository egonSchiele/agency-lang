# Remove the 30-minute limit on calls between agents

**Goal:** A call to a connected agent can take as long as the work takes.
Nothing in a connection ends a call, or rejects an interrupt, because 30
minutes passed.

**Why:** Agency bounds work with guards, and waits on a person with an
interrupt and a checkpoint. A fixed limit in the connection code does
neither job. It was added with the first connection PRs (#1620, #1621),
when a paused call was held in memory with the caller's request open and
needed some end. Since scopes (#1631–#1635) a paused call of a caller
with the `parent` scope is on disk and has no limit, but the same
constant still caps every stretch of work between two pauses.

**Not a prerequisite** for running commands in a cloud sandbox. It is
needed before a cloud agent does long work with few approvals, which is
what an approve-all policy in a throwaway container produces.

**Spec:** None. This plan comes from the conversation of 2026-12-11.

## What the limit does today

`CALL_LIMIT_MS` (`lib/runtime/connections/agentClient.ts`) is 30 minutes.

| Where | What it does | File |
| --- | --- | --- |
| Caller, a plain call | Aborts the request at 30 minutes | `agentClient.ts`, `callTool` → `send` |
| Caller, a call or an answer over `parent` | Aborts the stream at 30 minutes | `agentClient.ts`, `openCall`, `openAnswers` → `openStream` |
| Caller, asking for a scope | Aborts the request at 30 minutes | `agentClient.ts`, `requestScopes` |
| Agent, a run whose caller is its parent | Rejects an interrupt raised more than 30 minutes after the request arrived, and rejects every waiting one at that time | `lib/serve/agent/callerChannel.ts` (`run.deadline`), set in `callerPauses.ts` |
| Agent, a caller with no scope, owner asked | Stops waiting for the owner 30 minutes after the request arrived | `lib/serve/agent/pausedCalls.ts` (`deadline`, `giveUp`) |

The fourth row is the one that is easy to miss. With only the caller's
cap removed, an agent that works for 31 minutes and then asks for an
approval has that approval rejected with "The caller did not answer."

`HANDSHAKE_LIMIT_MS` (30 seconds, for Connect, List, Describe, Check and
a decision) stays. Those do no work on the other side.

## What replaces it

**A silence limit on the caller's side.** `agency listen` sends a byte
at least every 20 seconds once a run has started (`KEEP_ALIVE_MS`). So
the caller fails a call when no byte has arrived for `SILENCE_LIMIT_MS`,
90 seconds, however long the call has run. That catches an agent that
died and a network that dropped. The failure is the existing
`unreachable` answer, so `checkConnection` and `askAgent` behave as they
do now.

**Nothing on the agent's side.** A wait ends when the caller's request
closes, which `startListener` already reports through `signal`.

**What nothing catches:** an agent that is alive and stuck still sends
its beat. The caller's own `guard(time: …)` or its user's stop ends such
a call, as they end any other stuck tool call.

## Decisions to confirm before starting

1. **90 seconds** for the silence limit: four missed beats.
2. **Before the first byte,** leave the wait to the platform. The agent's
   `tools` node runs before the beat starts and can call a model. Node's
   `fetch` gives up at 300 seconds with no headers, which is today's
   behavior for an agent that sends no beat.
3. **`PausedCall.deadline` and the `"deadline"` reason are removed** from
   `agency-lang/serve`. This is a breaking change. BMO reads both
   (`~/bmo/src/backend/lib/agents/waitingQuestions.ts`) and needs a small
   change when it takes this version.
4. **`AgentRequest.signal` becomes required.** With no deadline, a
   listener of an app's own that passes no signal would hold a paused
   call forever.

## Tasks

### Task 1: the caller's side

Files: `lib/runtime/connections/agentClient.ts`,
`lib/runtime/connections/streamLines.ts`, their tests.

- [ ] Add `SILENCE_LIMIT_MS = 90_000` beside `HANDSHAKE_LIMIT_MS`, with
      the reason in its comment.
- [ ] Add one helper that reads a response's body and aborts when no
      chunk arrives within a limit. A white-space chunk counts as a
      chunk. Use it in `streamedCall` and in the plain read of `send`
      for a call.
- [ ] `RequestOptions.limitMs` becomes a total limit that is optional:
      the handshake requests pass `HANDSHAKE_LIMIT_MS`, and calls,
      answers and scope requests pass none.
- [ ] Delete `CALL_LIMIT_MS` and the `limitMs` parameter of `callTool`.
- [ ] Tests: a reply that takes longer than any old limit is read (fake
      clock); a body that goes silent fails as `unreachable` after the
      silence limit; the keep-alive space resets the limit; the run's
      own abort still throws. Delete "is thirty minutes".

### Task 2: the agent's side, a run with a parent

Files: `lib/serve/agent/callerChannel.ts`, `callerPauses.ts`, tests.

- [ ] Remove `deadline` from the channel's run and the timer in
      `awaitDecision`. An interrupt is rejected with
      `CALLER_DID_NOT_ANSWER` only when the request's signal has
      aborted or the request is over (`close`).
- [ ] Remove `waitLimitMs` from `createCallerParents`.
- [ ] Tests: replace "rejects what waits at the deadline, with no
      signal" with "an interrupt raised long after the request arrived
      is sent, and waits".

### Task 3: the agent's side, the owner is asked

Files: `lib/serve/agent/pausedCalls.ts`, `agentHandler.ts`,
`createAgentHandler.ts`, `agentTestHelpers.ts`, `ownerPrompt.ts`, tests.

- [ ] Remove the deadline from `hold`, `settle` and `answer`: an entry
      leaves when it is answered or when the caller's signal aborts.
- [ ] Remove `PausedCall.deadline`, the `"deadline"` value of
      `PausedCallEndReason`, and the `waitLimitMs` option.
- [ ] Make `AgentRequest.signal` required, and say why in its comment.
- [ ] Tests: drop the deadline cases in `pausedCalls.test.ts` and
      `agentOwner.integration.test.ts`; keep and extend the
      `callerLeft` cases.

### Task 4: what else names the number

- [ ] `lib/agents/agency-agent/served.agency`: the answering budget is
      "25 minutes, under the half hour a caller waits". Keep the budget,
      as a guard of the agent's own, and reword the comment.
- [ ] Search for "thirty", "30 minutes" and "half hour" in `lib`,
      `stdlib` and `docs`, and fix what is about connections.

### Task 5: docs

- [ ] `docs/site/guide/connecting-agents.md`: "How long the caller
      waits", the `askAgent` note "A call waits at most 30 minutes in
      all", the proxy section's two "thirty minutes", and the
      `deadline` and `onPausedCallEnded` text.
- [ ] `docs/dev/hosting/agent-connections.md`: "When the caller stops
      waiting", "A reply that takes a long time", "Decisions" (a
      decision that does not come), "A call", "A call over `parent`",
      "Behind a proxy", and the listener's duties.
- [ ] `docs/dev/agents/agent-listening.md`: the budget line.
- [ ] Run `make` so `stdlib/docs` follows `docs/site`.
- [ ] Changelog: the two removed fields and the required `signal`,
      marked breaking.

### Task 6: check against a real agent

- [ ] In `tests/agency-js/connection-parent`, add a case with a short
      silence limit injected: a served tool that sleeps past it while
      the beat runs is answered, and one whose listener is stopped
      mid-call fails as unreachable.
- [ ] By hand, against the Daytona sandbox of
      `~/agency-evals/daytona-connection-test`: a chat turn that works
      for more than 30 minutes with no approval finishes.

## What this does not change

- **A dropped connection still stops the run.** A caller that hangs up,
  or whose network drops, ends the agent's work. Starting work, leaving,
  and coming back for the result is a separate design.
- **A caller with no scope still holds its request open** while the
  agent's owner decides, for as long as the caller's process lives. It
  has no checkpoint of that wait. Giving it one is a separate design.
- **A proxy's own limits.** A proxy that caps a request's total time
  still ends a long call. Daytona's passed 340 seconds in a test; longer
  is unmeasured.

## Follow-up outside this repo

- BMO: stop reading `paused.deadline` and drop the `"deadline"` branch
  in `waitingQuestions.ts`, when it takes this version.
