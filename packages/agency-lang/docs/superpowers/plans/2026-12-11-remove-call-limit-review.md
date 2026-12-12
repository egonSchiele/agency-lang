# Review: Remove the 30-minute limit on calls between agents

Plan: `docs/superpowers/plans/2026-12-11-remove-call-limit.md`, at
commit `0d852aebc`.

## Verdict

The plan's goal is right, and its map of the limit is accurate. I
checked each row of "What the limit does today" against the code, and
each one is where the plan says it is. The fourth row (the parent run's
deadline in `callerChannel.ts`) is the one a shorter plan would miss,
and the plan has it.

Two things need changing before it is built. The end-to-end test in
Task 6 cannot be written as described. And the plan does not say what
message a caller gets when the silence limit ends a call. The message it
implies is wrong for a call that ran for twenty minutes. The other points
below are smaller.

## What I checked and found correct

- `CALL_LIMIT_MS` is used by `callTool`, `requestScopes`, `openCall`
  and `openAnswers` (`agentClient.ts:606`, `:632`, `:866`, `:901`), and
  by the agent side through `waitLimitMs` (`agentHandler.ts:516`).
- The parent run's deadline is set from `receivedAt + waitLimitMs`
  (`callerPauses.ts:91`) and enforced in two places in
  `callerChannel.ts`: the timer at `:133` and the check at `:156`.
- The owner-asked deadline is in `pausedCalls.ts`: the timer in `hold`
  (`:313`) and the deadline carried through `answer` (`:377`) and
  `settle` (`:398`).
- `agency listen` sends a space every 20 seconds once a run has started
  (`keptAliveReply.ts:17`), and it does so for a tool call, a chat turn,
  a scope request (`scopes.ts:124`) and an answer over `parent`
  (`callerPauses.ts:231`). The beat keeps going while a paused call
  waits for the owner, because the reply is not finished until
  `settle` resolves. So a 90-second silence limit will not end a call
  that is waiting for a person.
- A caller that hangs up aborts `gone.signal` in `startListener`
  (`agentServer.ts:108`), and both waits on the agent's side already
  listen to that signal. Removing the deadline leaves a working way to
  end each wait.
- BMO reads `paused.deadline` (`~/bmo/src/backend/lib/agents/waitingQuestions.ts:283`)
  to schedule the removal of a waiting question. BMO serves through
  `listen`, which passes a signal, so making `signal` required does not
  affect it.

## Changes the plan needs

### 1. Task 6 cannot inject a silence limit, and stopping the listener does not test it

The plan says to add a case to `tests/agency-js/connection-parent` "with
a short silence limit injected". That test calls the other agent from
Agency code (`agent.agency`), and Agency code builds its client
dependencies in `depsOf` (`lib/stdlib/connect.ts:24`) from the run. There
is no way for the test to reach `SILENCE_LIMIT_MS` from there. The plan
does not name a way, and adding a config option only a test uses would
be a new knob for no user.

The second case, "one whose listener is stopped mid-call fails as
unreachable", tests something else. Stopping a listener closes its
sockets. The caller then sees the body end, and `readStream` returns
"stopped before its reply was whole" (`agentClient.ts:778`). That is
today's behavior, and it happens with or without a silence limit. To
test the silence limit, the other side has to stay connected and stop
writing.

Recommendation: give `AgentClientDeps` an optional `silenceLimitMs`,
which defaults to `SILENCE_LIMIT_MS`. `AgentClientDeps` is already how
tests swap in `fetch`. Then write both cases in TypeScript, in
`lib/serve/agent/listen.integration.test.ts`, which already calls
`callTool` against a real `startListener`:

- A tool that sleeps for several silence limits, served with a short
  `keepAliveMs`, is answered.
- A plain `http` server that writes the headers and one space and then
  nothing fails after the silence limit.

The `connection-parent` test can stay as it is.

### 2. Name the failure message, and pick one that is true

The plan says "The failure is the existing `unreachable` answer, so
`checkConnection` and `askAgent` behave as they do now." There are two
problems with that sentence.

First, the plain path turns `unreachable` into "Could not reach an agent
at `…`" (`agentClient.ts:353`). A model that reads this after a call ran
for twenty minutes is told something false, and it may conclude the
address is wrong. The streamed path does not go through `Answer` at all.
It reports through `brokenOff` (`agentClient.ts:740`), which today says
"did not answer in time" when the limit fires.

Second, the message does not change what `checkConnection` does.
`checkConnection` sends its own handshake request (`_checkConnection`,
`connect.ts:123`). `askAgent` calls it after any failed call
(`stdlib/connect.agency:547`). So the plan is free to choose the
message.

Recommendation: one message for both paths, for example "The agent at
`http://…` stopped answering." Add it to Task 1, and add a test for each
path that checks the text.

### 3. Give every long request a silence limit, including scope requests

Task 1 removes the total limit from calls, answers and scope requests,
and uses the new helper only "in `streamedCall` and in the plain read of
`send` for a call". A scope request (`requestScopes`) then has neither
limit. It waits for a policy or an owner, and the agent keeps it alive
(`scopes.ts:124`), so it can use the silence limit the same way a call
does.

Recommendation: one rule in `send` and `openStream`. A request carries
either a total limit or the silence limit, never neither. The handshake
requests pass a total limit. Every other request reads its body with the
silence limit. This also removes the need to remember the helper when a
new route is added.

### 4. Make the signal required first, and on every type that carries it

Task 3 makes `AgentRequest.signal` required. Two more types carry the
same signal as optional, and the deadline is what covered a missing one:

- `RunOfCaller.signal` is `AbortSignal | undefined` (`callerChannel.ts:43`).
- `CallerWait.signal` is `AbortSignal | undefined` (`pausedCalls.ts:76`).

Both should become required. Do this as the first task, before the
deadlines are removed. The type checker then lists every place that
relied on the deadline to end a wait, and no commit in the middle of the
work has a wait that cannot end.

`CallerWait.receivedAt` (`pausedCalls.ts:80`, set at
`agentHandler.ts:216`) exists only to compute the deadline. Remove it in
the same change.

### 5. Task 6's manual check needs a tool that runs for 31 minutes

The Daytona sandbox serves Hawk (`remote/hawk.agency`). Its only tool is
`whereAmI`, and its chat node calls a model. A chat turn that "works for
more than 30 minutes with no approval" will not happen on its own. The
plan should say what makes it long: for example, add a tool to Hawk that
sleeps for 31 minutes, and ask Hawk to call it.

The plan says Daytona's proxy is measured only to 340 seconds. This
check is also the first measurement past that. If the proxy ends the
call, the plan cannot fix that. Say in Task 6 that the result goes in
the "Behind a proxy" section of the dev doc either way.

## Smaller points

- **Node already has a 300-second silence limit.** The comment above
  `CALL_LIMIT_MS` (`agentClient.ts:538`) says Node's `fetch` gives up
  when the body is silent for 300 seconds. So on Node, removing the
  total limit with no helper would still end a call to a dead agent,
  after five minutes. The plan should say what the helper adds: 90
  seconds in place of 300, and a limit at all on a host whose `fetch`
  has none. Put that in the comment on `SILENCE_LIMIT_MS`, since the old
  comment it replaces is where this is explained today.
- **Use `setTimeout` in the helper.** The plan's tests use a fake clock.
  The current code uses `AbortSignal.timeout`, and I did not confirm
  that vitest's fake timers control it. A helper built on `setTimeout`
  and an `AbortController` avoids the question.
- **`remoteRun.ts:152` explains a retry with the deadline.** The comment
  on `deliverDecision` says the other run waits "thirty minutes after
  the call arrived, and then counts a rejection". After this change it
  waits until the call ends. The retry is still right, because a lost
  decision would otherwise hang the call until a person stops it. Task
  4's search finds the word, but the reason in the comment has to be
  rewritten. Name it in Task 4 so it is not fixed with a one-word edit.
  The dev doc says the same thing at `agent-connections.md:1462`.
- **The BMO follow-up is smaller than written.** BMO's `ended` handler
  ignores the reason (`waitingQuestions.ts:286`), so there is no
  `"deadline"` branch to drop. The change is the timer at `:283`, which
  should go: a question now leaves only through `ended` or an answer.
- **The guide's proxy advice still holds.** "A limit on how long a
  connection may stay quiet is fine if it is over 20 seconds"
  (`connecting-agents.md:696`) stays true. The line above it, "up to
  thirty minutes", is the one to change. Task 5 lists both "thirty
  minutes" in that section, which covers it.
