# Architecture review: agent sessions that talk to each other

Reviewed: `2026-12-05-agent-sessions-talk.md`. Nothing in the plan is changed by this file.

## Verdict

The plan would work, but it builds a second copy of something the agent already has. The answering agent in the plan is `agency agent -p`: one message, nobody to ask, nothing saved. Finding 1 says to build on that. It removes most of the new setup code and two of the plan's six decisions.

Finding 2 is not a defect. It is a plain statement of what the user would get, which is less than "sessions talking", and the owner should read it before approving.

## Does the plan meet the goal?

The goal as the owner stated it: "multiple agency agent sessions running that can all talk to each other."

**What the plan delivers is narrower.** Session A can ask a question, and a new read-only agent in session B's folder answers it. B's own agent, the one with the morning's conversation, takes no part. B's user sees nothing. B's agent does not know it happened and cannot be told. B cannot ask A unless A is also serving.

This follows from a decision the owner made (each connection gets its own conversation), and it is a reasonable first step. But a user who reads "sessions talk to each other" will expect B's session to know what it was asked. The plan's own heading and the `--serve` line it prints should say what is true: "other agents can ask questions about this folder".

## Findings

### 1. The answering agent is the one-shot agent. Build on it.

`oneShot` in `lib/agents/agency-agent/agent.agency` is described in its own comment as "one message to a session that saves nothing, with no one to ask. What no rule decides is declined with a reason the model reads." That is the plan's answering agent, already written:

| The plan builds | `oneShot` already has |
| --- | --- |
| A hard-coded `recommended` policy, and a rule that everything else is rejected | `cliPolicyHandler(interactive: false)` under the policy the user's own flags and files resolve to |
| Its own model setup from the flags | The same startup every `-p` run goes through |
| No grounding | `setGrounding(groundingText(...))`: the date, the folder, the project's `AGENTS.md` |
| `agencyAgent(message)` with default tools | `runTurnResult`, with the user's learned tools, skills, and instructions |

**Recommendation.** Split `oneShot` into a function that returns the reply and a caller that prints it and the cost. The `chat` node calls the first. Then the answering agent behaves the way `agency agent -p "…"` behaves in that folder, which a user can already try and already understands.

What this changes in the plan:

- **Decision 1 goes away as a new rule.** "Read-only, never prompts" becomes "it runs as `-p` does". If `-p`'s policy lets a write through, so does this, and the user controls that with the flags they already know.
- **Finding 1 of the plan changes.** The one-shot path imports `trace.agency`, and the trace prints when `isInteractive()` is true, which is the default. The answering run has to call `setInteractive(false)`, as a `-p` run does. The plan's separate file that avoids the import is no longer needed. The test that nothing is printed in B's terminal matters more.
- **`finishUnfinishedTask`**, the loop that gives a one-shot run more turns when its reply says work remains, needs a decision: keep it for an answering run, or not. I would leave it out, since a question is not a task.

What I did not check: which policy a `-p` run uses when the user gave no flag. The builder should read `getPolicyForAgent` and state it in the plan, because it becomes what another agent's question runs under.

### 2. In the session's process, or beside it

The plan runs the listener and every answering run inside the session's own process. Finding 3 of the plan says the answering run shares almost nothing with the session. So what does being in the same process buy, in this version? One command to start it, and a listener that ends with the session. Nothing else.

What it costs: a coordinator turn for another agent runs in the process the user is typing into. Its memory, its open model connections, and any bug in it are the session's.

The alternative is for `--serve` to start `agency serve agent` on the answering file as a child process, the way BMO runs its model workers. The session is isolated, and the printing problem cannot happen.

**Recommendation: stay in the process, knowingly.** The later steps the owner has in mind (B approving a write at its own prompt, a policy per caller) need B's terminal, and a child process would have to send every question back to its parent to reach it. Add one test: an answering run that throws does not end the session or print in it.

### 3. Two more tools in every user's context

`listAgents` and `askAgent` go into `cliTools()`, so their descriptions are sent with every coordinator turn of every session, including the sessions of users who never serve. `docs/dev/agents/why-the-agent-writes-tools.md` is about this cost.

**Recommendation.** Add the two tools to a turn only when the registry has another session in it. `cliTools()` is already built per turn, and the MCP tools arrive the same way. A user with nothing serving pays nothing.

### 4. Thirty minutes applies to every agent call

`CALL_LIMIT_MS` is one number for every call through `std::connect`. Raising it helps a long coordinator turn and an owner who is slow to approve. It also means a tool on a hung agent holds its caller for thirty minutes where it held it for five. A model that called such a tool waits that long before it can do anything else.

This is the owner's call and he has made it. The plan should say it in "Decisions for the owner" in these words, and PR 1's description should too.

### 5. `--serve-max-cost` is a flag with no user yet

Nobody has run this feature. A constant is enough until someone finds $2 wrong. Cut the flag, keep the limit.

### 6. The registry repeats code that exists

`lib/debugger/attach/registry.ts` already keeps one record per running program in a private directory, removes the records of programs that have exited (`removeStale`), and removes its own on exit. The plan describes the same three behaviors for a new directory.

A separate directory is right, because this record holds a key and has different readers. The code should be shared: move the liveness check and the stale sweep to where both can call them.

### 7. `onRunStarted` adds a callback to a public type

`AgentRequest` gained `signal` last week and would now gain `onRunStarted`. The reason is sound: the listener must not send a 200 before it knows the request was not refused. I looked for a way without it. Starting the heartbeat on a timer alone is wrong, because the `tools` node runs before a call and can be slow, and its failure is a 500.

Keep it. Document both in one place, as "what a listener of your own must do".

### 8. Documentation and tests in proportion

- One dev doc is right: the feature crosses a process boundary and has a key on disk.
- The guide gets a short section at the end of `connecting-agents.md`, not a page of its own.
- One test starts two real agent processes. The other seven can run against the handler and the registry directly. Two-process tests are the slow kind.

## Effort and impact

| Task | Effort | Impact | Keep? |
| --- | --- | --- | --- |
| Keep-alive and the thirty-minute limit | medium | high: also fixes BMO's five-minute approval window | yes |
| The answering node, on the one-shot path | small after finding 1 | high | yes |
| `--serve`, the listener, the registry, the key | medium | high: without names there is no feature | yes |
| `listAgents` and `askAgent` | small | high | yes, per finding 3 |
| `--serve <name>` and the `-2` suffix | small | medium | yes |
| `--serve-max-cost` | small | low | cut the flag |
| The dev doc, guide section, CLI flag | small | medium | yes |

## Summary of suggested changes

1. Build the answering node on `oneShot`, split so it returns the reply. Drop the hard-coded policy and the separate setup.
2. Say plainly, in the plan and in what `--serve` prints, that other agents ask about the folder and do not reach the session's conversation.
3. Stay in the session's process, and add the test that a failing answering run cannot hurt the session.
4. Add the two tools only when another session is serving.
5. State the thirty-minute limit's cost for every agent call.
6. Cut `--serve-max-cost`.
7. Share the registry's stale-record code with the attach registry.
