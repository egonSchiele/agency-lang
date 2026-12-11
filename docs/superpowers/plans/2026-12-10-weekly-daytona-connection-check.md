# Plan: a weekly check of agent connections through a real Daytona sandbox

## Why

Every connection test runs caller and listener on one machine, over
loopback, with scripted programs. On 2026-12-10 a hand test put the
listener in a Daytona sandbox behind Daytona's proxy, called it over
HTTPS from a Mac with the `parent` scope, and gave it a real model. It
passed, and it found things no test could have found: the proxy rewrites
`Host`, and a call's stream depends on the proxy passing lines through.
Nothing checks that again. A change in Agency, or in Daytona's proxy,
would go unnoticed until someone tries it.

This plan makes that hand test a weekly scheduled run. The test through
a local proxy on every PR (#1642, Part 3) covers the `Host` rewrite. This
covers what needs a real network: Daytona's own proxy, HTTPS, a listener
on another machine, a paused run that survives a restart there, and a
real model.

## Where it lives: agency-lang, not agency-evals

The first idea was agency-evals, a private repo. Its CLAUDE.md rules it
out: a suite there is plain eval-framework files with no custom runner,
and a sandbox is driven only through `agency-eval-daytona`, which runs one
command and comes back. This check needs a listener that stays up behind
a preview address, driven from the runner. Putting it there means changing
those rules.

So it goes in agency-lang, next to the two weekly workflows that already
use secrets (`live-api-tests.yml`, `agent-evals.yml`). That also means it
tests `main` before a release, not a published version after one.

**The risk of a public repo is the logs, not the secrets.** GitHub gives
no secrets to a pull request from a fork, and a scheduled run uses `main`
only. But anyone can read an Actions log. The run makes a signed address
and a caller key, and anyone holding both could drive an agent that has a
shell, on our model key, while the sandbox is up. Guards:

- Both are made by the run and live only in its memory. The script never
  prints either. Each is also passed to `::add-mask::` as soon as it is
  made, so a slip prints `***`.
- The serving policy accepts only the run's verified caller name. The
  address alone gets nobody in: they need the key too.
- The signed address lasts 20 minutes. The sandbox is deleted in a
  `finally`, and again by label in an `if: always()` step. Daytona's
  auto-delete is the backstop.

## What it runs

`packages/agency-lang/tests/daytona-connections/`:

- `served.agency`: the agent in the sandbox. `chat` with `read`, `write`
  and `bash`, as in the hand test, and a tool `waitAWhile(seconds)` that
  sleeps, so a call stays open through the proxy for longer than its
  quiet-connection limit.
- `caller.agency`: one node per check, as
  `tests/agency-js/connection-parent/agent.agency` does it, with handlers
  in place of a person at a terminal.
- `check.mjs`: the runner, modelled on that test's `test.js`. It starts
  the sandbox, runs each node with `__invokeNodeForServe`, answers pauses
  with `respondToInterrupts`, checks each result, and prints one line per
  check: its name and pass or fail. It exits non-zero if any failed.

**The sandbox:** `node:22-bookworm`, 1 CPU, 2 GiB, made with
`@daytona/sdk`, which `packages/eval-daytona` already depends on. The
workflow runs `npm pack` on the checkout, as the integration tests do,
and the runner uploads the tarball, so both sides run the same `main`.
`agency listen` runs with `--host 0.0.0.0 --allowed-host localhost`.

**The model: scripted for the checks, real for one smoke check.** A real
model that skips a tool would fail the run for nothing, and a weekly
check that fails for nothing gets ignored. So checks 1 to 10 run the
listener with `AGENCY_LLM_MOCKS`: scripted replies, tool calls included,
each with a small made-up cost. The listener restarts for each check with
that check's queue. That costs about ten seconds a check, and is the
simple way to keep a queue matched to one check. To confirm while
building: that a restarted listener reads the queue afresh. Check 11 uses
a real model.

**The checks**, each the hand test's, made scriptable:

1. **Connect.** `connection.scopes` is `["parent"]`; `agent.name` is the
   served name.
2. **Watch.** `onToolCallStart` fires for the remote `read`, `write` and
   `bash`, before the reply comes back.
3. **Approve.** A handler approves the remote `std::write` (`from` set).
   The file is then in the sandbox, read back with the SDK.
4. **Reject.** The handler rejects the remote `bash`, whose command
   creates a marker file. The reply comes back, and the marker does not
   exist.
5. **A rule for the group.** No handler; the caller's policy approves
   `std::write` for `from.group: daytona`. The run pauses once, on
   `std::bash` from the served agent, never on the write.
6. **A local rule does not reach the agent.** A policy approving
   `std::write` with no `from.` key: the run pauses on the write.
7. **Answer later.** Pause on the write, wait two minutes, approve. The
   call finishes.
8. **Answer after a restart.** Pause on the write, restart the listener,
   approve. The call finishes and the file is written.
9. **Spend.** `getCost()` is more than zero. A guard below one scripted
   call's cost trips with `guardFailure`.
10. **Without the scope.** The listener restarts with no scope rule.
    `scopes` is empty, no callback fires, and the call fails. This pins
    today's behaviour: the whole chat turn fails with "The call was not
    approved." If we decide that should change, this check changes with
    it.
11. **A real model, and a long call.** The listener restarts with no
    mocks. One chat turn through the real model returns a reply, with at
    least one tool call seen on the way. Then `waitAWhile(90)` over the
    parent scope returns after 90 seconds, so the proxy held a stream
    with keep-alive spaces past 60 seconds.

**The workflow:** `.github/workflows/daytona-connections.yml`. Weekly,
on Sundays, like `agent-evals.yml`, plus `workflow_dispatch`. One job on
`ubuntu-latest` (free for a public repo), 20-minute timeout. Steps:
`pnpm install`, `make`, `npm pack`, `node tests/daytona-connections/check.mjs`,
then the `if: always()` cleanup. A failed scheduled run emails whoever
last changed its cron line.

## Time and cost

About 8–9 minutes a week: about 3 to start and install, about 4 for the
checks with their restarts, the two-minute wait in check 7, and 90 seconds
in check 11. Per run: the sandbox about $0.01 (1 CPU, 2 GiB at $0.083 an
hour), the real model under $0.01, the runner free. About 10 cents a
month. It never runs on a pull request.

## For the owner to decide

1. **The real model's key.** agency-lang has `OPENAI_API_KEY` as a
   secret already. Check 11 could use a small OpenAI model with it, and
   need no new key. Using Claude Haiku, as the hand test did, means adding
   `ANTHROPIC_API_KEY`. Either way, `DAYTONA_API_KEY` is a new secret.
2. **The home.** agency-lang as above, or agency-evals with its rules
   changed to allow a check that drives its own sandbox.

## Docs

- `docs/dev/hosting/agent-connections.md`, "Behind a proxy": one
  paragraph saying this check exists, what it covers, and how to run it
  by hand (`DAYTONA_API_KEY=… node tests/daytona-connections/check.mjs`).
- No user guide change.

## Building it

- Write the files and run `check.mjs` by hand against Daytona, with the
  mocks and with the real model. Check that a failing assertion fails the
  run: point one check at a wrong expected value, see it fail, put it
  back.
- Read the workflow's log from a `workflow_dispatch` run on the branch,
  and look for the address or the key in it.
