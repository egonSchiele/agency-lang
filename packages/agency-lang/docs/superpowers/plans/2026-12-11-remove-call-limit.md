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

**Review:** `docs/superpowers/plans/2026-12-11-remove-call-limit-review.md`.
This plan includes its changes.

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
at least every 20 seconds once a run has started (`KEEP_ALIVE_MS`), for
a tool call, a chat turn, a scope request and an answer over `parent`,
and it keeps doing so while a paused call waits for its owner. So the
caller fails a request when no byte has arrived for `SILENCE_LIMIT_MS`,
90 seconds, however long it has run.

- **One rule: a request carries a total limit or the silence limit,
  never neither.** The handshake requests pass a total limit. Every
  other request reads its body with the silence limit. A route added
  later cannot forget it.
- **What it adds over the platform.** Node's `fetch` already gives up on
  a body that is silent for 300 seconds. The helper makes that 90
  seconds, and gives a limit at all to a host whose `fetch` has none.
  The comment on `SILENCE_LIMIT_MS` says so, since the comment it
  replaces is where this is explained today.
- **The message is the same on both paths, and true:** "The agent at
  `http://…` stopped answering." Today the plain path would say "Could
  not reach an agent at …", which is false of a call that ran for twenty
  minutes, and the streamed path says "did not answer in time".
  `checkConnection` and `askAgent` are not affected by the wording:
  `checkConnection` sends a handshake of its own.

**Nothing on the agent's side.** A wait ends when the caller's request
closes, which `startListener` already reports through `signal`.

**What nothing catches:** an agent that is alive and stuck still sends
its beat. The caller's own `guard(time: …)` or its user's stop ends such
a call, as they end any other stuck tool call.

## Decisions

1. **90 seconds** for the silence limit: four missed beats.
2. **Before the first byte,** the wait is the platform's. The agent's
   `tools` node runs before the beat starts and can call a model. Node's
   `fetch` gives up at 300 seconds with no headers, which is today's
   behavior for an agent that sends no beat.
3. **`PausedCall.deadline` and the `"deadline"` reason are removed** from
   `agency-lang/serve`. This is a breaking change, and BMO reads
   `paused.deadline`.
4. **The signal becomes required** on every type that carries it. With
   no deadline, a listener of an app's own that passes no signal would
   hold a paused call forever.

## Tasks

### Task 1: make the signal required

First, so the type checker lists every place that relied on the deadline
to end a wait, and no commit in the middle has a wait that cannot end.

Files: `lib/serve/agent/agentHandler.ts`, `callerChannel.ts`,
`pausedCalls.ts`, their tests and helpers.

- [ ] `AgentRequest.signal`, `RunOfCaller.signal`
      (`callerChannel.ts`) and `CallerWait.signal` (`pausedCalls.ts`)
      become required. Say why in `AgentRequest.signal`'s comment.
- [ ] Fix every caller and test the checker names.

### Task 2: the caller's side

Files: `lib/runtime/connections/agentClient.ts`,
`lib/runtime/connections/streamLines.ts`, their tests.

- [ ] Add `SILENCE_LIMIT_MS = 90_000` beside `HANDSHAKE_LIMIT_MS`, with
      the comment described above.
- [ ] `AgentClientDeps` gains an optional `silenceLimitMs`, which
      defaults to `SILENCE_LIMIT_MS`. It is how a test shortens the
      limit, as `fetch` is how a test scripts the network.
- [ ] Add one helper that reads a response's body and aborts when no
      chunk arrives within the limit. A white-space chunk counts as a
      chunk. Build it on `setTimeout` and an `AbortController`, not
      `AbortSignal.timeout`, so a fake clock controls it.
- [ ] `send` and `openStream` apply the one rule: a request with a
      total limit is read as today, and any other is read with the
      helper. Calls, answers and scope requests pass no total limit.
- [ ] Both paths fail with "The agent at `…` stopped answering." when
      the silence limit ends a request.
- [ ] Delete `CALL_LIMIT_MS` and the `limitMs` parameter of `callTool`.
- [ ] Tests, with a fake clock: a reply that takes longer than any old
      limit is read; a body that goes silent fails after the limit, on
      the plain path and on the streamed path, with the message
      checked on each; the keep-alive space resets the limit; a scope
      request is covered; the run's own abort still throws. Delete "is
      thirty minutes".

### Task 3: the agent's side, a run with a parent

Files: `lib/serve/agent/callerChannel.ts`, `callerPauses.ts`, tests.

- [ ] Remove `deadline` from the channel's run and the timer in
      `awaitDecision`. An interrupt is rejected with
      `CALLER_DID_NOT_ANSWER` only when the request's signal has
      aborted or the request is over (`close`).
- [ ] Remove `waitLimitMs` from `createCallerParents`.
- [ ] Tests: replace "rejects what waits at the deadline, with no
      signal" with "an interrupt raised long after the request arrived
      is sent, and waits".

### Task 4: the agent's side, the owner is asked

Files: `lib/serve/agent/pausedCalls.ts`, `agentHandler.ts`,
`createAgentHandler.ts`, `agentTestHelpers.ts`, `ownerPrompt.ts`, tests.

- [ ] Remove the deadline from `hold`, `settle` and `answer`: an entry
      leaves when it is answered or when the caller's signal aborts.
- [ ] Remove `PausedCall.deadline`, the `"deadline"` value of
      `PausedCallEndReason`, the `waitLimitMs` option, and
      `CallerWait.receivedAt`, which exists only to compute the
      deadline.
- [ ] Tests: drop the deadline cases in `pausedCalls.test.ts` and
      `agentOwner.integration.test.ts`; keep and extend the
      `callerLeft` cases.

### Task 5: what else names the number

- [ ] `lib/agents/agency-agent/served.agency`: the answering budget is
      "25 minutes, under the half hour a caller waits". Keep the budget,
      as a guard of the agent's own, and reword the comment.
- [ ] `lib/runtime/connections/remoteRun.ts`, the comment on
      `deliverDecision`: it explains the retry by the other run waiting
      "thirty minutes after the call arrived". Rewrite the reason, not
      the number: the other run now waits until the call ends, so a lost
      decision would hang the call until a person stops it, and the
      retry is still right.
- [ ] Search for "thirty", "30 minutes" and "half hour" in `lib`,
      `stdlib` and `docs`, and fix what is about connections.

### Task 6: docs

- [ ] `docs/site/guide/connecting-agents.md`: "How long the caller
      waits", the `askAgent` note "A call waits at most 30 minutes in
      all", the proxy section's "up to thirty minutes" (the advice that
      a quiet-connection limit over 20 seconds is fine stays), and the
      `deadline` and `onPausedCallEnded` text.
- [ ] `docs/dev/hosting/agent-connections.md`: "When the caller stops
      waiting", "A reply that takes a long time", "Decisions" (a
      decision that does not come), "A call", "A call over `parent`"
      (the same reason as the `deliverDecision` comment), "Behind a
      proxy", and the listener's duties.
- [ ] `docs/dev/agents/agent-listening.md`: the budget line.
- [ ] Run `make` so `stdlib/docs` follows `docs/site`.
- [ ] Changelog: the removed fields and the required `signal`, marked
      breaking.

### Task 7: check against a real listener

In TypeScript, in `lib/serve/agent/listen.integration.test.ts`, which
already calls `callTool` against a real `startListener`. Each passes a
short `silenceLimitMs`. `tests/agency-js/connection-parent` stays as it
is: Agency code has no way to shorten the limit, and a knob only a test
uses is not worth adding.

- [ ] A tool that sleeps for several silence limits, served with a
      short `keepAliveMs`, is answered.
- [ ] A plain `http` server that writes its headers and one space, and
      then nothing, fails after the silence limit with the message
      above. The other side has to stay connected and stop writing: a
      listener that is stopped closes its sockets, which is today's
      "stopped before its reply was whole" and tests nothing new.

By hand, against the Daytona sandbox of
`~/agency-evals/daytona-connection-test`:

- [ ] Add a tool to Hawk (`remote/hawk.agency`) that sleeps for 31
      minutes, and ask Hawk to call it. The call finishes.
- [ ] This is also the first measurement of Daytona's proxy past 340
      seconds. Write the result in the dev doc's "Behind a proxy",
      whichever way it goes. A proxy that ends the call is not
      something this change can fix.

## What this does not change

- **A dropped connection still stops the run.** A caller that hangs up,
  or whose network drops, ends the agent's work. Starting work, leaving,
  and coming back for the result is a separate design.
- **A caller with no scope still holds its request open** while the
  agent's owner decides, for as long as the caller's process lives. It
  has no checkpoint of that wait. Giving it one is a separate design.
- **A proxy's own limits.** A proxy that caps a request's total time
  still ends a long call.

## Follow-up outside this repo

- BMO: remove the timer that reads `paused.deadline`
  (`~/bmo/src/backend/lib/agents/waitingQuestions.ts`, about line 283),
  when it takes this version. A waiting question then leaves only
  through `ended` or an answer. Its `ended` handler ignores the reason,
  so nothing else changes. BMO serves through `listen`, which passes a
  signal, so the required `signal` does not affect it.
