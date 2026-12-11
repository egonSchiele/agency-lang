# Plan: a weekly check of agent connections through a real Daytona sandbox

Revised after the plan review
(`2026-12-10-weekly-daytona-connection-check-review.md`).

## Why

Every connection test runs caller and listener on one machine, over
loopback, with scripted programs. On 2026-12-10 a hand test put the
listener in a Daytona sandbox behind Daytona's proxy, called it over
HTTPS from a Mac with the `parent` scope, and gave it a real model. It
passed, and it found what no test could: the proxy rewrites `Host`, and a
call's stream depends on the proxy passing lines through. Nothing checks
that again, so a change in Agency, or in Daytona's proxy, would go
unnoticed until someone tried it.

What Agency itself does with a rewritten `Host` is already tested on
every PR: `agentServer.test.ts` sends such requests and checks the
refused name in the reply and the log. This check covers what needs a
real network: Daytona's proxy, HTTPS, a listener on another machine, a
long stream held through the proxy, a paused run that survives a restart
there, and a real model.

## Where it lives: `packages/eval-daytona/connection-check/`

In the agency-lang repo, in the eval-daytona package:

- **Not in `packages/agency-lang`:** that package does not depend on
  `@daytona/sdk`, and `2026-11-25-eval-test-runners.md` decided it should
  not. eval-daytona already depends on the SDK, and on agency-lang as a
  workspace dev dependency, so the runner can import both.
- **Not in agency-evals:** its rules allow only eval-framework suites,
  and drive a sandbox only through `agency-eval-daytona`, which runs one
  command and returns. This check needs a listener that stays up.
- **It reuses `createDaytonaSandbox`** (`src/daytona.ts`), which retries a
  creation that failed for a passing reason, deletes the orphan a
  timed-out creation leaves, and sets labels and auto-delete.
- **It is never published.** The runner is a plain `.mjs` outside `src/`,
  so `tsc` does not build it, and the package's `files` lists only
  `dist/`.

**One change to eval-daytona:** its `Sandbox` type gains
`previewUrl(port, seconds)`, which returns a signed preview URL
(`getSignedPreviewUrl`). It goes into `adapt()` in `src/daytona.ts`, and
into `fakeSandbox.ts` for its tests.

**The risk of a public repo is the logs, not the secrets.** GitHub gives
no secrets to a pull request from a fork, and a scheduled run uses `main`
only. But anyone can read an Actions log. Guards:

- The run makes the signed address and the caller key, and keeps them
  only in memory. The runner never prints them, and passes each to
  `::add-mask::` as soon as it is made, so a slip prints `***`.
- The serving policy accepts only the run's verified caller name, so the
  address alone gets nobody in.
- The address lasts 20 minutes. The sandbox is deleted in a `finally`,
  and again by label in an `if: always()` step. Daytona's auto-delete is
  the backstop.
- **The model key goes only where check 11 needs it.** It is not in the
  sandbox's environment. For check 11 alone, the runner uploads it to a
  file only root can read, the listener's command reads it, and the file
  is removed once the listener has started. Check 11's handler rejects
  `std::bash`, so the real model cannot run a command that reads it.

## The files

- `served.agency`: the agent in the sandbox. `chat` with `read`, `write`
  and `bash`, as in the hand test.
- `caller.agency`: one node per check, as
  `tests/agency-js/connection-parent/agent.agency` does it, with handlers
  in place of a person at a terminal.
- `check.mjs`: the runner, modelled on that test's `test.js`. It sets up
  the sandbox, runs each node with `__invokeNodeForServe`, answers pauses
  with `respondToInterrupts`, and checks each result.

**The sandbox:** `node:22-bookworm`, 1 CPU, 2 GiB, from
`createDaytonaSandbox`. The workflow runs `npm pack` on the checkout, as
the integration tests do, and the runner uploads the tarball, so both
sides run the same `main`. `agency listen` runs with `--host 0.0.0.0
--allowed-host localhost`.

**The model: scripted for checks 1–10, real for check 11.** A real model
that skips a tool would fail the run for nothing, and a weekly check that
fails for nothing gets ignored. So checks 1–10 run the listener with
`AGENCY_LLM_MOCKS`: scripted replies, tool calls included. The listener
restarts for each check with that check's queue, about ten seconds each.
To confirm while building: that a restarted listener reads its queue
afresh.

## How a failure reads

A red run's email should say at a glance whether Agency broke. The runner
prints one line per step and exits with:

- **0:** every check passed.
- **1:** a check failed: `check 4 (reject) failed: <what it saw>`.
- **2:** setup failed: `setup failed: <step>: <error>`. The steps are
  creating the sandbox, installing the tarball, starting the listener,
  and making the signed address. Nothing about Agency's connections has
  run yet.

## The checks

Each is from the hand test, made scriptable:

1. **Connect.** `connection.scopes` is `["parent"]`; `agent.name` is the
   served name.
2. **Watch.** `onToolCallStart` fires for the remote `read`, `write` and
   `bash`, before the reply comes back.
3. **Approve.** A handler approves the remote `std::write` (`from` set).
   The file is then in the sandbox, read back with `download`.
4. **Reject.** The handler rejects the remote `bash`, whose command
   creates a marker file. The reply comes back, and the marker does not
   exist.
5. **A rule for the group.** No handler; the caller's policy approves
   `std::write` for `from.group: daytona`. The run pauses once, on
   `std::bash` from the served agent, never on the write.
6. **A local rule does not reach the agent.** A policy that approves
   `std::write` with no `from.` key: the run pauses on the write.
7. **A long stream through the proxy.** The caller's handler waits two
   minutes before it approves the remote write. The reply stays open the
   whole time, carrying keep-alive spaces through Daytona's proxy, and
   the call finishes. To confirm while building: that a handler can wait
   that long.
8. **Answer after a restart.** The caller's run pauses on the write.
   The runner restarts the listener, then approves with
   `respondToInterrupts`. The call finishes and the file is written. This
   covers the paused-call store.
9. **Spend.** `getCost()` is more than zero. A guard set between one and
   two of the mock client's `SYNTHETIC_COST`
   (`lib/runtime/deterministicClient.ts`) trips with `guardFailure`.
10. **Without the scope.** The listener restarts with no scope rule.
    `scopes` is empty, no callback fires, and the call fails with "The
    call was not approved." This pins today's behaviour, which is still
    an open question (#1642's plan, "Not in this plan"). A comment in the
    check says so, so whoever changes that behaviour finds this check.
11. **A real model.** The listener restarts with no mocks and with the
    model key. One chat turn returns a reply, with at least one tool call
    seen on the way. The handler rejects `std::bash`.

**The workflow:** `.github/workflows/daytona-connections.yml`. Weekly on
Sundays, like `agent-evals.yml`, plus `workflow_dispatch`. One job on
`ubuntu-latest` (free for a public repo), 20-minute timeout: `pnpm
install`, `make`, `npm pack` in `packages/agency-lang`, `node
packages/eval-daytona/connection-check/check.mjs`, then the `if:
always()` cleanup. A failed scheduled run emails whoever last changed its
cron line.

## Time and cost

About 8 minutes a week: about 3 to start and install, about 3 for the
checks and their restarts, and the two-minute wait in check 7. Per run:
the sandbox about $0.01 (1 CPU, 2 GiB at $0.083 an hour), the real model
under $0.01, the runner free. About 10 cents a month. It never runs on a
pull request.

## For the owner to decide

**The model and its key.** agency-lang already has `OPENAI_API_KEY`, so
check 11 could use a small OpenAI model with no new secret. Claude Haiku,
as in the hand test, needs `ANTHROPIC_API_KEY` added. Either way, give
this workflow a key with a spend limit. `DAYTONA_API_KEY` is a new secret
in any case.

## Docs

- `docs/dev/hosting/agent-connections.md`, "Behind a proxy": one
  paragraph saying this check exists, what it covers, and how to run it
  by hand.
- The eval-daytona package's `README.md`: a short section on
  `connection-check/`, saying it is not part of the published tool.

## What building it found

- **The model is `gpt-6-luna`** through `openai-responses` (the owner's
  choice): on Chat Completions its tools need reasoning effort `none`.
- **A listener keeps one queue of scripted replies for its whole
  process.** A second call to a listener given two replies failed with
  "no mock provided for llm() call #3". So each check restarts the
  listener with its own queue, and check 8's restart gets the replies
  left after the pause.
- **A handler can wait two minutes** before it answers: check 7 passed.
- **A sandbox a run has just deleted stays listed for a little while,**
  and deleting it again fails ("not found", or "state change in
  progress"). `--clean` lists again until the list is empty.
- **eval-daytona does not follow Prettier** on `main`, and CI's format
  check covers only `packages/agency-lang`, so its files keep their own
  style.

## Building it

- Run `check.mjs` by hand against Daytona, with the mocks and with the
  real model. Make each check fail once on purpose (a wrong expected
  value), see exit code 1 and its line, and put it back. Make setup fail
  once (a wrong image name), and see exit code 2.
- Run the workflow with `workflow_dispatch` on the branch, and search its
  log for the address and the key.
- `eval-daytona`'s own tests, with `previewUrl` added to the fake
  sandbox.
